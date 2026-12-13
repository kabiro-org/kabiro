import { describe, expect, spyOn, test } from "bun:test";
import type { createDatabase } from "#db/client";
import type { RuntimeHub } from "../../coding/runtime/hub";
import {
  cancelQueuedOpenCodeInput,
  confirmSettledOpenCodeInput,
  createOpenCodeClient,
  decodeOpenCodeAdmission,
  ensureOpenCodeMessageBoundary,
  installedOpenCodeSkillIDs,
  interruptOpenCodeSession,
  listOpenCodeSessionTree,
  promptRecordedOpenCodeInput,
  readOpenCodeInputMessages,
  readOpenCodeWorkspace,
  syncOpenCodeInputGuidance,
} from "./opencode-adapter";
import { createActivityWake, createOpenCodeEvents } from "./opencode-events";
import { connectOpenCodeBrowser, connectOpenCodeSources } from "./opencode-helpers";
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

test("workspace discovery, built-in Skill URIs, Build goal instructions, and session match", async () => {
  for (const dir of ["/workspaces/project", "/code/my-python-app", "/code/monorepo/backend"]) {
    const c = oc(async (req, path) => {
      expect([req.method, path]).toEqual(["GET", "/api/location"]);
      return Response.json({ directory: dir, project: { directory: dir } });
    });
    expect(await readOpenCodeWorkspace(c)).toEqual({
      location: { directory: dir },
      checkoutDirectory: dir,
    });
  }
  for (const dir of ["/", "../project", "/code/../project", "/code/project/", "/code/\nproject"]) {
    const c = oc(async () => Response.json({ directory: dir, project: { directory: dir } }));
    await expect(readOpenCodeWorkspace(c)).rejects.toThrow("directory is invalid");
  }
  const id = `kabiro-${crypto.randomUUID()}`;
  expect(
    installedOpenCodeSkillIDs([
      { id: "browser", path: "skill://browser/SKILL.md" },
      { id: "git", path: "skill://git/SKILL.md" },
      { id, path: `/opt/kabiro/admitted-skills/${id}/SKILL.md` },
    ]),
  ).toEqual([id]);
  expect(
    installedOpenCodeSkillIDs([
      { id: "browser", path: "skill://another/SKILL.md" },
      { id: "git", path: "/workspace/project/.opencode/skills/git/SKILL.md" },
    ]),
  ).toEqual(["browser", "git"]);

  const goal = buildGoalInstructions(2);
  expect([
    goal.includes("Kabiro Build goal v1: criteria=2"),
    goal.includes("No JSON completion form is required."),
  ]).toEqual([true, true]);
  expect(() => buildGoalInstructions(0)).toThrow();
  expect(() => buildGoalInstructions(101)).toThrow();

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
      "custom mismatch",
    ),
  ).toThrow("custom mismatch");
});

