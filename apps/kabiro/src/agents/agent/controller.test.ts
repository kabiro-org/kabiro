import { describe, expect, test } from "bun:test";
import { observeProjectUsage } from "../orchestrator/adapter";
import { startLeaseRenewal } from "../turn-authority/api";
import { agentMessageSchema, agentTodoItemSchema, agentViewSchema } from "./contracts";
import { createAgentFollower, firstChangedLine } from "./follow-agent";
import {
  type AgentProjectedMessage,
  activityNavigation,
  extractOpenCodeTodos,
  navigationMessages,
  projectMessages,
} from "./message-projection";
import { projectFailureNotice, readableError } from "./native-errors";
import { observeOpenCodeUsage } from "./opencode-helpers";
import { parseArchivedSessionFields, parseRetainedMessages } from "./session-archive";
import { classifyAgentTurn } from "./turn-lifecycle";
import { createUsageObservations } from "./turn-observation";
import { evaluateWorkerProgress } from "./watchdog";

const activeUser = { id: "message-new", type: "user", created: 200 };
const asstTurn = (created: number, finish = "stop", error?: unknown, id = "assistant-new") => ({
  id,
  type: "assistant",
  created,
  completed: created + 20,
  finish,
  ...(error ? { error } : {}),
});
const provErr = { message: "model rejected the request" };

