import { describe, expect, test } from "bun:test";
import type { createDatabase } from "#db/client";
import type { RuntimeHub } from "../../coding/runtime/hub";
import { listOpenCodeSessionTree } from "../../platform/usage/api";
import {
  cancelQueuedOpenCodeInput,
  confirmSettledOpenCodeInput,
  connectOpenCodeBrowser,
  connectOpenCodeSources,
  createActivityWake,
  createOpenCodeClient,
  createOpenCodeEvents,
  decodeOpenCodeAdmission,
  ensureOpenCodeMessageBoundary,
  installedOpenCodeSkillIDs,
  interruptOpenCodeSession,
  promptRecordedOpenCodeInput,
  readOpenCodeInputMessages,
  readOpenCodeWorkspace,
  syncOpenCodeInputGuidance,
} from "./opencode-adapter";
import { createCodingRuntimeShutdown, waitForBuildSandbox } from "./runtime-lifecycle";
import { assertOpenCodeSessionMatches, buildGoalInstructions } from "./turn-lifecycle";

const sid = "ses_owned";
const pid = "msg_owned";
const input = { sessionID: sid, promptID: pid, text: "Recorded work", bootstrap: false };
const receipt = {
  id: pid,
  sessionID: sid,
  type: "user" as const,
  time: { created: 1 },
  delivery: "queue" as const,
  payload: { text: input.text },
};
const ok = (data: unknown) => Response.json({ data });
const noContent = () => new Response(null, { status: 204 });
const oc = createOpenCodeClient;

describe("workspace, skills, goal instructions & boundary", () => {
  test("validates workspace paths, built-in skills, goal instructions, and session identity", async () => {
    const good = oc(async () =>
      Response.json({ directory: "/code/app", project: { directory: "/code/app" } }),
    );
    expect(await readOpenCodeWorkspace(good)).toEqual({
      location: { directory: "/code/app" },
      checkoutDirectory: "/code/app",
    });
    for (const dir of ["/", "../project", "/code/project/"]) {
      await expect(
        readOpenCodeWorkspace(
          oc(async () => Response.json({ directory: dir, project: { directory: dir } })),
        ),
      ).rejects.toThrow("directory is invalid");
    }
    const id = `kabiro-${crypto.randomUUID()}`;
    expect(
      installedOpenCodeSkillIDs([
        { id: "browser", path: "skill://browser/SKILL.md" },
        { id, path: `/opt/kabiro/admitted-skills/${id}/SKILL.md` },
      ]),
    ).toEqual([id]);

    expect(buildGoalInstructions(2)).toContain("Kabiro Build goal v1: criteria=2");
    expect(() => buildGoalInstructions(0)).toThrow();
    const valid = {
      id: "ses_1",
      location: { directory: "/workspace" },
      model: { providerID: "kabiro", id: "gpt-5" },
    };
    const exp = { sessionID: "ses_1", directory: "/workspace", modelID: "gpt-5" };
    expect(() => assertOpenCodeSessionMatches(valid, exp, "mismatch")).not.toThrow();
    expect(() =>
      assertOpenCodeSessionMatches(
        { ...valid, model: { providerID: "openai", id: "gpt-5" } },
        exp,
        "mismatch",
      ),
    ).toThrow("mismatch");
  });

  test("ensureOpenCodeMessageBoundary appends question deny idempotently and rejects malformed sessions", async () => {
    const denyQ = { action: "question", resource: "*", effect: "deny" as const };
    let perms: unknown[] | undefined = [{ action: "*", resource: "*", effect: "allow" }];
    let writes = 0;
    const client = oc(async (req, path) => {
      if (path.includes("/message")) return ok([{ id: "m1", type: "user" }]);
      if (req.method === "PATCH") {
        writes++;
        perms = (await req.json()).permissions;
        return noContent();
      }
      return ok({ id: sid, permissions: perms });
    });
    await ensureOpenCodeMessageBoundary(client, sid);
    expect(perms?.at(-1)).toEqual(denyQ);
    await ensureOpenCodeMessageBoundary(client, sid);
    expect(writes).toBe(1);

    const bad = oc(async (_req, path) =>
      path.includes("/message") ? ok([{ id: "m1" }]) : ok({ id: "ses_other", permissions: [] }),
    );
    await expect(ensureOpenCodeMessageBoundary(bad, sid)).rejects.toThrow("interaction boundary");
  });
});

