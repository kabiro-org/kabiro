import { describe, expect, test } from "bun:test";
import type { AgentTurnCommand } from "#domain/agent-execution";
import { assertSameCommandScope, type CommandScopeExpectation } from "../turn-authority/api";
import { agentTodoItemSchema } from "./contracts";
import { classifyAgentTurn, projectFailureNotice, readableError } from "./controller-types";
import { createAgentFollower, firstChangedLine } from "./follow-agent";
import {
  activityNavigation,
  extractOpenCodeTodos,
  navigationMessages,
  projectMessages,
} from "./message-projection";
import { parseRetainedMessages } from "./session-archive";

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
            {
              id: "boot-meta",
              type: "user",
              text: "Bootstrap via metadata",
              metadata: { kabiroBootstrap: true },
              time: { created: 1.5 },
            },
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

  test("parseRetainedMessages bounds to 100 entries", () => {
    const msgs = parseRetainedMessages(
      Array.from({ length: 120 }, (_, i) => ({
        id: `m-${i}`,
        role: "assistant" as const,
        text: `R${i}`,
        at: i,
      })),
    );
    expect([msgs.length, msgs[0]?.id, msgs.at(-1)?.id]).toEqual([100, "m-20", "m-119"]);
  });

  const uuid = (hex: string) =>
    `${hex.repeat(8)}-${hex.repeat(4)}-4${hex.repeat(3)}-8${hex.repeat(3)}-${hex.repeat(12)}`;
  const ids = {
    commandId: uuid("1"),
    projectId: uuid("2"),
    otherProject: uuid("3"),
    userId: uuid("4"),
    otherUser: uuid("5"),
    ticketId: uuid("6"),
    changeId: uuid("8"),
    otherChange: uuid("9"),
    conversationId: uuid("a"),
    contextId: uuid("b"),
    reviewId: uuid("c"),
    otherReview: uuid("d"),
    questionId: uuid("e"),
    otherQuestion: uuid("f"),
  };
  const baseCmd = {
    commandId: ids.commandId,
    projectId: ids.projectId,
    createdBy: ids.userId,
    conversationId: ids.conversationId,
  };
  const projectCmd: AgentTurnCommand = {
    ...baseCmd,
    kind: "project-message",
    ticketId: null,
    space: "project",
    text: "Plan this",
  };
  const changeCmd: AgentTurnCommand = {
    ...baseCmd,
    kind: "change-prompt",
    ticketId: ids.ticketId,
    changeId: ids.changeId,
    text: "Implement it",
  };
  const reviewCmd: AgentTurnCommand = {
    ...baseCmd,
    kind: "change-review",
    commandId: ids.reviewId,
    ticketId: ids.ticketId,
    changeId: ids.changeId,
    reviewId: ids.reviewId,
    contextId: ids.contextId,
  };
  const answerCmd: AgentTurnCommand = {
    ...baseCmd,
    kind: "project-answer",
    ticketId: ids.ticketId,
    questionEntryId: ids.questionId,
    answer: { selectedOptionIds: ["a"], customText: "" },
  };

  test.each<readonly [string, AgentTurnCommand, CommandScopeExpectation, boolean]>([
    [
      "same project and user",
      projectCmd,
      { projectId: ids.projectId, createdBy: ids.userId },
      true,
    ],
    [
      "cross-project IDOR",
      projectCmd,
      { projectId: ids.otherProject, createdBy: ids.userId },
      false,
    ],
    [
      "cross-user hijack",
      projectCmd,
      { projectId: ids.projectId, createdBy: ids.otherUser },
      false,
    ],
    [
      "same scope for change turn",
      changeCmd,
      { projectId: ids.projectId, createdBy: ids.userId },
      true,
    ],
    [
      "same scope for review turn",
      reviewCmd,
      { projectId: ids.projectId, createdBy: ids.userId },
      true,
    ],
    [
      "same scope for answer turn",
      answerCmd,
      { projectId: ids.projectId, createdBy: ids.userId },
      true,
    ],
  ])("assertSameCommandScope: %s", (_label, existing, expected, allowed) => {
    if (allowed) {
      expect(() => assertSameCommandScope(existing, expected)).not.toThrow();
    } else {
      expect(() => assertSameCommandScope(existing, expected)).toThrow(
        "The Agent command identity was reused with different input",
      );
    }
  });
});