test.each([
  [
    "older turn",
    [activeUser, asstTurn(100, "stop", undefined, "old")],
    false,
    { state: "pending" },
  ],
  ["equal ts", [activeUser, asstTurn(200, "stop", undefined, "old")], false, { state: "pending" }],
  [
    "newer user",
    [asstTurn(220, "stop", undefined, "a2"), { id: "u2", type: "user", created: 210 }, activeUser],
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

test("activity projection: diff gating, bounds, labels, IDs, bootstrap hiding, and build details", () => {
  const diffMsgs = asst("diff", [
    toolPart("edit", {
      status: "completed",
      input: { path: "src/app.ts" },
      metadata: { diff: "private-diff" },
    }),
  ]);
  expect([
    JSON.stringify(navigationMessages(diffMsgs, false)).includes("private-diff"),
    JSON.stringify(navigationMessages(diffMsgs, true)).includes("private-diff"),
  ]).toEqual([false, true]);

  const [prev] = asst("prev", [{ type: "text", text: "a".repeat(8001) }]);
  expect([prev?.truncated, prev?.text.length]).toEqual([true, 8000]);

  const [longCmd] = asst("long", [
    toolPart(
      "shell",
      {
        status: "completed",
        input: { command: "x".repeat(600) },
        content: [{ type: "text", text: "result".repeat(1000) }],
      },
      { id: "c" },
    ),
  ]);
  expect([
    longCmd?.text.length,
    longCmd?.activity?.detail?.length,
    longCmd?.activity?.truncated,
  ]).toEqual([500, 4000, true]);

  const [shot] = asst("nat", [
    toolPart("kabiro_browser_browser_screenshot", { status: "completed" }, { id: "s" }),
  ]);
  expect([shot?.id, shot?.text, shot?.activity?.name, shot?.activity?.status]).toEqual([
    "nat:tool:s",
    "screenshot",
    "browser",
    "completed",
  ]);

  const txt = { type: "text", text: "Working" };
  const rd = toolPart(
    "read",
    { status: "running", input: { path: "owned.ts" } },
    { id: "nc", time: { created: 2 } },
  );
  const before = asst("own", [txt, rd]);
  const after = asst("own", [{ type: "reasoning", text: "Thinking" }, rd, txt]);
  expect(before.map((p) => p.id).sort()).toEqual(after.map((p) => p.id).sort());
  expect(after.find((p) => p.role === "tool")?.id).toBe("own:tool:nc");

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

  const boot =
    'Implement the approved ticket: Hide bootstrap\n\nApproved specification:\n{"summary":"Hide"}\n\nWork only in the current checkout. Run the repository\'s local checks. Do not commit or push; Kabiro does that after you finish successfully.';
  expect(
    projectMessages({
      data: [
        { id: "u1", type: "user", time: { created: 220 }, text: "Keep API." },
        { id: "u0", type: "user", time: { created: 200 }, text: boot },
      ],
    }),
  ).toEqual([{ id: "u1", role: "user", text: "Keep API.", at: 220 }]);

  const pend = agentMessageSchema
    .array()
    .parse(
      asst("p", [
        toolPart("read", { status: "pending", input: { path: "src/v.txt" } }),
        toolPart("read", { status: "unrecognized" }, { time: { created: 2 } }),
      ]),
    );
  expect(pend).toEqual([
    {
      id: "p:tool:0",
      role: "tool",
      text: "Read src/v.txt",
      at: 1,
      activity: { name: "read", status: "pending" },
    },
  ]);

  const det = asst(
    "a1",
    [
      toolPart(
        "write",
        {
          status: "completed",
          input: { path: "src/v.txt", content: "secret-body" },
          content: [{ type: "text", text: "Wrote 6 bytes" }],
        },
        { id: "w", time: { created: 210, completed: 220 } },
      ),
      toolPart(
        "bash",
        { status: "running", input: { command: "bun test" }, metadata: {} },
        { id: "b", time: { created: 225, ran: 226 } },
      ),
    ],
    { created: 200, completed: 240 },
  );
  expect(det).toEqual([
    {
      id: "a1:tool:w",
      role: "tool",
      text: "Updated src/v.txt",
      at: 210,
      activity: {
        name: "write",
        status: "completed",
        detail: "Wrote 6 bytes",
        navigation: { path: "src/v.txt" },
      },
    },
    {
      id: "a1:tool:b",
      role: "tool",
      text: "bun test",
      at: 225,
      activity: { name: "bash", status: "running" },
    },
  ]);
  expect(JSON.stringify(det)).not.toContain("secret-body");
});

test("tool errors avoid provider blame, redact secrets, and retain authority/stop guidance", () => {
  const projErr = (name: string, error: unknown) =>
    asst("ab", [
      toolPart(name, { status: "error", error }, { id: "bo", time: { created: 2 } }),
      { type: "text", text: "Still responding." },
    ]);
  const [t0, a0] = projErr("kabiro_browser_browser_open", "fetch failed");
  const brDetail =
    "Kabiro could not confirm the browser tool result. Check the browser connection and inspect the App before another UI action. Do not replay an unconfirmed UI mutation.";
  expect([
    t0?.id,
    t0?.role,
    t0?.text,
    t0?.activity?.name,
    t0?.activity?.status,
    t0?.activity?.detail,
    a0?.text,
  ]).toEqual(["ab:tool:bo", "tool", "open", "browser", "error", brDetail, "Still responding."]);

  const mcpErrs = [
    new Error("TypeError: fetch failed"),
    { message: "MCP connection failure" },
    { data: { message: "MCP error -32000: Connection closed" } },
    {
      type: "tool.execution",
      message: 'MCP tool "browser_open" on server "kabiro_browser" failed: ECONNRESET',
    },
    "Failed to fetch",
    "Not connected",
  ];
  for (const err of mcpErrs) {
    const d = projErr("kabiro_browser_browser_open", err)[0]?.activity?.detail ?? "";
    expect([
      d.includes("browser tool"),
      d.includes("inspect the App before another UI action"),
      d.includes("Do not replay an unconfirmed UI mutation"),
      /model provider|then retry|MCP/.test(d),
    ]).toEqual([true, true, true, false]);
  }

  const leakErrs = [
    "fetch failed https://user:private-password@tools.invalid/?token=private-token",
    "MCP connection failure Authorization: Bearer private-token",
    "401 Incorrect API key provided: sk-private-key",
    "HTTP 429 Too Many Requests https://tools.invalid/?token=private-token",
    "insufficient_quota: private-account",
    "HTTP 503 service unavailable private-account",
    "maximum context length: private-prompt",
  ];
  for (const name of ["kabiro_browser_browser_open", "source_read"])
    for (const err of leakErrs) {
      const [t] = projErr(name, err);
      const d = t?.activity?.detail ?? "";
      expect([
        t?.activity?.status,
        d.includes(name === "source_read" ? "the tool result" : "the browser tool result"),
        /model provider|private-|https:\/\/|sk-/.test(d),
      ]).toEqual(["error", true, false]);
    }

  const changed =
    "The work changed while this was running. Check its current status, then try again.";
  const exact = [
    "Browser tools preparation was stopped",
    "Browser recovery storage is unavailable. Unconfirmed requests are retained.",
    "Browser inspection was not confirmed. Do not replay a UI mutation without checking the App; start a new authorized turn if its browser has ended.",
    "Inspect a fresh browser_snapshot after the failed interaction before issuing another UI action. Do not replay an unconfirmed mutation.",
    "Patch failed at line 500",
  ];
  const pairs: [string, string][] = [
    ["Browser Build authority changed before dispatch", changed],
    ["Browser no longer owns this Build execution", changed],
    [
      "Kabiro Coding allowance paused subsequent inference. Existing code is retained; resume explicitly after reset or an allowance increase.",
      "The Coding allowance is used up. Your code is kept. Resume after the allowance resets or is raised.",
    ],
    [
      "MCP tool namespace collision",
      "Two connected tools have the same name. Disable one of them in Settings.",
    ],
    ...exact.map((s): [string, string] => [s, s]),
  ];
  for (const [err, detail] of pairs)
    for (const name of ["kabiro_browser_browser_open", "source_read"])
      expect(projErr(name, err)[0]?.activity?.detail).toBe(detail);
});

test("activityNavigation, readableError, and projectFailureNotice", () => {
  expect(
    activityNavigation(
      "read",
      { path: "/workspace/project/src/app.ts", content: "x" },
      {},
      "/workspace/project",
    ),
  ).toEqual({ path: "src/app.ts" });
  expect(activityNavigation("edit", { filePath: "src/app.ts" }, { diff: "-a\n+b" })).toEqual({
    path: "src/app.ts",
    diff: "-a\n+b",
  });
  const badPaths = [
    "/etc/passwd",
    "../secret",
    "src/../secret",
    ".git/config",
    "a//b",
    "a\\b",
    "https://evil.test",
    "src/\nfile",
    ".kabiro-save-123",
  ];
  for (const path of badPaths) expect(activityNavigation("read", { path }, {})).toBeUndefined();
  expect(
    activityNavigation("bash", { command: "cat src/app.ts", path: "src/app.ts" }, {}),
  ).toBeUndefined();
  expect(
    activityNavigation("apply_patch", { patchText: "*** Update File: a" }, {}),
  ).toBeUndefined();
  for (const root of ["/workspaces/project", "/code/python", "/code/monorepo"]) {
    expect(activityNavigation("edit", { path: `${root}/src/app.py` }, {}, root)).toEqual({
      path: "src/app.py",
    });
    expect([
      activityNavigation("read", { path: `${root}-another/src/app.py` }, {}, root),
      activityNavigation("read", { path: `${root}/src/app.py` }, {}),
      activityNavigation("read", { path: "/workspace/project/src/app.py" }, {}, root),
    ]).toEqual([undefined, undefined, undefined]);
  }
  const big = activityNavigation(
    "write",
    { path: "src/app.ts", content: "private-input" },
    { diff: "+".repeat(64_001) },
  );
  expect([
    big?.diff?.length,
    big?.truncated,
    JSON.stringify(big).includes("private-input"),
  ]).toEqual([64_000, true, false]);

  const rl =
    "The model provider is limiting requests right now. Wait a minute, then retry. Your work is safe.";
  const auth =
    "The model provider rejected Kabiro's credentials. Ask a System Manager to check the model connection, then retry. Your work is safe.";
  const quota =
    "The model provider reports that the account has no quota left. Ask a System Manager to check the provider account, then retry. Your work is safe.";
  const lost =
    "Kabiro lost its connection to the model provider. Wait a minute, then retry. Your work is safe.";
  const exactErrs: [unknown, string][] = [
    [{ message: "rate_limit_exceeded: https://provider.invalid/?token=private-token" }, rl],
    [new Error("HTTP 429 Too Many Requests"), rl],
    [new Error("401 Incorrect API key provided: sk-private-key"), auth],
    [{ data: { message: "insufficient_quota: private-account" } }, quota],
    ["TypeError: fetch failed https://user:private-password@provider.invalid", lost],
    [new Error("Model not found"), "Model not found"],
    [new Error("Patch failed at line 500"), "Patch failed at line 500"],
    [{ data: { message: "Checkout is locked" } }, "Checkout is locked"],
    [42, "The agent stopped unexpectedly. Your work is safe. Retry to continue."],
  ];
  for (const [e, exp] of exactErrs) expect(readableError(e)).toBe(exp);
  for (const [raw, sub] of [
    ["This model's maximum context length is 128000 tokens", "too long for the model"],
    ["529 overloaded_error", "temporarily unavailable"],
    ["read ECONNRESET", "lost its connection"],
  ] as const) {
    const t = readableError(new Error(raw));
    expect([t.includes(sub), /ECONN|529|insufficient_quota/.test(t)]).toEqual([true, false]);
  }

  const f = projectFailureNotice({
    state: "failed",
    summary: "The Project Agent returned an invalid response. Your input is saved.",
  });
  const u = projectFailureNotice({ state: "uncertain", summary: null });
  expect([
    f.includes("invalid response"),
    f.includes("No request was resent"),
    u.includes("could not confirm"),
    u.includes("separate AI request"),
    u.includes("ready to continue"),
  ]).toEqual([true, true, true, true, false]);
  expect(projectFailureNotice({ state: "stopped", summary: null })).toBe(
    "This response was stopped. Your input is saved; no request was resent.",
  );
});

const todoMsg = (id: string, created: number, parts: unknown[]) => ({
  id,
  type: "assistant",
  time: { created },
  content: parts,
});
const todoStep = (
  id: string,
  created: number,
  tool: string,
  input: Record<string, unknown>,
  status = "completed",
) => todoMsg(id, created, [toolPart(tool, { status, input })]);

test.each([
  [
    "todowrite normalizes all status aliases",
    {
      data: [
        todoStep("a1", 100, "todowrite", {
          todos: [
            { id: "s1", content: "Inspect schema", status: "done" },
            { id: "s2", content: "Implement API", status: "in-progress" },
            { id: "s3", content: "Run suite", status: "queued" },
            { id: "s4", content: "Legacy path", status: "skipped" },
          ],
        }),
      ],
    },
    [
      { id: "s1", content: "Inspect schema", status: "completed" },
      { id: "s2", content: "Implement API", status: "in_progress" },
      { id: "s3", content: "Run suite", status: "pending" },
      { id: "s4", content: "Legacy path", status: "cancelled" },
    ],
  ],
  [
    "todo_write supports text/step/title fields and stable index ids",
    [
      todoStep("a1", 50, "todo_write", {
        todos: [
          { text: "Wire routes", status: "complete" },
          { step: "Add tests", status: "active" },
          { title: "Verify UI", status: "canceled" },
        ],
      }),
    ],
    [
      { id: "todo-1", content: "Wire routes", status: "completed" },
      { id: "todo-2", content: "Add tests", status: "in_progress" },
      { id: "todo-3", content: "Verify UI", status: "cancelled" },
    ],
  ],
  [
    "update_plan and prefixed tools read plan array",
    {
      data: [
        todoStep(
          "a1",
          100,
          "mcp_update_plan",
          {
            plan: [
              { id: "p1", step: "Check types", status: "completed" },
              { id: "p2", step: "Run biome", status: "running" },
            ],
          },
          "running",
        ),
      ],
    },
    [
      { id: "p1", content: "Check types", status: "completed" },
      { id: "p2", content: "Run biome", status: "in_progress" },
    ],
  ],
  [
    "multi-turn overwrite takes chronologically latest valid list",
    {
      data: [
        todoStep("a3", 300, "todowrite", { todos: [] }, "error"),
        todoStep("a2", 200, "opencode_todowrite", {
          todos: [{ id: "t1", content: "Latest step", status: "in_progress" }],
        }),
        todoStep("a1", 100, "todowrite", {
          todos: [{ id: "t1", content: "Older step", status: "pending" }],
        }),
      ],
    },
    [{ id: "t1", content: "Latest step", status: "in_progress" }],
  ],
  [
    "explicit todowrite({ todos: [] }) clears prior todos",
    {
      data: [
        todoStep("a2", 200, "todowrite", { todos: [] }),
        todoStep("a1", 100, "todowrite", {
          todos: [{ id: "t1", content: "Prior step", status: "in_progress" }],
        }),
      ],
    },
    [],
  ],
  [
    "explicit update_plan({ plan: [] }) clears prior todos",
    {
      data: [
        todoStep("a2", 200, "update_plan", { plan: [] }),
        todoStep("a1", 100, "update_plan", {
          plan: [{ id: "p1", step: "Prior plan step", status: "in_progress" }],
        }),
      ],
    },
    [],
  ],
  [
    "invalid, streaming, error, or non-todo payloads fall back to empty list",
    {
      data: [
        todoMsg("a1", 100, [
          toolPart("todowrite", {
            status: "streaming",
            input: { todos: [{ id: "1", content: "Partial", status: "pending" }] },
          }),
          toolPart("todowrite", {
            status: "error",
            input: { todos: [{ id: "2", content: "Failed", status: "pending" }] },
          }),
          toolPart("read", { status: "completed", input: { path: "src/app.ts" } }),
          toolPart("update_plan", {
            status: "completed",
            input: { plan: [{ content: "   " }, null, 42] },
          }),
        ]),
      ],
    },
    [],
  ],
  ["null or malformed page returns empty list", null, []],
] as const)("extractOpenCodeTodos: %s", (_label, page, expected) => {
  expect(agentTodoItemSchema.array().parse(extractOpenCodeTodos(page))).toEqual([...expected]);
});

test("extractOpenCodeTodos enforces 30-item cap and 400-char content bound", () => {
  const rawTodos = Array.from({ length: 40 }, (_, index) => ({
    id: `step-${index + 1}`,
    content: index === 0 ? "x".repeat(450) : `Step ${index + 1}`,
    status: index < 5 ? "completed" : "pending",
  }));
  const todos = extractOpenCodeTodos({
    data: [todoStep("cap", 100, "todowrite", { todos: rawTodos })],
  });
  expect(todos).toHaveLength(30);
  expect(todos[0]?.content.length).toBe(400);
  expect(agentTodoItemSchema.array().max(30).parse(todos)).toHaveLength(30);
});

test.each<
  [
    string,
    Parameters<typeof evaluateWorkerProgress>[0],
    "progressing" | "looping",
    string | undefined,
  ]
>([
  [
    "distinct recent activity is progressing",
    {
      elapsedMinutes: 10,
      messages: [
        { id: "m1", text: "Inspecting export.test.ts" },
        { id: "m2", text: "Editing timeout helper" },
      ],
      messagesAvailable: true,
      previousSignature: "1|m1:Inspecting export.test.ts",
      currentSignature: "2|m1:Inspecting export.test.ts|m2:Editing timeout helper",
    },
    "progressing",
    undefined,
  ],
  [
    "stalled in-flight tool call escalates as looping",
    {
      elapsedMinutes: 9,
      messages: [
        { id: "m1", content: [{ type: "tool", name: "bash", state: { status: "running" } }] },
      ],
      messagesAvailable: true,
      previousSignature: undefined,
      currentSignature: "1|m1:",
    },
    "looping",
    'Tool call "bash"',
  ],
  [
    "repeated identical outputs escalate as looping",
    {
      elapsedMinutes: 11,
      messages: ["m1", "m2", "m3"].map((id) => ({
        id,
        text: "Retrying export.test.ts: timeout on port 4173",
      })),
      messagesAvailable: true,
      previousSignature: undefined,
      currentSignature: "3|repeat",
    },
    "looping",
    "repeated the same output",
  ],
  [
    "no message delta since prior sweep escalates as looping",
    {
      elapsedMinutes: 15,
      messages: [{ id: "m1", text: "Running build step" }],
      messagesAvailable: true,
      previousSignature: "1|m1:Running build step",
      currentSignature: "1|m1:Running build step",
    },
    "looping",
    "No new worker activity",
  ],
  [
    "zero captured messages after threshold escalates as looping",
    {
      elapsedMinutes: 12,
      messages: [],
      messagesAvailable: false,
      previousSignature: undefined,
      currentSignature: "empty:",
    },
    "looping",
    "no captured activity",
  ],
])("evaluateWorkerProgress: %s", (_name, input, expectedVerdict, expectedReasonPart) => {
  const result = evaluateWorkerProgress(input);
  expect(result.verdict).toBe(expectedVerdict);
  if (expectedReasonPart) expect(result.reason).toContain(expectedReasonPart);
});

describe("follow-agent, session archive, lease renewal & usage", () => {
  const edit = (
    id: string,
    path: string,
    status: "running" | "completed" | "error" = "completed",
    diff?: string,
    name = "edit",
  ) => ({ id, activity: { name, status, navigation: { path, ...(diff ? { diff } : {}) } } });

  test.each([
    ["@@ -1,3 +1,4 @@\n a\n b\n+c\n d", 3],
    ["@@ -10,2 +12,2 @@\n-old\n+new\n tail", 12],
    ["@@ -1,2 +1,1 @@\n a\n-b", undefined],
    ["-before\n+after", undefined],
    [undefined, undefined],
  ] as const)("firstChangedLine(%#) -> %s", (diff, expected) => {
    expect(firstChangedLine(diff)).toBe(expected);
  });

  test("createAgentFollower skips initial history, tracks bursts, diff updates, ignores non-edits, and resets per change", () => {
    const f1 = createAgentFollower();
    const first = edit("1", "a.ts");
    expect(f1.next("change", [first])).toBeUndefined();
    expect(f1.next("change", [first])).toBeUndefined();
    const burst = [first, edit("2", "b.ts"), edit("3", "c.ts", "running")];
    expect(f1.next("change", burst)).toEqual({ path: "c.ts" });
    expect(f1.next("change", burst)).toBeUndefined();

    const f2 = createAgentFollower();
    f2.next("change", []);
    expect(f2.next("change", [edit("1", "a.ts", "running")])).toEqual({ path: "a.ts" });
    expect(f2.next("change", [edit("1", "a.ts", "completed", "@@ -1,1 +5,2 @@\n+x\n y")])).toEqual({
      path: "a.ts",
      line: 5,
    });
    expect(f2.next("change", [edit("1", "a.ts", "error")])).toBeUndefined();
    expect(f2.next("change", [edit("2", "b.ts", "completed", undefined, "read")])).toBeUndefined();
    expect(f2.next("other", [edit("3", "c.ts")])).toBeUndefined();
    expect(f2.next("other", [edit("3", "c.ts"), edit("4", "d.ts")])).toEqual({ path: "d.ts" });
  });

  test("parseRetainedMessages normalizes compact transcript arrays and envelopes while dropping invalid entries", () => {
    const valid: AgentProjectedMessage[] = [
      { id: "msg_0", role: "user", text: "Check the server entrypoint", at: 1 },
      {
        id: "msg_1:tool:0",
        role: "tool",
        text: "Read apps/kabiro/src/server.ts",
        at: 2,
        activity: {
          name: "read",
          status: "completed",
          detail: "export function startKabiroServer()",
          navigation: { path: "apps/kabiro/src/server.ts" },
        },
      },
      { id: "msg_1:text:0", role: "assistant", text: "Verified the server entrypoint.", at: 3 },
    ];
    expect(parseRetainedMessages(valid)).toEqual(valid);
    expect(parseRetainedMessages({ messages: valid, messagesAvailable: true })).toEqual(valid);
    expect(
      parseRetainedMessages([
        null,
        { id: "bad", role: "system", text: "ignored", at: 0 },
        { id: "ok", role: "assistant", text: "kept", at: 4 },
      ]),
    ).toEqual([{ id: "ok", role: "assistant", text: "kept", at: 4 }]);

    const bounded = parseRetainedMessages(
      Array.from({ length: 120 }, (_, i) => ({
        id: `m-${i}`,
        role: "assistant" as const,
        text: `Reply ${i}`,
        at: i,
      })),
    );
    expect([bounded.length, bounded[0]?.id, bounded.at(-1)?.id]).toEqual([100, "m-20", "m-119"]);

    const view = agentViewSchema.parse({
      state: "stopped",
      messages: valid,
      messagesAvailable: true,
      sessionAvailable: true,
      runtimeConnected: false,
      stopPending: false,
      stopId: null,
    });
    expect([view.messages.length, "transcriptArchive" in view]).toEqual([3, false]);
  });

  test.each([
    [
      "null input",
      null,
      { opencodeSessionID: null, runtimeAttemptID: null, activeTurnID: null, confirmed: false },
    ],
    [
      "inline 4-field archived session",
      {
        opencodeSessionID: "ses_inline",
        runtimeAttemptID: "att_inline",
        activeTurnID: "turn_inline",
        confirmed: true,
      },
      {
        opencodeSessionID: "ses_inline",
        runtimeAttemptID: "att_inline",
        activeTurnID: "turn_inline",
        confirmed: true,
      },
    ],
    [
      "native confirmed session",
      {
        opencode_session_id: "ses_1",
        runtime_attempt_id: "att_1",
        active_turn_id: "turn_1",
        native_session_confirmed_at: "2026-01-01T00:00:00Z",
      },
      {
        opencodeSessionID: "ses_1",
        runtimeAttemptID: "att_1",
        activeTurnID: "turn_1",
        confirmed: true,
      },
    ],
    [
      "implementation confirmed session with non-string fields ignored",
      {
        opencode_session_id: 42,
        runtime_attempt_id: "att_2",
        active_turn_id: null,
        implementation_session_confirmed_at: "2026-01-01T00:00:00Z",
      },
      { opencodeSessionID: null, runtimeAttemptID: "att_2", activeTurnID: null, confirmed: true },
    ],
  ] as const)("parseArchivedSessionFields: %s", (_label, raw, expected) => {
    expect(parseArchivedSessionFields(raw)).toEqual(expected);
  });

  test("startLeaseRenewal coalesces overlapping renewals, respects shouldSkip, forwards errors, and awaits stop", async () => {
    let calls = 0;
    let skipped = false;
    const errors: unknown[] = [];
    const gate = Promise.withResolvers<void>();
    const stop = startLeaseRenewal({
      intervalMS: 10,
      shouldSkip: () => skipped,
      onError: (cause) => errors.push(cause),
      renew: async () => {
        calls += 1;
        if (calls === 1) await gate.promise;
        if (calls === 2) throw new Error("renew-failed");
      },
    });
    await Bun.sleep(35);
    expect(calls).toBe(1);
    gate.resolve();
    await Bun.sleep(30);
    expect(calls).toBeGreaterThanOrEqual(2);
    expect(errors.map((e) => (e instanceof Error ? e.message : String(e)))).toEqual([
      "renew-failed",
    ]);
    skipped = true;
    const beforeSkip = calls;
    await Bun.sleep(25);
    expect(calls).toBe(beforeSkip);
    await stop();
  });

  const tok = { input: 10, output: 5, reasoning: 2, cache: { read: 3, write: 0 } };
  const usr = (id: string) => ({ id, type: "user", time: { created: 1 } });
  const asstTok = (id: string, tokens: unknown = tok) => ({
    id,
    type: "assistant",
    time: { created: 2, completed: 3 },
    tokens,
  });
  const step = (usage: unknown) => ({ usage: { raw: { raw: usage } } });
  const pickUsage = (u: ReturnType<typeof observeOpenCodeUsage>) => [
    u.source,
    u.coverage,
    u.inputTokens,
    u.outputTokens,
    u.reasoningTokens,
    u.cacheReadTokens,
    u.cacheWriteTokens,
  ];

  test("OpenCode usage scopes to exact input interval and rejects missing/zero/invalid/unfinished", () => {
    const msgs = [
      asstTok("new"),
      usr("new-in"),
      asstTok("a"),
      asstTok("b"),
      usr("old-in"),
      asstTok("prev"),
    ];
    expect(pickUsage(observeOpenCodeUsage(msgs, "old-in"))).toEqual([
      "opencode-provider",
      "complete",
      20,
      10,
      4,
      6,
      0,
    ]);
    expect(observeOpenCodeUsage(msgs, "new-in").inputTokens).toBe(10);
    expect(pickUsage(observeOpenCodeUsage(msgs, "outside")).slice(0, 4)).toEqual([
      "unavailable",
      "unavailable",
      null,
      null,
    ]);
    const missing = { id: "m", type: "assistant", time: { created: 2, completed: 3 } };
    for (const m of [
      missing,
      asstTok("z", { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }),
      asstTok("neg", { ...tok, input: -1 }),
      { ...asstTok("run"), time: { created: 2 } },
    ])
      expect(observeOpenCodeUsage([m, usr("in")], "in").inputTokens).toBeNull();
    const partial = observeOpenCodeUsage([asstTok("ok"), missing, usr("in")], "in");
    expect([partial.coverage, partial.inputTokens]).toEqual(["partial", 10]);
  });

  test.each([
    [
      "multi-step sum",
      [
        step({ prompt_tokens: 12, completion_tokens: 4 }),
        step({ prompt_tokens: 3, completion_tokens: 2 }),
      ],
      ["mastra-provider", "complete", 15, 6, null, null, null],
    ],
    [
      "partial step",
      [step({ prompt_tokens: 10, completion_tokens: 2 }), step({})],
      ["mastra-provider", "partial", null, null, null, null, null],
    ],
    [
      "Responses details",
      [
        step({
          input_tokens: 20,
          output_tokens: 10,
          input_tokens_details: { cached_tokens: 0 },
          output_tokens_details: { reasoning_tokens: 2 },
        }),
      ],
      ["mastra-provider", "complete", 20, 10, 2, 0, null],
    ],
    [
      "ignores SDK zeros when raw omits",
      [
        {
          usage: {
            inputTokens: 12,
            outputTokens: 0,
            reasoningTokens: 0,
            cachedInputTokens: 0,
            raw: { raw: { prompt_tokens: 12 } },
          },
        },
      ],
      ["mastra-provider", "complete", 12, null, null, null, null],
    ],
    [
      "retains explicit raw zeros",
      [
        step({
          prompt_tokens: 12,
          completion_tokens: 0,
          prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
          completion_tokens_details: { reasoning_tokens: 0 },
        }),
      ],
      ["mastra-provider", "complete", 12, 0, 0, 0, 0],
    ],
  ] as const)("observeProjectUsage: %s", (_name, steps, exp) => {
    expect(pickUsage(observeProjectUsage([...steps]))).toEqual([...exp]);
  });

  test("Mastra unavailable usage and bounded expiring observations", () => {
    for (const raw of [
      {},
      { prompt_tokens: 0, completion_tokens: 0 },
      { prompt_tokens: Number.NaN, completion_tokens: 1 },
      { prompt_tokens: -1, completion_tokens: 1 },
    ]) {
      const u = observeProjectUsage([step(raw)]);
      expect([u.source, u.inputTokens]).toEqual(["unavailable", null]);
    }
    let now = 0;
    const obs = createUsageObservations(() => now);
    const usage = observeProjectUsage([step({ prompt_tokens: 3, completion_tokens: 2 })]);
    for (let i = 0; i < 129; i++) obs.record(String(i), usage);
    expect([
      obs.get("0").inputTokens,
      obs.get("128").inputTokens,
      createUsageObservations().get("128").inputTokens,
    ]).toEqual([null, 3, null]);
    now = 30 * 60_000;
    expect(obs.get("128").inputTokens).toBeNull();
  });
});