describe("Kabiro Coding native interaction boundary", () => {
  const denyQ = { action: "question", resource: "*", effect: "deny" as const };
  const restricted = [
    { action: "*", resource: "*", effect: "deny" as const },
    { action: "read", resource: "*", effect: "allow" as const },
    { action: "shell", resource: "*", effect: "ask" as const },
  ];
  type Flags = {
    lost?: boolean;
    unconfirmed?: boolean;
    foreign?: boolean;
    malformed?: boolean;
    malformedRules?: boolean;
    omitted?: boolean;
  };
  const boundary = (initial = restricted, b: Flags = {}) => {
    let perms = b.omitted ? undefined : structuredClone(initial);
    let writes = 0,
      reads = 0;
    const client = oc(async (req, path) => {
      if (path.startsWith("/api/model")) return ok([]);
      if (path.includes("/message")) return ok([{ id: "msg_existing", type: "user" }]);
      if (path !== `/api/session/${sid}`) throw new Error("No forms");
      if (req.method === "PATCH") {
        writes++;
        if (!b.unconfirmed) perms = (await req.json()).permissions;
        if (b.lost) throw new Error("Lost reply");
        return noContent();
      }
      reads++;
      return ok({
        id: b.foreign ? "ses_other" : sid,
        permissions: b.malformed
          ? null
          : b.malformedRules
            ? [{ ...denyQ, effect: "unknown" }]
            : perms,
      });
    });
    return { client, perms: () => perms, writes: () => writes, reads: () => reads };
  };
  test("confirms question deny on omitted/restricted/wildcard/lost-reply and rejects invalid evidence", async () => {
    const om = boundary([], { omitted: true });
    await ensureOpenCodeMessageBoundary(om.client, sid);
    expect([om.perms(), om.writes(), om.reads()]).toEqual([[denyQ], 1, 2]);
    await ensureOpenCodeMessageBoundary(om.client, sid);
    expect(om.writes()).toBe(1);

    const unc = boundary([], { omitted: true, unconfirmed: true });
    await expect(ensureOpenCodeMessageBoundary(unc.client, sid)).rejects.toThrow(
      "interaction boundary",
    );
    expect([unc.writes(), unc.reads()]).toEqual([1, 2]);

    const ret = boundary();
    await ensureOpenCodeMessageBoundary(ret.client, sid);
    expect([ret.perms(), restricted.length]).toEqual([[...restricted, denyQ], 3]);
    await ensureOpenCodeMessageBoundary(ret.client, sid);
    expect(ret.writes()).toBe(1);

    const rules = [denyQ, { action: "*", resource: "*", effect: "allow" as const }];
    const wild = boundary(rules);
    await ensureOpenCodeMessageBoundary(wild.client, sid);
    expect(wild.perms()).toEqual([...rules, denyQ]);

    const fl: Flags = { lost: true };
    const lost = boundary(restricted, fl);
    await expect(ensureOpenCodeMessageBoundary(lost.client, sid)).rejects.toThrow("Transport");
    fl.lost = false;
    await ensureOpenCodeMessageBoundary(lost.client, sid);
    expect(lost.writes()).toBe(1);

    for (const f of ["foreign", "malformed", "malformedRules", "unconfirmed"] as const)
      await expect(
        ensureOpenCodeMessageBoundary(boundary(restricted, { [f]: true }).client, sid),
      ).rejects.toThrow("interaction boundary");
  });
});

