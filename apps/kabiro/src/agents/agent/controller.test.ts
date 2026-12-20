import { describe, expect, test } from "bun:test";
import type { createDatabase } from "#db/client";
import type { AgentTurnCommand } from "#domain/agent-execution";
import type { RuntimeHub } from "../../coding/runtime/hub";
import { listOpenCodeSessionTree } from "../../platform/usage/api";
import { assertSameCommandScope, type CommandScopeExpectation } from "../turn-authority/api";
import { buildGoalInstructions } from "./change-admission";
import { agentTodoItemSchema } from "./contracts";
import { classifyAgentTurn, projectFailureNotice, readableError } from "./controller-types";
import { createAgentFollower, firstChangedLine } from "./follow-agent";
import {
  activityNavigation,
  extractOpenCodeTodos,
  navigationMessages,
  projectMessages,
} from "./message-projection";
import {
  cancelQueuedOpenCodeInput,
  connectOpenCodeBrowser,
  connectOpenCodeSources,
  createActivityWake,
  createOpenCodeClient,
  createOpenCodeEvents,
  interruptOpenCodeSession,
  promptRecordedOpenCodeInput,
  readOpenCodeInputMessages,
  readOpenCodeWorkspace,
  syncOpenCodeInputGuidance,
} from "./opencode-adapter";
import { parseRetainedMessages } from "./session-archive";
import { createCodingRuntimeShutdown, waitForBuildSandbox } from "./stop";

const [sid, pid] = ["ses_owned", "msg_owned"];
const ok = (data: unknown) => Response.json({ data });
const noContent = () => new Response(null, { status: 204 });
const oc = createOpenCodeClient;
const toolPart = (
  name: string,
  state: Record<string, unknown>,
  extra: Record<string, unknown> = {},
) => ({ type: "tool", name, state, time: { created: 1 }, ...extra });

