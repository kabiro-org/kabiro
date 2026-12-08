import { describe, expect, spyOn, test } from "bun:test";
import { buildGoalInstructions } from "./build-completion";
import {
  cancelQueuedOpenCodeInput,
  confirmEmptyOpenCodeSession,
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
import { connectOpenCodeBrowser, connectOpenCodeSources } from "./opencode-browser";
import { checkTerminalOpenCodeInbox } from "./opencode-terminal";
import { assertOpenCodeSessionMatches } from "./turn-lifecycle";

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

describe("checkpointed terminal shell notifications", () => {
  const shell = { id: "sh_owned_terminal", sessionID: sid };
  const meta = { source: "shell", jobID: shell.id, shellID: shell.id, state: "error" };
  const notif = (m: Record<string, unknown> = meta) => ({
    id: "msg_owned_shell_notification",
    sessionID: sid,
    type: "synthetic",
    time: { created: 4 },
    delivery: "steer",
    payload: { text: "Owned shell failed", metadata: m },
  });
  const peer = (initial: unknown[], arriveDuringCancel = false) => {
    let inbox = [...initial];
    const cancelled: string[] = [];
    const client = oc(async (req) => {
      const p = new URL(req.url).pathname;
      if (req.method === "GET" && p.endsWith("/inbox")) return ok(inbox);
      if (req.method === "DELETE" && p.includes("/inbox/")) {
        const id = decodeURIComponent(p.split("/").at(-1) ?? "");
        cancelled.push(id);
        inbox = inbox.filter((item) => (item as { id: string }).id !== id);
        if (arriveDuringCancel) inbox.push(receipt);
        return noContent();
      }
      throw new Error("Escaped owned Inbox");
    });
    return { client, cancelled };
  };
  test("cancels only recorded background-job IDs and preserves user input arriving during cancel", async () => {
    const owned = peer([notif()]);
    await checkTerminalOpenCodeInbox(owned.client, sid, [shell]);
    expect(owned.cancelled).toEqual([]);
    await checkTerminalOpenCodeInbox(owned.client, sid, [shell], true);
    expect(owned.cancelled).toEqual([notif().id]);

    const race = peer([notif()], true);
    await checkTerminalOpenCodeInbox(race.client, sid, [shell], true);
    await expect(checkTerminalOpenCodeInbox(race.client, sid, [shell], true)).rejects.toThrow(
      "newer or unidentified",
    );
    expect([
      race.cancelled,
      (await race.client.session.inbox.list({ sessionID: sid }))[0]?.id,
    ]).toEqual([[notif().id], pid]);

    for (const foreign of [
      receipt,
      notif({ ...meta, shellID: "sh_other", jobID: "sh_other" }),
      notif({ source: "shell", shellID: shell.id, state: "error" }),
      notif({ ...meta, source: "other" }),
    ]) {
      const f = peer([notif(), foreign]);
      await expect(checkTerminalOpenCodeInbox(f.client, sid, [shell], true)).rejects.toThrow(
        "newer or unidentified",
      );
      expect(f.cancelled).toEqual([]);
    }
  });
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
  expect([
    await confirmEmptyOpenCodeSession(controlled().client, sid),
    await confirmEmptyOpenCodeSession(controlled({ messages: [{ id: pid }] }).client, sid),
  ]).toEqual([true, false]);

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
    expect([
      await confirmEmptyOpenCodeSession(nf, sid),
      await confirmSettledOpenCodeInput(nf, sid, pid),
    ]).toEqual([false, false]);
  }
  const lost = oc(async () => {
    throw new Error("lost");
  });
  expect(await confirmEmptyOpenCodeSession(lost, sid)).toBe(false);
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