test("OpenCode 2 admission, history pagination, and durable input guidance", async () => {
  expect(decodeOpenCodeAdmission(receipt, input)).toEqual({
    id: pid,
    sessionID: sid,
    state: "queued",
  });
  for (const bad of [
    null,
    { ...receipt, id: "msg_other" },
    { ...receipt, sessionID: "ses_other" },
    { ...receipt, delivery: "steer" },
    { ...receipt, payload: { text: "secret" } },
    { ...receipt, payload: { text: input.text, files: [{}] } },
    { ...receipt, time: { created: -1 } },
  ])
    expect(() => decodeOpenCodeAdmission(bad, input)).toThrow("admission");
  expect(() => decodeOpenCodeAdmission(receipt, { ...input, bootstrap: true })).toThrow(
    "recorded input",
  );
  expect(
    decodeOpenCodeAdmission(
      { ...receipt, payload: { text: input.text, metadata: { kabiroBootstrap: true } } },
      { ...input, bootstrap: true },
    ).state,
  ).toBe("queued");

  const fwd = oc(async (req, path) => {
    if (path.startsWith("/api/shell")) return ok([]);
    if (path.startsWith("/api/session?")) return Response.json({ data: [], cursor: {} });
    if (path.endsWith("/active")) return ok({});
    if (path.endsWith("/prompt")) {
      expect(await req.json()).toMatchObject({ text: input.text, id: pid });
      return ok(receipt);
    }
    if (path === `/api/session/${sid}`)
      return ok({ id: sid, location: { directory: "/code/project" } });
    return Response.json({ interrupted: true });
  });
  expect(await fwd.session.prompt({ sessionID: sid, id: pid, text: input.text })).toEqual(receipt);
  expect(await interruptOpenCodeSession(fwd, sid)).toBe("interrupted");

  let prompts = 0;
  const cursors: (string | null)[] = [];
  const paged = oc(async (req) => {
    const url = new URL(req.url);
    if (url.pathname.endsWith("/prompt")) {
      prompts++;
      return ok(receipt);
    }
    if (url.pathname.endsWith("/inbox")) return ok([]);
    cursors.push(url.searchParams.get("cursor"));
    return Response.json(
      url.searchParams.has("cursor")
        ? { data: [{ id: pid, type: "user", text: input.text, time: { created: 1 } }], cursor: {} }
        : {
            data: Array.from({ length: 100 }, (_, i) => ({
              id: `msg_step_${i}`,
              type: "assistant",
              time: { created: 101 - i, completed: 102 - i },
              finish: "tool-calls",
              content: [],
            })),
            cursor: { next: "earlier" },
          },
    );
  });
  expect(await promptRecordedOpenCodeInput(paged, input, false)).toEqual({
    id: pid,
    sessionID: sid,
    state: "promoted",
  });
  expect([prompts, cursors]).toEqual([1, [null, "earlier"]]);

  const reads: string[] = [];
  const msg = (id: string) => ({ id, type: "synthetic", time: { created: 1 } });
  const overlap = oc(async (_req, path) => {
    reads.push(path);
    const url = new URL(`http://opencode.runtime${path}`);
    expect(url.searchParams.get("order")).toBe(url.searchParams.has("cursor") ? null : "desc");
    return Response.json(
      url.searchParams.has("cursor")
        ? { data: [msg("msg_shared"), msg(pid), msg("msg_older")], cursor: { next: "stop" } }
        : { data: [msg("msg_newest"), msg("msg_shared")], cursor: { next: "earlier" } },
    );
  });
  expect([
    (await readOpenCodeInputMessages(overlap, sid, pid)).data.map((m) => m.id),
    reads.length,
  ]).toEqual([["msg_newest", "msg_shared", pid], 2]);
  let loopReads = 0;
  await expect(
    readOpenCodeInputMessages(
      oc(async () => {
        loopReads++;
        return Response.json({ data: [], cursor: { next: "rep" } });
      }),
      sid,
      pid,
    ),
  ).rejects.toThrow("repeated a message cursor");
  expect(loopReads).toBe(2);
  const ctrl = new AbortController();
  await expect(
    readOpenCodeInputMessages(
      oc(async () => {
        ctrl.abort();
        return Response.json({ data: [], cursor: { next: "u" } });
      }),
      sid,
      pid,
      ctrl.signal,
    ),
  ).rejects.toThrow();

  const entries = new Map<string, unknown>([
    ["other", "Preserve"],
    ["kabiro-skill-prev", "Old"],
  ]);
  const writes: string[] = [];
  const gClient = oc(async (req, path) => {
    const p = new URL(`http://opencode.runtime${path}`).pathname;
    const key = decodeURIComponent(p.slice(p.lastIndexOf("/") + 1));
    if (req.method === "GET") return ok([...entries].map(([k, v]) => ({ key: k, value: v })));
    writes.push(`${req.method} ${key}`);
    if (req.method === "PUT") entries.set(key, (await req.json()).value);
    else if (req.method === "DELETE") entries.delete(key);
    else throw new Error("No inference");
    return noContent();
  });
  const guidance = {
    sessionID: sid,
    skills: [{ id: "kabiro-owned" }],
    skillManifest: {
      files: [{ path: "kabiro-owned/SKILL.md", body: Buffer.from("Exact").toString("base64") }],
    },
  };
  await syncOpenCodeInputGuidance(gClient, guidance);
  expect([entries.get("kabiro-skill-kabiro-owned"), entries.has("kabiro-skill-prev")]).toEqual([
    "Exact",
    false,
  ]);
  const first = [...writes];
  await syncOpenCodeInputGuidance(gClient, guidance);
  expect(writes).toEqual(first);
  await syncOpenCodeInputGuidance(gClient, { ...guidance, skills: [] });
  expect([...entries]).toEqual([["other", "Preserve"]]);

  let miss = 0;
  await expect(
    syncOpenCodeInputGuidance(
      oc(async () => {
        miss++;
        return noContent();
      }),
      { sessionID: sid, skills: [{ id: "kabiro-missing" }], skillManifest: { files: [] } },
    ),
  ).rejects.toThrow("no exact Skill package");
  expect(miss).toBe(0);

  const lostMap = new Map<string, unknown>();
  let lostW = 0;
  const lostG = oc(async (req, path) => {
    if (req.method === "GET") return ok([...lostMap].map(([k, v]) => ({ key: k, value: v })));
    lostMap.set(
      decodeURIComponent(path.slice(path.lastIndexOf("/") + 1)),
      (await req.json()).value,
    );
    lostW++;
    throw new Error("Lost");
  });
  await expect(syncOpenCodeInputGuidance(lostG, guidance)).rejects.toThrow("Transport");
  await syncOpenCodeInputGuidance(lostG, guidance);
  expect(lostW).toBe(1);
});

