import { expect, test } from "bun:test";
import {
  executionInputChunk,
  projectExecutionActions,
  sanitizeExecutionInput,
} from "./review-execution";

function unchunk(text: string, size: number, checkUTF8 = false) {
  let out = "";
  let offset = 0;
  for (;;) {
    const ch = executionInputChunk(text, offset, size);
    if (checkUTF8) {
      expect(Buffer.byteLength(ch.input)).toBeLessThanOrEqual(size);
      expect(ch.input).not.toContain("\ufffd");
    }
    out += ch.input;
    if (ch.nextInputOffset === null) return out;
    if (checkUTF8) expect(ch.nextInputOffset).toBeGreaterThan(offset);
    offset = ch.nextInputOffset;
  }
}

const mkTool = (
  id: string,
  name: string,
  state: Record<string, unknown>,
  time?: { created: number; completed: number },
) => ({ id, type: "tool", name, state, ...(time ? { time } : {}) });

test("sanitizeExecutionInput redacts credentials, keys, overlaps, and chunks cleanly with UTF-8", () => {
  const cmd =
    "curl http://admin:private-url-password@localhost/path?token=private-query-token -H 'Authorization: Bearer private-bearer' -H 'Ocp-Apim-Subscription-Key: private-apim' && API_KEY='private-assignment' pnpm test";
  const safe = sanitizeExecutionInput(
    { command: cmd, nested: { password: "private-property", ordinary: "known-runtime-secret" } },
    ["known-runtime-secret"],
  );
  const secrets = [
    "private-url-password",
    "private-query-token",
    "private-bearer",
    "private-apim",
    "private-assignment",
    "private-property",
    "known-runtime-secret",
  ];
  for (const s of secrets) expect(safe.text).not.toContain(s);
  expect([
    safe.redacted,
    safe.omitted,
    safe.text.includes("pnpm test"),
    safe.text.includes("localhost"),
  ]).toEqual([true, false, true, true]);
  expect(unchunk(safe.text, 19)).toBe(safe.text);
  const utf8 = "ä🙂".repeat(4_000);
  expect(unchunk(utf8, 1_024, true)).toBe(utf8);

  const keyed = sanitizeExecutionInput(
    { apiKey: "private-property", "opaque-configuration-value": "ordinary" },
    ["opaque-configuration-value"],
  );
  expect([
    keyed.redacted,
    keyed.text.includes("ordinary"),
    keyed.text.includes("private-property"),
    keyed.text.includes("opaque-configuration-value"),
  ]).toEqual([true, true, false, false]);
  expect(sanitizeExecutionInput("prefix abcde suffix", ["a", "abcde", "D"]).text).toBe(
    '"prefix <REDACTED> suffix"',
  );
});

test("projectExecutionActions redacts prose/outputs/patches, gates timestamps, and exposes selected helper patch", () => {
  const t1 = { created: 1, completed: 2 };
  const page = {
    data: [
      { id: "prompt", type: "user", text: "private-prompt" },
      {
        id: "message",
        type: "assistant",
        content: [
          { type: "reasoning", text: "private-reasoning" },
          mkTool("shell", "shell", {
            status: "error",
            input: { command: "pnpm test" },
            content: [{ text: "private-native-output" }],
            error: "private-native-error",
          }),
          mkTool("patch", "patch", {
            status: "completed",
            input: { patchText: "*** Update File: src/app.ts\n+private-patch-body" },
          }),
          mkTool("fill", "kabiro_browser_browser_fill", {
            status: "completed",
            input: { ref: "field", value: "private-typed-value" },
          }),
          { type: "tool", name: "unknown tool", state: {} },
        ],
      },
    ],
    cursor: { next: "next-native-page" },
  };
  const proj = projectExecutionActions(page, []);
  const a0 = proj.actions[0];
  expect([proj.actions.length, proj.unclassified, proj.nextCursor]).toEqual([
    3,
    1,
    "next-native-page",
  ]);
  expect([a0?.messageID, a0?.partID, a0?.tool, a0?.state]).toEqual([
    "message",
    "shell",
    "shell",
    "error",
  ]);
  expect(a0?.inputSHA256).toMatch(/^[a-f0-9]{64}$/);
  expect(proj.actions[1]?.input).toContain("src/app.ts");
  expect(proj.actions[2]?.inputOmitted).toBe(true);
  expect(JSON.stringify(proj)).not.toContain("private-");
  expect(
    JSON.stringify(projectExecutionActions(page, [], Number.POSITIVE_INFINITY, 2)),
  ).not.toContain("private-typed-value");

  const sh = (id: string, time?: { created: number; completed: number }) =>
    mkTool(id, "shell", { status: "completed", input: { command: `echo ${id}` } }, time);
  const timed = projectExecutionActions(
    {
      data: [
        {
          id: "o",
          type: "assistant",
          content: [sh("candidate", t1), sh("later", { created: 4, completed: 5 }), sh("unknown")],
        },
      ],
      cursor: {},
    },
    [],
    3,
  );
  expect([timed.actions.map((a) => a.partID), timed.unclassified, timed.laterActions]).toEqual([
    ["candidate"],
    1,
    1,
  ]);

  const patchText = [
    "*** Begin Patch",
    "*** Add File: /tmp/opencode/qa-reader.mjs",
    '+const database = "postgresql://qa:private-dsn-password@localhost/forms";',
    '+const viewer = {"password": "private-generated-password"};',
    "+const fixtureToken = `private token with spaces`;",
    '+const approved = "historical protected value";',
    `+await sql\`INSERT INTO qa_viewers (id, role) VALUES (\${ownedID}, 'viewer')\`;`,
    "*** End Patch",
  ].join("\n");
  const patchPage = {
    data: [
      {
        id: "m",
        type: "assistant",
        content: [
          mkTool("helper-patch", "patch", { status: "completed", input: { patchText } }, t1),
          mkTool(
            "other-patch",
            "patch",
            {
              status: "completed",
              input: { patchText: "*** Add File: src/app.ts\n+unselected-body" },
            },
            t1,
          ),
        ],
      },
    ],
    cursor: {},
  };
  const idx = projectExecutionActions(patchPage, ["historical protected value"], 3);
  expect([
    idx.actions[0]?.input?.includes("INSERT INTO qa_viewers"),
    idx.actions[0]?.input?.includes('"bodyAvailable":true'),
  ]).toEqual([false, true]);
  const sel = projectExecutionActions(patchPage, ["historical protected value"], 3, 0);
  const body = sel.actions[0];
  if (!body) throw new Error("Missing selected helper patch");
  expect([
    body.redacted,
    body.inputOmitted,
    body.input?.includes("INSERT INTO qa_viewers"),
    body.input?.includes("/tmp/opencode/qa-reader.mjs"),
  ]).toEqual([true, false, true, true]);
  for (const s of [
    "private-dsn-password",
    "private-generated-password",
    "private token with spaces",
    "historical protected value",
  ])
    expect(body.input).not.toContain(s);
  expect(sel.actions[1]?.input).not.toContain("unselected-body");
  expect(unchunk(body.input ?? "", 19)).toBe(body.input);
});
