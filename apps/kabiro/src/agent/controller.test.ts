import { expect, test } from "bun:test";
import { activityNavigation } from "./activity-navigation";
import { agentMessageSchema } from "./contracts";
import { projectFailureNotice } from "./failure-notice";
import { navigationMessages, projectMessages } from "./message-projection";
import { readableError } from "./native-errors";
import { classifyAgentTurn } from "./turn-outcome";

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