test("ordered native Stop: ancestry, settle/empty/interrupt/cancel, and 404/transport loss", async () => {
  type CtrlOpts = {
    inbox?: unknown;
    active?: unknown;
    messages?: unknown;
    revert?: boolean;
    sessionID?: string;
    shells?: unknown;
  };
  const controlled = (o: CtrlOpts = {}) => {
    const paths: string[] = [];
    const client = oc(async (req, path) => {
      paths.push(`${req.method} ${path}`);
      if (path.startsWith("/api/shell")) return ok(o.shells ?? []);
      if (path.startsWith("/api/session?")) return Response.json({ data: [], cursor: {} });
      if (path.endsWith("/interrupt")) return Response.json({ interrupted: false });
      if (path.endsWith("/inbox")) return ok(o.inbox ?? []);
      if (path.endsWith("/active")) return ok(o.active ?? {});
      if (path.includes("/message")) return ok(o.messages ?? []);
      return ok({
        id: o.sessionID ?? sid,
        location: { directory: "/code/project" },
        ...(o.revert ? { revert: {} } : {}),
      });
    });
    return { paths, client };
  };
  for (const dir of ["/workspaces/project", "/code/my-python-app", "/code/monorepo/backend"]) {
    const c = oc(async (_req, path) => {
      const url = new URL(path, "http://opencode.runtime");
      if (url.pathname === `/api/session/${sid}`)
        return ok({ id: sid, location: { directory: dir } });
      if (url.pathname !== "/api/session") throw new Error("Only root and children");
      return Response.json({
        data:
          url.searchParams.get("parentID") === sid
            ? [{ id: "ses_child", parentID: sid, location: { directory: dir } }]
            : [],
        cursor: {},
      });
    });
    expect(await listOpenCodeSessionTree(c, sid)).toEqual([sid, "ses_child"]);
  }
  const badTree = oc(async (_req, path) =>
    Response.json({
      data: path.includes(`/api/session/${sid}`)
        ? { id: sid, location: { directory: "/code/project" } }
        : [{ id: "ses_child", parentID: sid, location: { directory: "/code/other" } }],
      cursor: {},
    }),
  );
  await expect(listOpenCodeSessionTree(badTree, sid)).rejects.toThrow("ancestry");
  expect([
    await interruptOpenCodeSession(controlled().client, sid),
    await interruptOpenCodeSession(
      controlled({ active: { [sid]: { type: "running" } } }).client,
      sid,
    ),
  ]).toEqual(["interrupted", "unconfirmed"]);

  const clean = controlled();
  expect([
    await confirmSettledOpenCodeInput(clean.client, sid, pid),
    clean.paths.every((p) => p.startsWith("GET ")),
  ]).toEqual([true, true]);
  for (const opts of [
    { shells: [{ id: "sh", status: "running", metadata: { sessionID: sid } }] },
    { inbox: [receipt] },
    { inbox: {} },
    { active: { [sid]: { type: "running" } } },
    { active: [] },
    { active: { [sid]: {} } },
    { revert: true },
    { sessionID: "ses_other" },
  ])
    expect(await confirmSettledOpenCodeInput(controlled(opts).client, sid, pid)).toBe(false);

  let pending = true;
  const cPaths: string[] = [];
  const cancelC = oc(async (req, path) => {
    cPaths.push(`${req.method} ${path}`);
    if (path.startsWith("/api/shell")) return ok([]);
    if (path.startsWith("/api/session?")) return Response.json({ data: [], cursor: {} });
    if (req.method === "DELETE") {
      pending = false;
      return noContent();
    }
    if (path.endsWith("/inbox")) return ok(pending ? [receipt] : []);
    if (path.endsWith("/active")) return ok({});
    return ok({ id: sid, location: { directory: "/code/project" } });
  });
  expect([
    await cancelQueuedOpenCodeInput(cancelC, sid, pid),
    cPaths.includes(`DELETE /api/session/${sid}/inbox/${pid}`),
    cPaths.some((p) => p.includes("revert")),
  ]).toEqual([true, true, false]);

  for (const body of [
    null,
    { _tag: "SessionNotFoundError", sessionID: "ses_other" },
    { _tag: "UnauthorizedError" },
  ]) {
    const nf = oc(async () => Response.json(body, { status: 404 }));
    expect(await confirmSettledOpenCodeInput(nf, sid, pid)).toBe(false);
  }
  const missing = oc(async () =>
    Response.json({ _tag: "SessionNotFoundError", sessionID: sid }, { status: 404 }),
  );
  expect(await confirmSettledOpenCodeInput(missing, sid, pid)).toBe(true);
  const lost = oc(async () => {
    throw new Error("lost");
  });
  expect(await confirmSettledOpenCodeInput(lost, sid, pid)).toBe(false);
  await expect(interruptOpenCodeSession(lost, sid)).rejects.toThrow("Transport");
});

