import { describe, expect, test } from "bun:test";
import { classifyAgentTurn } from "./controller";
import { createAgentFollower, firstChangedLine } from "./follow-agent";
import {
  activityNavigation,
  extractOpenCodeTodos,
  navigationMessages,
  projectOpenCodeSession,
  readableError,
} from "./message-projection";
import {
  createOpenCodeClient,
  listOpenCodeSessionTree,
  readOpenCodeInputMessages,
  readOpenCodeWorkspace,
} from "./opencode-adapter";
import { buildGoalInstructions } from "./prepare-run";
import { parseRetainedMessages } from "./session-archive";

const [sid, pid] = ["ses_owned", "msg_owned"];
const oc = createOpenCodeClient;
const toolPart = (
  name: string,
  state: Record<string, unknown>,
  extra: Record<string, unknown> = {},
) => ({ type: "tool", name, state, time: { created: 1 }, ...extra });

describe("agent turn classification, projection, path/error invariants & pagination", () => {
  const activeUser = { id: "message-new", type: "user", created: 200 };
  const asstTurn = (created: number, finish = "stop", error?: unknown, id = "assistant-new") => ({
    id,
    type: "assistant",
    created,
    completed: created + 20,
    finish,
    ...(error ? { error } : {}),
  });
  const provErr = { message: "model rejected" };

  test.each([
    [[activeUser, asstTurn(100, "stop", undefined, "old")], false, { state: "pending" }],
    [[asstTurn(210), activeUser], true, { state: "pending" }],
    [[asstTurn(210), activeUser], false, { state: "succeeded" }],
    [[asstTurn(210, "error", provErr), activeUser], false, { state: "failed", error: provErr }],
  ] as const)("classifyAgentTurn #%#", (msgs, busy, expected) => {
    expect(classifyAgentTurn([...msgs], activeUser.id, busy)).toEqual(expected);
  });

  test("projects tools/todos, gates paths/diffs, redacts errors, and tracks follower", () => {
    const asst = (id: string, content: unknown[]) =>
      projectOpenCodeSession(
        { data: [{ id, type: "assistant", time: { created: 1 }, content }] },
        { format: "timeline" },
      ).messages;
    const diffMsgs = asst("diff", [
      toolPart("edit", {
        status: "completed",
        input: { path: "src/app.ts" },
        metadata: { diff: "@@ -1,1 +7,2 @@\n+private-diff" },
      }),
    ]);
    expect([
      JSON.stringify(navigationMessages(diffMsgs, false)).includes("src/app.ts") &&
        Boolean(navigationMessages(diffMsgs, false)[0]?.activity?.navigation),
      navigationMessages(diffMsgs, true)[0]?.activity?.navigation,
      JSON.stringify(diffMsgs).includes("private-diff"),
    ]).toEqual([false, { path: "src/app.ts", hasDiff: true, line: 7 }, false]);
    const grouped = projectOpenCodeSession(
      {
        data: [
          {
            id: "a1",
            type: "assistant",
            time: { created: 2 },
            tokens: { input: 100, output: 20 },
            content: [
              { type: "text", text: "Done" },
              toolPart("edit", {
                status: "completed",
                input: { path: "src/app.ts" },
                metadata: { diff: "+ok" },
              }),
            ],
          },
          {
            id: "u1",
            type: "user",
            text: "Context files:\n- @a.ts\n\nFix it",
            time: { created: 1 },
          },
        ],
      },
      {
        includeReasoning: true,
        stripUserPrefix: (raw) => raw.replace(/^Context files:[\s\S]*?\n\n/, ""),
      },
    );
    expect([grouped.contextTokens, grouped.messages.map((m) => [m.id, m.role, m.text])]).toEqual([
      120,
      [
        ["u1", "user", "Fix it"],
        ["a1:text:0", "assistant", "Done"],
        ["a1:tool:0", "tool", "Updated src/app.ts"],
      ],
    ]);
    expect(asst("prev", [{ type: "text", text: "a".repeat(8001) }])[0]).toMatchObject({
      truncated: true,
    });
    expect(
      asst("nat", [
        toolPart("kabiro_browser_browser_screenshot", { status: "completed" }, { id: "s" }),
      ])[0],
    ).toMatchObject({ id: "nat:tool:s", text: "screenshot", activity: { name: "browser" } });
    expect(
      asst("ab", [
        toolPart(
          "kabiro_browser_browser_open",
          { status: "error", error: "401 sk-private" },
          { id: "bo" },
        ),
      ])[0]?.activity?.detail,
    ).not.toContain("sk-private");

    expect(activityNavigation("read", { path: "/ws/src/app.ts" }, {}, "/ws")).toEqual({
      path: "src/app.ts",
    });
    for (const bad of ["/etc/passwd", "../secret", ".git/config", "https://evil.test"])
      expect(activityNavigation("read", { path: bad }, {})).toBeUndefined();
    expect([
      readableError(new Error("HTTP 429 Too Many Requests")).includes("limiting"),
      readableError(new Error("401 sk-private")).includes("sk-private"),
    ]).toEqual([true, false]);

    const todos = extractOpenCodeTodos({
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
    });
    expect(todos.map((t) => t.status)).toEqual(["completed", "in_progress", "cancelled"]);

    const follower = createAgentFollower();
    const edit = (
      id: string,
      path: string,
      status: "running" | "completed" = "completed",
      line?: number,
    ) => ({
      id,
      activity: { name: "edit", status, navigation: { path, ...(line ? { line } : {}) } },
    });
    expect([
      firstChangedLine("@@ -1,3 +1,4 @@\n a\n b\n+c"),
      follower.next("c1", [edit("1", "a.ts")]),
      follower.next("c1", [edit("1", "a.ts"), edit("2", "b.ts", "running")]),
      follower.next("c1", [edit("1", "a.ts"), edit("2", "b.ts", "completed", 5)]),
    ]).toEqual([3, undefined, { path: "b.ts" }, { path: "b.ts", line: 5 }]);
    expect(
      parseRetainedMessages(
        Array.from({ length: 120 }, (_, i) => ({
          id: `m-${i}`,
          role: "assistant" as const,
          text: `R${i}`,
          at: i,
        })),
      ).length,
    ).toBe(100);
  });

  test("validates OpenCode workspace paths, goal instructions, and deduplicated message pagination", async () => {
    expect(
      (
        await readOpenCodeWorkspace(
          oc(async () =>
            Response.json({ directory: "/code/app", project: { directory: "/code/app" } }),
          ),
        )
      ).checkoutDirectory,
    ).toBe("/code/app");
    for (const dir of ["/", "../project", "/code/project/"])
      await expect(
        readOpenCodeWorkspace(
          oc(async () => Response.json({ directory: dir, project: { directory: dir } })),
        ),
      ).rejects.toThrow("directory is invalid");
    expect(buildGoalInstructions(2)).toContain("You are Kabiro");
    expect(buildGoalInstructions(2)).toContain("satisfy 2 acceptance criteria");
    expect(() => buildGoalInstructions(0)).toThrow();

    const msg = (id: string) => ({ id, type: "synthetic", time: { created: 1 } });
    const paged = oc(async (_r, p) =>
      Response.json(
        new URL(`http://x${p}`).searchParams.has("cursor")
          ? { data: [msg("m_shared"), msg(pid)], cursor: { next: "more" } }
          : { data: [msg("m_new"), msg("m_shared")], cursor: { next: "p2" } },
      ),
    );
    expect((await readOpenCodeInputMessages(paged, sid, pid)).data.map((m) => m.id)).toEqual([
      "m_new",
      "m_shared",
      pid,
    ]);

    const pages: Record<string, Array<{ id: string }>> = {
      root: [{ id: "a" }, { id: "b" }],
      a: [{ id: "c" }],
    };
    expect(
      await listOpenCodeSessionTree(
        {
          session: {
            list: async ({ parentID }) => ({ data: pages[parentID ?? ""] ?? [], cursor: {} }),
          },
        },
        "root",
      ),
    ).toEqual(["root", "a", "b", "c"]);
  });
});
