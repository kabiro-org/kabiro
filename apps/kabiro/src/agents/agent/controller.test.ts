import { describe, expect, test } from "bun:test";
import type { AgentTurnCommand } from "#domain/agent-execution";
import { CommandError } from "../../shared/command-error";
import { observeProjectUsage } from "../orchestrator/adapter";
import {
  assertSameCommandScope,
  type CommandScopeExpectation,
  startLeaseRenewal,
} from "../turn-authority/api";
import { agentTodoItemSchema } from "./contracts";
import { startExecutionRenewal } from "./controller-types";
import { createAgentFollower, firstChangedLine } from "./follow-agent";
import {
  activityNavigation,
  extractOpenCodeTodos,
  navigationMessages,
  projectMessages,
} from "./message-projection";
import { projectFailureNotice, readableError } from "./native-errors";
import { observeOpenCodeUsage } from "./opencode-adapter";
import { parseArchivedSessionFields, parseRetainedMessages } from "./session-archive";
import { classifyAgentTurn } from "./turn-lifecycle";
import { createUsageObservations } from "./turn-observation";

const activeUser = { id: "message-new", type: "user", created: 200 };
const asstTurn = (created: number, finish = "stop", error?: unknown, id = "assistant-new") => ({
  id,
  type: "assistant",
  created,
  completed: created + 20,
  finish,
  ...(error ? { error } : {}),
});
const asst = (id: string, content: unknown[], time: Record<string, number> = { created: 1 }) =>
  projectMessages({ data: [{ id, type: "assistant", time, content }] });
const toolPart = (
  name: string,
  state: Record<string, unknown>,
  extra: Record<string, unknown> = {},
) => ({
  type: "tool",
  name,
  state,
  time: { created: 1 },
  ...extra,
});