test.each([
  [
    "kabiro_browser",
    connectOpenCodeBrowser,
    "http://kabiro.test/internal/build-browser/owned/turn",
    { startup: 10_000, catalog: 10_000, execution: 245_000 },
  ],
  [
    "kabiro_sources",
    connectOpenCodeSources,
    "http://kabiro.test/internal/mcp/owned/turn",
    { startup: 10_000, catalog: 15_000, execution: 35_000 },
  ],
] as const)(
  "%s MCP registration, readiness barrier, bounds, and errors",
  async (name, connect, url, timeout) => {
    const mcpPath = `/api/experimental/mcp/${name}`;
    const mcpStatus = (status: string) =>
      ok([
        { name: "unrelated", status: { status: "connected" } },
        ...(status === "missing" ? [] : [{ name, status: { status } }]),
      ]);
    const calls: [string, string][] = [];
    const basic = oc(async (req, path) => {
      calls.push([req.method, path]);
      expect(new URL(req.url).searchParams.has("location[directory]")).toBe(false);
      if (req.method === "PUT") {
        expect(path.split("?")[0]).toBe(mcpPath);
        expect(await req.json()).toEqual({
          config: {
            type: "remote",
            url,
            codemode: false,
            oauth: false,
            protocol: "legacy",
            timeout,
            headers: { Authorization: "Bearer cap" },
          },
        });
        return noContent();
      }
      expect(path.split("?")[0]).toBe("/api/mcp");
      return mcpStatus("connected");
    });
    await connect(basic, "http://kabiro.test/internal/build-browser/owned/turn", "cap");
    expect([calls.map(([m]) => m), calls.some(([, p]) => p.includes("/prompt"))]).toEqual([
      ["PUT", "GET"],
      false,
    ]);

    const g1 = Promise.withResolvers<void>();
    const g2 = Promise.withResolvers<void>();
    const g3 = Promise.withResolvers<void>();
    const seq: string[] = [];
    const sleep = spyOn(Bun, "sleep").mockResolvedValue(undefined);
    let returned = false;
    const reg = connect(
      oc(async (req, path) => {
        seq.push(path.split("?")[0] ?? "");
        if (req.method === "PUT") {
          await g1.promise;
          return noContent();
        }
        g2.resolve();
        await g3.promise;
        return mcpStatus("connected");
      }),
      "http://kabiro.test/fixed",
      "cap",
    ).then(() => {
      returned = true;
    });
    try {
      expect([seq, returned]).toEqual([[mcpPath], false]);
      g1.resolve();
      await g2.promise;
      expect([seq, returned]).toEqual([[mcpPath, "/api/mcp"], false]);
      g3.resolve();
      await reg;
      expect(returned).toBe(true);
      expect(sleep).not.toHaveBeenCalled();
    } finally {
      g1.resolve();
      g3.resolve();
      await reg.catch(() => undefined);
      sleep.mockRestore();
    }

    for (const status of ["pending", "disabled", "failed", "needs_auth", "missing"]) {
      const p: string[] = [];
      const c = oc(async (req, path) => {
        p.push(path.split("?")[0] ?? "");
        return req.method === "PUT" ? noContent() : mcpStatus(status);
      });
      let dispatched = false;
      await expect(
        (async () => {
          await connect(c, "http://kabiro.test/fixed", "cap");
          dispatched = true;
          await c.session.prompt({ sessionID: sid, text: "No", delivery: "queue", resume: true });
        })(),
      ).rejects.toThrow("did not connect before Build dispatch");
      expect([dispatched, p]).toEqual([false, [mcpPath, "/api/mcp"]]);
    }

    const rFail: string[] = [];
    await expect(
      connect(
        oc(async (req, path) => {
          rFail.push(path.split("?")[0] ?? "");
          if (req.method === "PUT") return noContent();
          throw new Error("Read");
        }),
        "http://kabiro.test/fixed",
        "cap",
      ),
    ).rejects.toThrow();
    expect(rFail).toEqual([mcpPath, "/api/mcp"]);
    const pFail: string[] = [];
    await expect(
      connect(
        oc(async (_req, path) => {
          pFail.push(path.split("?")[0] ?? "");
          throw new Error("Put");
        }),
        "http://kabiro.test/fixed",
        "cap",
      ),
    ).rejects.toThrow();
    expect(pFail).toEqual([mcpPath]);

    const tSpy = spyOn(AbortSignal, "timeout");
    try {
      await connect(
        oc(async (req) => {
          expect(req.signal.aborted).toBe(false);
          return req.method === "PUT" ? noContent() : mcpStatus("connected");
        }),
        "http://kabiro.test/fixed",
        "cap",
      );
      expect(tSpy.mock.calls).toEqual([[30_000], [5_000]]);
    } finally {
      tSpy.mockRestore();
    }
  },
);