describe("agent turn classification, projection, OpenCode adapter, follower & shutdown", () => {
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

  test("projects tools/todos, gates paths/diffs, redacts errors, tracks follower, and validates command scope", () => {
    const asst = (id: string, content: unknown[]) =>
      projectMessages({ data: [{ id, type: "assistant", time: { created: 1 }, content }] });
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
      projectFailureNotice({ state: "stopped", summary: null }).includes("stopped"),
    ]).toEqual([true, false, true]);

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
    expect(
      agentTodoItemSchema
        .array()
        .parse(todos)
        .map((t) => t.status),
    ).toEqual(["completed", "in_progress", "cancelled"]);

    const follower = createAgentFollower();
    const edit = (
      id: string,
      path: string,
      status: "running" | "completed" = "completed",
      diff?: string,
    ) => ({
      id,
      activity: { name: "edit", status, navigation: { path, ...(diff ? { diff } : {}) } },
    });
    expect([
      firstChangedLine("@@ -1,3 +1,4 @@\n a\n b\n+c"),
      follower.next("c1", [edit("1", "a.ts")]),
      follower.next("c1", [edit("1", "a.ts"), edit("2", "b.ts", "running")]),
      follower.next("c1", [
        edit("1", "a.ts"),
        edit("2", "b.ts", "completed", "@@ -1,1 +5,2 @@\n+x"),
      ]),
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

    const u = (h: string) =>
      `${h.repeat(8)}-${h.repeat(4)}-4${h.repeat(3)}-8${h.repeat(3)}-${h.repeat(12)}`;
    const cmd: AgentTurnCommand = {
      kind: "project-message",
      commandId: u("1"),
      projectId: u("2"),
      createdBy: u("4"),
      conversationId: u("a"),
      ticketId: null,
      space: "project",
      text: "Plan",
    };
    for (const [exp, allowed] of [
      [{ projectId: u("2"), createdBy: u("4") }, true],
      [{ projectId: u("3"), createdBy: u("4") }, false],
      [{ projectId: u("2"), createdBy: u("5") }, false],
    ] as Array<[CommandScopeExpectation, boolean]>) {
      if (allowed) expect(() => assertSameCommandScope(cmd, exp)).not.toThrow();
      else expect(() => assertSameCommandScope(cmd, exp)).toThrow("reused with different input");
    }
  });

  test("OpenCode workspace, prompts, pagination, guidance sync, facades, events & shutdown", async () => {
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
    expect(buildGoalInstructions(2)).toContain("Kabiro Build goal v1: criteria=2");
    expect(() => buildGoalInstructions(0)).toThrow();

    const receipt = {
      id: pid,
      sessionID: sid,
      type: "user" as const,
      time: { created: 1 },
      delivery: "queue" as const,
      payload: { text: "Recorded" },
    };
    const inp = { sessionID: sid, promptID: pid, text: "Recorded", bootstrap: false };
    let queued = false;
    const client = oc(async (req) =>
      new URL(req.url).pathname.endsWith("/prompt") ? ok(receipt) : ok(queued ? [receipt] : []),
    );
    expect([
      (await promptRecordedOpenCodeInput(client, inp, true)).state,
      (await promptRecordedOpenCodeInput(client, inp, false)).state,
    ]).toEqual(["queued", "promoted"]);
    queued = true;
    expect((await promptRecordedOpenCodeInput(client, inp, false)).state).toBe("queued");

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

    const entries = new Map<string, unknown>([
      ["other", "Keep"],
      ["kabiro-skill-old", "Old"],
    ]);
    await syncOpenCodeInputGuidance(
      oc(async (req, path) => {
        const key = decodeURIComponent(path.slice(path.lastIndexOf("/") + 1));
        if (req.method === "GET") return ok([...entries].map(([k, v]) => ({ key: k, value: v })));
        if (req.method === "PUT") entries.set(key, (await req.json()).value);
        else if (req.method === "DELETE") entries.delete(key);
        return noContent();
      }),
      {
        sessionID: sid,
        skills: [{ id: "kabiro-new" }],
        skillManifest: {
          files: [{ path: "kabiro-new/SKILL.md", body: Buffer.from("Exact").toString("base64") }],
        },
      },
    );
    expect([
      entries.get("kabiro-skill-kabiro-new"),
      entries.has("kabiro-skill-old"),
      entries.get("other"),
    ]).toEqual(["Exact", false, "Keep"]);

    const tree = oc(async (_r, p) => {
      const u = new URL(p, "http://x");
      return u.pathname === `/api/session/${sid}`
        ? ok({ id: sid, location: { directory: "/code/app" } })
        : Response.json({
            data:
              u.searchParams.get("parentID") === sid
                ? [{ id: "ses_child", parentID: sid, location: { directory: "/code/app" } }]
                : [],
            cursor: {},
          });
    });
    expect(await listOpenCodeSessionTree(tree, sid)).toEqual([sid, "ses_child"]);

    const mkCtrl = (active: unknown = {}) =>
      oc(async (_r, p) =>
        p.startsWith("/api/shell")
          ? ok([])
          : p.startsWith("/api/session?")
            ? Response.json({ data: [], cursor: {} })
            : p.endsWith("/interrupt")
              ? Response.json({ interrupted: false })
              : p.endsWith("/inbox")
                ? ok([])
                : p.endsWith("/active")
                  ? ok(active)
                  : ok({ id: sid, location: { directory: "/code/app" } }),
      );
    expect([
      await interruptOpenCodeSession(mkCtrl(), sid),
      await interruptOpenCodeSession(mkCtrl({ [sid]: { type: "running" } }), sid),
    ]).toEqual(["interrupted", "unconfirmed"]);

    let cancelled = false;
    await cancelQueuedOpenCodeInput(
      oc(async (r, p) => {
        if (r.method === "DELETE") {
          cancelled = true;
          return noContent();
        }
        return p.endsWith("/inbox")
          ? ok(cancelled ? [] : [receipt])
          : ok({ id: sid, location: { directory: "/code/app" } });
      }),
      sid,
      pid,
    );
    expect(cancelled).toBe(true);

    for (const [name, fn, expectedUrl] of [
      [
        "kabiro_browser",
        connectOpenCodeBrowser,
        "http://kabiro.test/internal/build-browser/owned/turn",
      ],
      ["kabiro_sources", connectOpenCodeSources, "http://kabiro.test/internal/mcp/owned/turn"],
    ] as const) {
      await fn(
        oc(async (r) => {
          if (r.method === "PUT") {
            expect((await r.json()).config.url).toBe(expectedUrl);
            return noContent();
          }
          return ok([{ name, status: { status: "connected" } }]);
        }),
        "http://kabiro.test/internal/build-browser/owned/turn",
        "cap",
      );
      await expect(
        fn(
          oc(async (r) =>
            r.method === "PUT" ? noContent() : ok([{ name, status: { status: "failed" } }]),
          ),
          "http://kabiro.test/internal/build-browser/owned/turn",
          "cap",
        ),
      ).rejects.toThrow("did not connect before Build dispatch");
    }

    const [seen, streams]: [string[], ReadableStreamDefaultController<Uint8Array>[]] = [[], []];
    const events = createOpenCodeEvents(() =>
      oc(
        async (req) =>
          new Response(
            new ReadableStream<Uint8Array>({
              start(c) {
                streams.push(c);
                c.enqueue(
                  new TextEncoder().encode(
                    `data: ${JSON.stringify({ id: `e${streams.length}`, type: "server.connected", data: {} })}\n\n`,
                  ),
                );
                req.signal.addEventListener("abort", () => {
                  try {
                    c.close();
                  } catch {}
                });
              },
            }),
            { headers: { "content-type": "text/event-stream" } },
          ),
      ),
    );
    const off = events.subscribe("owned", (t) => seen.push(t));
    for (let i = 0; i < 50 && !seen.includes("server.connected"); i++) await Bun.sleep(10);
    streams[0]?.close();
    for (let i = 0; i < 100 && seen.filter((t) => t === "server.connected").length < 2; i++)
      await Bun.sleep(15);
    expect(seen).toContain("kabiro.disconnected");
    off();
    await events.shutdown();

    const ctrl = new AbortController();
    const wake = createActivityWake(ctrl.signal);
    const rev = wake.revision();
    wake.notify();
    await wake.wait(rev, 5_000);
    wake.dispose();

    const effects: string[] = [];
    await createCodingRuntimeShutdown(
      {} as ReturnType<typeof createDatabase>,
      {
        connected: (id: string) => {
          effects.push(`connected:${id}`);
          return true;
        },
        request: async () => ok([]),
      } as unknown as RuntimeHub,
      {
        drainAttempt: async (id) => {
          effects.push(`drain:${id}`);
          throw new Error("fail");
        },
        markUnavailable: async (id) => {
          effects.push(`unknown:${id}`);
        },
      },
    )("a1");
    expect(effects).toEqual(["connected:a1", "drain:a1", "unknown:a1"]);

    let polls = 0;
    expect(
      (
        await waitForBuildSandbox(
          "a1",
          async () => ({
            active: true,
            runtimeAttemptID: "a1",
            runtimeState: ++polls >= 3 ? "ready" : "starting",
          }),
          () => false,
          async () => {},
        )
      ).runtimeAttemptID,
    ).toBe("a1");
    await expect(
      waitForBuildSandbox(
        "a1",
        async () => ({ active: true, runtimeAttemptID: "a1", runtimeState: "failed" }),
        () => false,
      ),
    ).rejects.toThrow("failed before OpenCode");
  });
});