describe("admission, pagination, guidance sync & stop", () => {
  test("decodes admission receipts, promotes/queues prompts, paginates messages, and syncs guidance", async () => {
    expect(decodeOpenCodeAdmission(receipt, input)).toEqual({
      id: pid,
      sessionID: sid,
      state: "queued",
    });
    for (const bad of [null, { ...receipt, id: "other" }, { ...receipt, delivery: "steer" }]) {
      expect(() => decodeOpenCodeAdmission(bad, input)).toThrow("admission");
    }

    let queued = false;
    const client = oc(async (req) => {
      const p = new URL(req.url).pathname;
      if (p.endsWith("/prompt")) return ok(receipt);
      if (p.endsWith("/inbox")) return ok(queued ? [receipt] : []);
      throw new Error(`Unexpected ${p}`);
    });
    expect((await promptRecordedOpenCodeInput(client, input, false)).state).toBe("promoted");
    queued = true;
    expect((await promptRecordedOpenCodeInput(client, input, false)).state).toBe("queued");

    const msg = (id: string) => ({ id, type: "synthetic", time: { created: 1 } });
    const paged = oc(async (_req, path) =>
      Response.json(
        new URL(`http://opencode.runtime${path}`).searchParams.has("cursor")
          ? { data: [msg("m_shared"), msg(pid)], cursor: { next: "more" } }
          : { data: [msg("m_new"), msg("m_shared")], cursor: { next: "p2" } },
      ),
    );
    expect((await readOpenCodeInputMessages(paged, sid, pid)).data.map((m) => m.id)).toEqual([
      "m_new",
      "m_shared",
      pid,
    ]);
    await expect(
      readOpenCodeInputMessages(
        oc(async () => Response.json({ data: [], cursor: { next: "loop" } })),
        sid,
        pid,
      ),
    ).rejects.toThrow("repeated a message cursor");

    const entries = new Map<string, unknown>([
      ["other", "Keep"],
      ["kabiro-skill-old", "Old"],
    ]);
    const gClient = oc(async (req, path) => {
      const key = decodeURIComponent(path.slice(path.lastIndexOf("/") + 1));
      if (req.method === "GET") return ok([...entries].map(([k, v]) => ({ key: k, value: v })));
      if (req.method === "PUT") entries.set(key, (await req.json()).value);
      else if (req.method === "DELETE") entries.delete(key);
      return noContent();
    });
    await syncOpenCodeInputGuidance(gClient, {
      sessionID: sid,
      skills: [{ id: "kabiro-new" }],
      skillManifest: {
        files: [{ path: "kabiro-new/SKILL.md", body: Buffer.from("Exact").toString("base64") }],
      },
    });
    expect(entries.get("kabiro-skill-kabiro-new")).toBe("Exact");
    expect(entries.has("kabiro-skill-old")).toBe(false);
    expect(entries.get("other")).toBe("Keep");
  });

  test("interrupts sessions, confirms settlement, cancels queued input, and validates ancestry", async () => {
    const treeClient = oc(async (_req, path) => {
      const url = new URL(path, "http://opencode.runtime");
      if (url.pathname === `/api/session/${sid}`)
        return ok({ id: sid, location: { directory: "/code/app" } });
      return Response.json({
        data:
          url.searchParams.get("parentID") === sid
            ? [{ id: "ses_child", parentID: sid, location: { directory: "/code/app" } }]
            : [],
        cursor: {},
      });
    });
    expect(await listOpenCodeSessionTree(treeClient, sid)).toEqual([sid, "ses_child"]);

    const mkCtrl = (o: { active?: unknown; inbox?: unknown; shells?: unknown } = {}) =>
      oc(async (_req, path) => {
        if (path.startsWith("/api/shell")) return ok(o.shells ?? []);
        if (path.startsWith("/api/session?")) return Response.json({ data: [], cursor: {} });
        if (path.endsWith("/interrupt")) return Response.json({ interrupted: false });
        if (path.endsWith("/inbox")) return ok(o.inbox ?? []);
        if (path.endsWith("/active")) return ok(o.active ?? {});
        return ok({ id: sid, location: { directory: "/code/app" } });
      });
    expect(await interruptOpenCodeSession(mkCtrl(), sid)).toBe("interrupted");
    expect(
      await interruptOpenCodeSession(mkCtrl({ active: { [sid]: { type: "running" } } }), sid),
    ).toBe("unconfirmed");
    expect(await confirmSettledOpenCodeInput(mkCtrl(), sid, pid)).toBe(true);
    expect(await confirmSettledOpenCodeInput(mkCtrl({ inbox: [receipt] }), sid, pid)).toBe(false);
    expect(
      await confirmSettledOpenCodeInput(
        oc(async () =>
          Response.json({ _tag: "SessionNotFoundError", sessionID: sid }, { status: 404 }),
        ),
        sid,
        pid,
      ),
    ).toBe(true);

    let pending = true;
    const cancelClient = oc(async (req, path) => {
      if (path.startsWith("/api/shell")) return ok([]);
      if (path.startsWith("/api/session?")) return Response.json({ data: [], cursor: {} });
      if (req.method === "DELETE") {
        pending = false;
        return noContent();
      }
      if (path.endsWith("/inbox")) return ok(pending ? [receipt] : []);
      if (path.endsWith("/active")) return ok({});
      return ok({ id: sid, location: { directory: "/code/app" } });
    });
    expect(await cancelQueuedOpenCodeInput(cancelClient, sid, pid)).toBe(true);
  });

  test.each([
    [
      "kabiro_browser",
      connectOpenCodeBrowser,
      "http://kabiro.test/internal/build-browser/owned/turn",
    ],
    ["kabiro_sources", connectOpenCodeSources, "http://kabiro.test/internal/mcp/owned/turn"],
  ] as const)(
    "%s registers facade and enforces connected status",
    async (name, connect, expectedUrl) => {
      const okClient = oc(async (req) => {
        if (req.method === "PUT") {
          expect((await req.json()).config.url).toBe(expectedUrl);
          return noContent();
        }
        return ok([{ name, status: { status: "connected" } }]);
      });
      await connect(okClient, "http://kabiro.test/internal/build-browser/owned/turn", "cap");

      const badClient = oc(async (req) =>
        req.method === "PUT" ? noContent() : ok([{ name, status: { status: "failed" } }]),
      );
      await expect(
        connect(badClient, "http://kabiro.test/internal/build-browser/owned/turn", "cap"),
      ).rejects.toThrow("did not connect before Build dispatch");
    },
  );
});