describe("opencode events & activity wake", () => {
  const until = async (fn: () => boolean) => {
    for (let i = 0; i < 100; i++) {
      if (fn()) return;
      await Bun.sleep(10);
    }
    throw new Error("Native observation did not arrive");
  };

  function controlled() {
    const g = () => Promise.withResolvers<void>();
    const sources: {
      signal: AbortSignal;
      started: ReturnType<typeof g>;
      eventReady: ReturnType<typeof g>;
      delivered: ReturnType<typeof g>;
      cleanupStarted: ReturnType<typeof g>;
      cleanupRelease: ReturnType<typeof g>;
      cleaned: ReturnType<typeof g>;
    }[] = [];
    const native = oc(
      async () =>
        new Response(
          `data: ${JSON.stringify({ id: "evt_c", type: "server.connected", data: {} })}\n\n`,
          { headers: { "content-type": "text/event-stream" } },
        ),
    );
    const client: ReturnType<typeof createOpenCodeClient> = {
      ...native,
      event: {
        ...native.event,
        subscribe(opts) {
          const { signal, ...sel } = opts ?? {};
          if (!signal) throw new Error("Missing AbortSignal");
          const src = {
            signal,
            started: g(),
            eventReady: g(),
            delivered: g(),
            cleanupStarted: g(),
            cleanupRelease: g(),
            cleaned: g(),
          };
          sources.push(src);
          const queued = native.event.subscribe(sel)[Symbol.asyncIterator]();
          return (async function* () {
            const aborted = g();
            const onAbort = () => aborted.resolve();
            signal.addEventListener("abort", onAbort, { once: true });
            try {
              src.started.resolve();
              const ev = await queued.next();
              if (ev.done) throw new Error("Missing queued event");
              await Promise.race([src.eventReady.promise, aborted.promise]);
              yield ev.value;
              src.delivered.resolve();
              await aborted.promise;
            } finally {
              await queued.return?.();
              src.cleanupStarted.resolve();
              await src.cleanupRelease.promise;
              signal.removeEventListener("abort", onAbort);
              src.cleaned.resolve();
            }
          })();
        },
      },
    };
    return { sources, events: createOpenCodeEvents(() => client) };
  }

  test("shutdown waits for cleanup, suppresses queued events, and stops listener fanout", async () => {
    const c1 = controlled();
    const off1 = c1.events.subscribe("owned", () => {});
    const s1 = c1.sources[0];
    if (!s1) throw new Error("Missing stream");
    await s1.started.promise;
    off1();
    const done: string[] = [];
    const ps = [
      c1.events.shutdown().then(() => done.push("first")),
      c1.events.shutdown().then(() => done.push("second")),
    ];
    try {
      await s1.cleanupStarted.promise;
      await Promise.resolve();
      expect([s1.signal.aborted, done]).toEqual([true, []]);
      s1.cleanupRelease.resolve();
      await Promise.all(ps);
      await s1.cleaned.promise;
      expect(done).toEqual(["first", "second"]);
    } finally {
      s1.cleanupRelease.resolve();
      await c1.events.shutdown();
    }

    const c2 = controlled();
    const n2: string[] = [];
    c2.events.subscribe("owned", (t) => n2.push(t));
    const s2 = c2.sources[0];
    if (!s2) throw new Error("Missing stream");
    await s2.started.promise;
    s2.eventReady.resolve();
    const shut2 = c2.events.shutdown();
    try {
      c2.events.subscribe("owned", (t) => n2.push(t));
      c2.events.subscribe("new", (t) => n2.push(t));
      await s2.cleanupStarted.promise;
      expect([n2, c2.sources.length]).toEqual([[], 1]);
      s2.cleanupRelease.resolve();
      await shut2;
      c2.events.subscribe("new", (t) => n2.push(t));
      expect([c2.sources.length, n2]).toEqual([1, []]);
    } finally {
      s2.cleanupRelease.resolve();
      await shut2;
    }

    const c3 = controlled();
    const n3: string[] = [];
    let shut3: Promise<void> | undefined;
    c3.events.subscribe("owned", () => {
      n3.push("first");
      shut3 = c3.events.shutdown();
    });
    c3.events.subscribe("owned", () => n3.push("second"));
    const s3 = c3.sources[0];
    if (!s3) throw new Error("Missing stream");
    try {
      await s3.started.promise;
      s3.eventReady.resolve();
      await s3.cleanupStarted.promise;
      expect([n3, Boolean(shut3)]).toEqual([["first"], true]);
      s3.cleanupRelease.resolve();
      await shut3;
    } finally {
      s3.cleanupRelease.resolve();
      await c3.events.shutdown();
    }
  });

  test("resubscription while draining, single connection reconnect, cancel, and activity wake", async () => {
    const { events, sources } = controlled();
    const [oldN, repN, shN]: [string[], string[], string[]] = [[], [], []];
    const offOld = events.subscribe("owned", (t) => oldN.push(t));
    const old = sources[0];
    if (!old) throw new Error("Missing stream");
    await old.started.promise;
    offOld();
    const offRep = events.subscribe("owned", (t) => repN.push(t));
    const rep = sources[1];
    if (!rep) throw new Error("Missing replacement");
    try {
      await Promise.all([old.cleanupStarted.promise, rep.started.promise]);
      old.cleanupRelease.resolve();
      await old.cleaned.promise;
      await Promise.resolve();
      await Promise.resolve();
      offOld();
      const offSh = events.subscribe("owned", (t) => shN.push(t));
      expect([sources.length, rep.signal.aborted]).toEqual([2, false]);
      rep.eventReady.resolve();
      await rep.delivered.promise;
      expect([oldN, repN, shN]).toEqual([[], ["server.connected"], ["server.connected"]]);
      offRep();
      expect(rep.signal.aborted).toBe(false);
      offSh();
      expect(rep.signal.aborted).toBe(true);
    } finally {
      offOld();
      offRep();
      for (const s of sources) s.cleanupRelease.resolve();
      await events.shutdown();
    }

    const [paths, canceled, f1, f2]: [string[], string[], string[], string[]] = [[], [], [], []];
    const streams: ReadableStreamDefaultController<Uint8Array>[] = [];
    const live = createOpenCodeEvents((id) =>
      oc(async (req, path) => {
        paths.push(`${id} ${req.method} ${path}`);
        return new Response(
          new ReadableStream<Uint8Array>({
            start(c) {
              streams.push(c);
              const ev = { id: `evt_${streams.length}`, type: "server.connected", data: {} };
              c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(ev)}\n\n`));
              req.signal.addEventListener("abort", () => {
                canceled.push(id);
                try {
                  c.close();
                } catch {}
              });
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      }),
    );
    const u1 = live.subscribe("owned", (t) => f1.push(t));
    const u2 = live.subscribe("owned", (t) => f2.push(t));
    try {
      await until(() => f1.includes("server.connected") && f2.includes("server.connected"));
      expect(paths).toEqual(["owned GET /api/event"]);
      streams[0]?.close();
      await until(
        () => paths.length === 2 && f2.filter((v) => v === "server.connected").length === 2,
      );
      expect([
        f1.includes("kabiro.disconnected"),
        paths.every((p) => p === "owned GET /api/event"),
      ]).toEqual([true, true]);
      const done = canceled.length;
      u1();
      expect(canceled).toHaveLength(done);
      u2();
      await until(() => canceled.length === done + 1);
      const n = paths.length;
      await Bun.sleep(300);
      expect(paths).toHaveLength(n);
    } finally {
      u1();
      u2();
      await live.shutdown();
    }

    const ctrl = new AbortController();
    const wake = createActivityWake(ctrl.signal);
    const rev = wake.revision();
    for (let i = 0; i < 1000; i++) wake.notify();
    await Promise.race([
      wake.wait(rev, 60_000),
      Bun.sleep(100).then(() => {
        throw new Error("Lost");
      }),
    ]);
    const wait = wake.wait(wake.revision(), 60_000);
    ctrl.abort();
    await wait;
    wake.dispose();
  });
});

describe("coding runtime shutdown & sandbox wait", () => {
  const db = {} as ReturnType<typeof createDatabase>;
  const a1 = "01994a7d-0000-7000-8000-000000000001";
  const a2 = "01994a7d-0000-7000-8000-000000000002";
  const mkHub = (connected = true) => {
    const effects: string[] = [];
    const hub = {
      connected: (id: string) => {
        effects.push(`connected:${id}`);
        return connected;
      },
      request: async (id: string, role: string, req: Request, path: string) => {
        effects.push(`request:${id}:${role}:${path}`);
        expect(req.method).toBe("GET");
        return ok([]);
      },
    } as unknown as RuntimeHub;
    return { effects, hub };
  };

  test("Coding shutdown is lazy, drains per attempt via agent channel, and blocks teardown", async () => {
    const f0 = mkHub();
    const never = async () => {
      throw Error("Unexpected call");
    };
    createCodingRuntimeShutdown(db, f0.hub, { drainAttempt: never, markUnavailable: never });
    expect(f0.effects).toEqual([]);

    const f1 = mkHub();
    const s1 = createCodingRuntimeShutdown(db, f1.hub, {
      drainAttempt: async (id, client) => {
        f1.effects.push(`drain:${id}`);
        expect(await client.session.inbox.list({ sessionID: "ses_owned_shutdown" })).toEqual([]);
      },
      markUnavailable: never,
    });
    await s1(a1);
    await s1(a2);
    expect(f1.effects).toEqual(
      [a1, a2].flatMap((id) => [
        `connected:${id}`,
        `drain:${id}`,
        `request:${id}:agent:/api/session/ses_owned_shutdown/inbox`,
      ]),
    );

    const [draining, release] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    let finished = false;
    const s2 = createCodingRuntimeShutdown(db, mkHub().hub, {
      drainAttempt: async (id) => {
        expect(id).toBe(a1);
        draining.resolve();
        await release.promise;
      },
      markUnavailable: never,
    });
    const pending = s2(a1).then(() => {
      finished = true;
    });
    try {
      await draining.promise;
      expect(finished).toBe(false);
    } finally {
      release.resolve();
      await pending;
    }
    expect(finished).toBe(true);
  });

  test.each([false, true])(
    "Coding shutdown handles failed drain and unrecorded unknown coverage (connected=%s)",
    async (connected) => {
      const f = mkHub(connected);
      const [unavail, release] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
      let finished = false;
      const shut = createCodingRuntimeShutdown(db, f.hub, {
        drainAttempt: async (id) => {
          f.effects.push(`drain:${id}`);
          throw Error("Unreadable");
        },
        markUnavailable: async (id) => {
          f.effects.push(`unknown:${id}`);
          unavail.resolve();
          await release.promise;
        },
      });
      const pending = shut(a1).then(() => {
        finished = true;
      });
      try {
        await unavail.promise;
        expect(finished).toBe(false);
        expect(f.effects).toEqual([
          `connected:${a1}`,
          ...(connected ? [`drain:${a1}`] : []),
          `unknown:${a1}`,
        ]);
      } finally {
        release.resolve();
        await pending;
      }
      expect(finished).toBe(true);

      const fail = Error("Unretained");
      const rejectShut = createCodingRuntimeShutdown(db, mkHub(connected).hub, {
        drainAttempt: async () => {
          throw Error("Unavailable");
        },
        markUnavailable: async (id) => {
          expect(id).toBe(a1);
          throw fail;
        },
      });
      await expect(rejectShut(a1)).rejects.toBe(fail);
    },
  );

  test("waitForBuildSandbox follows lifecycle past poll counts and stops on terminal/changed/cancelled states", async () => {
    let obs = 0;
    const ready = await waitForBuildSandbox(
      "owned-attempt",
      async () => ({
        active: true,
        runtimeAttemptID: "owned-attempt",
        runtimeState: ++obs > 370 ? "ready" : "starting",
      }),
      () => false,
      async () => {},
    );
    expect([ready.runtimeAttemptID, obs]).toEqual(["owned-attempt", 371]);

    for (const [id, active, runtimeState, msg, forbidWait] of [
      ["owned-attempt", true, "failed", "failed before OpenCode", true],
      ["owned-attempt", true, "stopped", "failed before OpenCode", true],
      ["different-attempt", true, "ready", "generation changed", false],
      ["owned-attempt", false, "starting", "startup was stopped", false],
    ] as const)
      await expect(
        waitForBuildSandbox(
          "owned-attempt",
          async () => ({ active, runtimeAttemptID: id, runtimeState }),
          () => false,
          forbidWait
            ? async () => {
                throw new Error("No repoll");
              }
            : undefined,
        ),
      ).rejects.toThrow(msg);

    let closed = false;
    await expect(
      waitForBuildSandbox(
        "owned-attempt",
        async () => ({ active: true, runtimeAttemptID: "owned-attempt", runtimeState: "starting" }),
        () => closed,
        async () => {
          closed = true;
        },
      ),
    ).rejects.toThrow("startup was stopped");
  });
});