describe("turn classification & message projection", () => {
  const provErr = { message: "model rejected" };
  test.each([
    [
      "older turn",
      [activeUser, asstTurn(100, "stop", undefined, "old")],
      false,
      { state: "pending" },
    ],
    ["still active", [asstTurn(210), activeUser], true, { state: "pending" }],
    ["completed stop", [asstTurn(210), activeUser], false, { state: "succeeded" }],
    [
      "provider error",
      [asstTurn(210, "error", provErr), activeUser],
      false,
      { state: "failed", error: provErr },
    ],
  ] as const)("classifyAgentTurn: %s", (_name, msgs, busy, expected) => {
    expect(classifyAgentTurn([...msgs], activeUser.id, busy)).toEqual(expected);
  });

  test("projects tool messages, gates diffs, truncates long text, and hides bootstrap prompts", () => {
    const diffMsgs = asst("diff", [
      toolPart("edit", {
        status: "completed",
        input: { path: "src/app.ts" },
        metadata: { diff: "private-diff" },
      }),
    ]);
    expect(JSON.stringify(navigationMessages(diffMsgs, false))).not.toContain("private-diff");
    expect(JSON.stringify(navigationMessages(diffMsgs, true))).toContain("private-diff");

    const [prev] = asst("prev", [{ type: "text", text: "a".repeat(8001) }]);
    expect([prev?.truncated, prev?.text.length]).toEqual([true, 8000]);

    const [shot] = asst("nat", [
      toolPart("kabiro_browser_browser_screenshot", { status: "completed" }, { id: "s" }),
    ]);
    expect([shot?.id, shot?.text, shot?.activity?.name]).toEqual([
      "nat:tool:s",
      "screenshot",
      "browser",
    ]);

    expect(
      projectMessages(
        {
          data: [
            { id: "steer", type: "user", text: "Keep.\n\nInjected", time: { created: 2 } },
            { id: "boot", type: "user", text: "Internal", time: { created: 1 } },
          ],
        },
        new Map([
          ["boot", null],
          ["steer", "Keep."],
        ]),
      ),
    ).toEqual([{ id: "steer", role: "user", text: "Keep.", at: 2 }]);
  });

  test("redacts tool/provider errors, validates activityNavigation paths, and formats failure notices", () => {
    const [errTool] = asst("ab", [
      toolPart(
        "kabiro_browser_browser_open",
        { status: "error", error: "401 sk-private-key" },
        { id: "bo" },
      ),
    ]);
    expect(errTool?.activity?.detail).toContain("browser tool result");
    expect(errTool?.activity?.detail).not.toContain("sk-private-key");

    expect(activityNavigation("read", { path: "/ws/src/app.ts" }, {}, "/ws")).toEqual({
      path: "src/app.ts",
    });
    for (const bad of ["/etc/passwd", "../secret", ".git/config", "https://evil.test"]) {
      expect(activityNavigation("read", { path: bad }, {})).toBeUndefined();
    }
    expect(readableError(new Error("HTTP 429 Too Many Requests"))).toContain("limiting requests");
    expect(readableError(new Error("401 sk-private-key"))).not.toContain("sk-private-key");
    expect(projectFailureNotice({ state: "stopped", summary: null })).toContain("stopped");
  });

  test.each([
    [
      "todowrite normalizes status aliases",
      {
        data: [
          {
            id: "a1",
            type: "assistant",
            time: { created: 100 },
            content: [
              toolPart("todowrite", {
                status: "completed",
                input: {
                  todos: [
                    { id: "s1", content: "Inspect", status: "done" },
                    { id: "s2", content: "Build", status: "in-progress" },
                    { id: "s3", content: "Skip", status: "skipped" },
                  ],
                },
              }),
            ],
          },
        ],
      },
      [
        { id: "s1", content: "Inspect", status: "completed" },
        { id: "s2", content: "Build", status: "in_progress" },
        { id: "s3", content: "Skip", status: "cancelled" },
      ],
    ],
    [
      "explicit empty list clears prior todos",
      {
        data: [
          {
            id: "a2",
            type: "assistant",
            time: { created: 200 },
            content: [toolPart("todowrite", { status: "completed", input: { todos: [] } })],
          },
          {
            id: "a1",
            type: "assistant",
            time: { created: 100 },
            content: [
              toolPart("todowrite", {
                status: "completed",
                input: { todos: [{ id: "t1", content: "Old", status: "pending" }] },
              }),
            ],
          },
        ],
      },
      [],
    ],
  ] as const)("extractOpenCodeTodos: %s", (_label, page, expected) => {
    expect(agentTodoItemSchema.array().parse(extractOpenCodeTodos(page))).toEqual([...expected]);
  });
});