describe("events, activity wake, shutdown & sandbox wait", () => {
  test("createOpenCodeEvents multiplexes/reconnects/shuts down and createActivityWake coalesces", async () => {
    const seen: string[] = [];
    const streams: ReadableStreamDefaultController<Uint8Array>[] = [];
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
    expect(seen).toContain("server.connected");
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
    const w = wake.wait(wake.revision(), 5_000);
    ctrl.abort();
    await w;
    wake.dispose();
  });

  test("coding runtime shutdown drains attempts and waitForBuildSandbox stops on failure/abort", async () => {
    const effects: string[] = [];
    const hub = {
      connected: (id: string) => {
        effects.push(`connected:${id}`);
        return true;
      },
      request: async () => ok([]),
    } as unknown as RuntimeHub;
    const shutdown = createCodingRuntimeShutdown({} as ReturnType<typeof createDatabase>, hub, {
      drainAttempt: async (id) => {
        effects.push(`drain:${id}`);
        throw new Error("fail");
      },
      markUnavailable: async (id) => {
        effects.push(`unknown:${id}`);
      },
    });
    await shutdown("a1");
    expect(effects).toEqual(["connected:a1", "drain:a1", "unknown:a1"]);

    let polls = 0;
    const ready = await waitForBuildSandbox(
      "a1",
      async () => ({
        active: true,
        runtimeAttemptID: "a1",
        runtimeState: ++polls >= 3 ? "ready" : "starting",
      }),
      () => false,
      async () => {},
    );
    expect(ready.runtimeAttemptID).toBe("a1");
    await expect(
      waitForBuildSandbox(
        "a1",
        async () => ({ active: true, runtimeAttemptID: "a1", runtimeState: "failed" }),
        () => false,
      ),
    ).rejects.toThrow("failed before OpenCode");
    await expect(
      waitForBuildSandbox(
        "a1",
        async () => ({ active: false, runtimeAttemptID: "a1", runtimeState: "starting" }),
        () => false,
      ),
    ).rejects.toThrow("startup was stopped");
  });
});