describe("follower, archives, lease renewal & usage", () => {
  const edit = (
    id: string,
    path: string,
    status: "running" | "completed" | "error" = "completed",
    diff?: string,
  ) => ({
    id,
    activity: { name: "edit", status, navigation: { path, ...(diff ? { diff } : {}) } },
  });

  test("createAgentFollower tracks live edits and firstChangedLine parses hunks", () => {
    expect(firstChangedLine("@@ -1,3 +1,4 @@\n a\n b\n+c\n d")).toBe(3);
    expect(firstChangedLine(undefined)).toBeUndefined();
    const follower = createAgentFollower();
    expect(follower.next("c1", [edit("1", "a.ts")])).toBeUndefined();
    expect(follower.next("c1", [edit("1", "a.ts"), edit("2", "b.ts", "running")])).toEqual({
      path: "b.ts",
    });
    expect(
      follower.next("c1", [
        edit("1", "a.ts"),
        edit("2", "b.ts", "completed", "@@ -1,1 +5,2 @@\n+x"),
      ]),
    ).toEqual({
      path: "b.ts",
      line: 5,
    });
  });

  test("parseRetainedMessages bounds to 100 entries and parseArchivedSessionFields validates fields", () => {
    const msgs = parseRetainedMessages(
      Array.from({ length: 120 }, (_, i) => ({
        id: `m-${i}`,
        role: "assistant" as const,
        text: `R${i}`,
        at: i,
      })),
    );
    expect([msgs.length, msgs[0]?.id, msgs.at(-1)?.id]).toEqual([100, "m-20", "m-119"]);
    expect(
      parseArchivedSessionFields({
        opencodeSessionID: "ses_1",
        runtimeAttemptID: "att_1",
        activeTurnID: "t_1",
        confirmed: true,
      }),
    ).toEqual({
      opencodeSessionID: "ses_1",
      runtimeAttemptID: "att_1",
      activeTurnID: "t_1",
      confirmed: true,
    });
    expect(parseArchivedSessionFields(null).confirmed).toBe(false);
  });

  test("startLeaseRenewal coalesces renewals, respects shouldSkip, forwards errors, and awaits stop", async () => {
    let calls = 0;
    let skipped = false;
    const errors: unknown[] = [];
    const gate = Promise.withResolvers<void>();
    const stop = startLeaseRenewal({
      intervalMS: 10,
      shouldSkip: () => skipped,
      onError: (cause) => errors.push(cause),
      renew: async () => {
        calls++;
        if (calls === 1) await gate.promise;
        if (calls === 2) throw new Error("renew-failed");
      },
    });
    await Bun.sleep(30);
    expect(calls).toBe(1);
    gate.resolve();
    await Bun.sleep(30);
    expect(errors.length).toBeGreaterThanOrEqual(1);
    skipped = true;
    const beforeSkip = calls;
    await Bun.sleep(25);
    expect(calls).toBe(beforeSkip);
    await stop();
  });

  test("startExecutionRenewal invokes onRefused when renewal returns false or throws", async () => {
    const refused: unknown[] = [];
    const stop = startExecutionRenewal(
      { isClosed: () => false },
      async () => false,
      "turn-1",
      "owner-1",
      (cause) => refused.push(cause),
      10,
    );
    await Bun.sleep(25);
    await stop();
    expect(refused.length).toBeGreaterThanOrEqual(1);
    expect(refused[0]).toBeInstanceOf(CommandError);
    expect((refused[0] as CommandError).code).toBe("conflict");
  });

  const ids = {
    commandId: "11111111-1111-4111-8111-111111111111",
    projectId: "22222222-2222-4222-8222-222222222222",
    otherProject: "33333333-3333-4333-8333-333333333333",
    userId: "44444444-4444-4444-8444-444444444444",
    otherUser: "55555555-5555-4555-8555-555555555555",
    ticketId: "66666666-6666-4666-8666-666666666666",
    otherTicket: "77777777-7777-4777-8777-777777777777",
    changeId: "88888888-8888-4888-8888-888888888888",
    otherChange: "99999999-9999-4999-8999-999999999999",
    conversationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    contextId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    reviewId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
    otherReview: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
    questionId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
    otherQuestion: "ffffffff-ffff-4fff-8fff-ffffffffffff",
  };
  const projectCmd: AgentTurnCommand = {
    kind: "project-message",
    commandId: ids.commandId,
    projectId: ids.projectId,
    createdBy: ids.userId,
    conversationId: ids.conversationId,
    ticketId: null,
    space: "project",
    text: "Plan this",
  };
  const changeCmd: AgentTurnCommand = {
    kind: "change-prompt",
    commandId: ids.commandId,
    projectId: ids.projectId,
    createdBy: ids.userId,
    conversationId: ids.conversationId,
    ticketId: ids.ticketId,
    changeId: ids.changeId,
    text: "Implement it",
  };
  const reviewCmd: AgentTurnCommand = {
    kind: "change-review",
    commandId: ids.reviewId,
    projectId: ids.projectId,
    createdBy: ids.userId,
    conversationId: ids.conversationId,
    ticketId: ids.ticketId,
    changeId: ids.changeId,
    reviewId: ids.reviewId,
    contextId: ids.contextId,
  };
  const answerCmd: AgentTurnCommand = {
    kind: "project-answer",
    commandId: ids.commandId,
    projectId: ids.projectId,
    createdBy: ids.userId,
    conversationId: ids.conversationId,
    ticketId: ids.ticketId,
    questionEntryId: ids.questionId,
    answer: { selectedOptionIds: ["a"], customText: "" },
  };

  test.each([
    [
      "same project scope with omitted default space",
      projectCmd,
      { ...projectCmd, space: undefined },
      undefined,
      true,
    ],
    [
      "cross-project IDOR",
      projectCmd,
      { ...projectCmd, projectId: ids.otherProject },
      undefined,
      false,
    ],
    [
      "cross-user hijack",
      projectCmd,
      { ...projectCmd, createdBy: ids.otherUser },
      undefined,
      false,
    ],
    ["cross-space hijack", projectCmd, { ...projectCmd, space: "system" }, undefined, false],
    [
      "cross-ticket hijack",
      projectCmd,
      { ...projectCmd, ticketId: ids.ticketId },
      undefined,
      false,
    ],
    [
      "cross-context hijack",
      projectCmd,
      { ...projectCmd, contextId: ids.contextId },
      undefined,
      false,
    ],
    ["different prompt text", projectCmd, { ...projectCmd, text: "Different" }, undefined, false],
    ["cross-kind hijack", changeCmd, { ...changeCmd, kind: "change-start" }, undefined, false],
    [
      "cross-change hijack",
      changeCmd,
      { ...changeCmd, changeId: ids.otherChange },
      undefined,
      false,
    ],
    [
      "different reviewId",
      reviewCmd,
      { ...reviewCmd, reviewId: ids.otherReview },
      { checkContextId: false },
      false,
    ],
    [
      "same review without contextId check",
      reviewCmd,
      { ...reviewCmd, contextId: undefined },
      { checkContextId: false },
      true,
    ],
    [
      "different questionEntryId",
      answerCmd,
      { ...answerCmd, questionEntryId: ids.otherQuestion },
      undefined,
      false,
    ],
  ] as readonly [
    string,
    AgentTurnCommand,
    CommandScopeExpectation,
    { checkContextId?: boolean } | undefined,
    boolean,
  ][])("assertSameCommandScope: %s", (_label, existing, expected, options, allowed) => {
    if (allowed) {
      expect(() => assertSameCommandScope(existing, expected, options)).not.toThrow();
    } else {
      expect(() => assertSameCommandScope(existing, expected, options)).toThrow(
        "The Agent command identity was reused with different input",
      );
    }
  });

  test("observes OpenCode and AI SDK usage per turn with bounded cache expiry", () => {
    const tok = { input: 10, output: 5, reasoning: 2, cache: { read: 3, write: 0 } };
    const msgs = [
      { id: "new", type: "assistant", time: { created: 2, completed: 3 }, tokens: tok },
      { id: "new-in", type: "user", time: { created: 1 } },
      { id: "a", type: "assistant", time: { created: 2, completed: 3 }, tokens: tok },
      { id: "b", type: "assistant", time: { created: 2, completed: 3 }, tokens: tok },
      { id: "old-in", type: "user", time: { created: 1 } },
    ];
    expect(observeOpenCodeUsage(msgs, "old-in")).toMatchObject({
      source: "opencode-provider",
      coverage: "complete",
      inputTokens: 20,
      outputTokens: 10,
    });
    expect(observeOpenCodeUsage(msgs, "missing").source).toBe("unavailable");

    const usage = observeProjectUsage([
      { usage: { raw: { raw: { prompt_tokens: 12, completion_tokens: 4 } } } },
      { usage: { raw: { raw: { prompt_tokens: 3, completion_tokens: 2 } } } },
    ]);
    expect(usage).toMatchObject({ source: "ai-sdk-provider", inputTokens: 15, outputTokens: 6 });

    let now = 0;
    const obs = createUsageObservations(() => now);
    obs.record("t1", usage);
    expect(obs.get("t1").inputTokens).toBe(15);
    now = 30 * 60_000;
    expect(obs.get("t1").inputTokens).toBeNull();
  });
});
