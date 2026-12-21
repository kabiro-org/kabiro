import { describe, expect, test } from "bun:test";
import { subscribeInvalidationSse, uid } from "../../../../../test/fixtures/integration-helpers";
import {
  createReadInvalidationHub,
  type ReadInvalidationEvent,
  SYSTEM_SCOPE_PROJECT_ID,
  type UserAuthority,
} from "../../platform/server/invalidation-hub";
import { matchesSource, nextReconnectDelayMs, type ReadScope } from "./reads";

const auth = (
  projects: ReadonlyArray<readonly [string, "developer" | "product-contributor"]> = [],
  active = true,
  systemManager = false,
): UserAuthority => ({ active, systemManager, projects: new Map(projects) });

describe("SSE invalidation hub & routing", () => {
  test("caches authority, routes project & user events, and closes on auth/disable/reconnect", async () => {
    const [pA, pB, alice, bob, admin] = [uid(), uid(), uid(), uid(), uid()];
    let [loads, onNotify, onListen] = [
      0,
      undefined as ((p: string) => void) | undefined,
      undefined as (() => void) | undefined,
    ];
    const authorities = new Map<string, UserAuthority>([
      [alice, auth([[pA, "developer"]])],
      [bob, auth([[pB, "developer"]])],
      [admin, auth([], true, true)],
    ]);
    const hub = createReadInvalidationHub(
      {
        client: {
          async listen(_ch, notify, listen) {
            [onNotify, onListen] = [notify, listen];
            listen?.();
            return { async unlisten() {} };
          },
        },
      },
      {
        loadAuthority: async (id) => {
          loads++;
          return authorities.get(id) ?? auth();
        },
      },
    );
    const stops: Array<() => void> = [];
    const open = async (userID: string) => {
      const events: ReadInvalidationEvent[] = [];
      let closed = false;
      stops.push(
        await subscribeInvalidationSse(
          hub,
          userID,
          (e) => events.push(e),
          () => (closed = true),
        ),
      );
      return { events, isClosed: () => closed };
    };
    await hub.start();
    try {
      const [sA, sB, sM] = await Promise.all([open(alice), open(bob), open(admin)]);
      const ev = { projectId: pA, scope: "planning", resourceId: pA, audience: "shared" };
      onNotify?.(JSON.stringify(ev));
      onNotify?.(
        JSON.stringify({
          projectId: SYSTEM_SCOPE_PROJECT_ID,
          scope: "inbox",
          resourceId: bob,
          audience: bob,
        }),
      );
      await Bun.sleep(20);
      expect([sA.events.length, sM.events.length, sB.events.length, loads]).toEqual([1, 1, 1, 3]);
      authorities.set(alice, auth());
      authorities.set(bob, auth([], false));
      onNotify?.(JSON.stringify({ kind: "auth", userId: alice }));
      onNotify?.(JSON.stringify({ kind: "auth", userId: bob }));
      onNotify?.(JSON.stringify(ev));
      await Bun.sleep(20);
      expect([sA.isClosed(), sB.isClosed(), sA.events.length, sM.events.length]).toEqual([
        true,
        true,
        1,
        2,
      ]);
      onListen?.();
      await Bun.sleep(20);
      expect(sM.isClosed()).toBe(true);
    } finally {
      for (const fn of stops) fn();
      await hub.close();
    }
  });

  test("replays missed authorized events via Last-Event-ID and requests resync only on gaps", async () => {
    const [pA, pB, alice] = [uid(), uid(), uid()];
    let onNotify: ((p: string) => void) | undefined;
    const hub = createReadInvalidationHub(
      {
        client: {
          async listen(_ch, notify, listen) {
            onNotify = notify;
            listen?.();
            return { async unlisten() {} };
          },
        },
      },
      { loadAuthority: async () => auth([[pA, "developer"]]) },
    );
    await hub.start();
    const readInitial = async (lastEventId?: string) => {
      const ac = new AbortController();
      const res = await hub.handleRoute(
        new Request("http://kabiro.invalid/api/events/invalidation", {
          ...(lastEventId ? { headers: { "last-event-id": lastEventId } } : {}),
          signal: ac.signal,
        }),
        alice,
      );
      expect(res?.status).toBe(200);
      const reader = res?.body?.getReader();
      let text = "";
      while (reader) {
        const chunk = await Promise.race([
          reader.read(),
          Bun.sleep(30).then(() => ({ done: true, value: undefined })),
        ]);
        if (chunk.value) text += new TextDecoder().decode(chunk.value);
        if (chunk.done || text.includes("event: resync") || text.includes("event: ready")) {
          if (text.includes("event: ready") && !text.includes("event: resync")) {
            const extra = await Promise.race([
              reader.read(),
              Bun.sleep(15).then(() => ({ done: true, value: undefined })),
            ]);
            if (extra.value) text += new TextDecoder().decode(extra.value);
          }
          break;
        }
      }
      ac.abort();
      await reader?.cancel().catch(() => {});
      return text;
    };
    try {
      const first = await readInitial();
      const firstId = /id: (\d+)/.exec(first)?.[1];
      expect(firstId).toBe("1");

      // Reconnect with zero missed events -> replayed=true, no resync.
      const clean = await readInitial(firstId);
      expect(clean).toContain('"replayed":true');
      expect(clean).not.toContain("event: resync");

      // Missed events: one for pA (authorized), one for pB (unauthorized) -> replays only pA.
      onNotify?.(
        JSON.stringify({ projectId: pA, scope: "planning", resourceId: pA, audience: "shared" }),
      );
      onNotify?.(
        JSON.stringify({ projectId: pB, scope: "planning", resourceId: pB, audience: "shared" }),
      );
      const replayed = await readInitial(firstId);
      expect(replayed).toContain(pA);
      expect(replayed).not.toContain(pB);
      expect(replayed).toContain('"replayed":true');
      expect(replayed).not.toContain("event: resync");

      // Stale/future Last-Event-ID -> emits resync gap.
      const gap = await readInitial("9999");
      expect(gap).toContain("event: resync");
    } finally {
      await hub.close();
    }
  });

  test.each([
    [100, 0, 375, 1_000],
    [2_000, 0.5, 2_000, 4_000],
    [30_000, 1, 15_000, 15_000],
  ] as const)("nextReconnectDelayMs(%i, %f)", (cur, rand, delayMs, nextBaseMs) => {
    expect(nextReconnectDelayMs(cur, () => rand)).toEqual({ delayMs, nextBaseMs });
  });

  test.each<
    [ReadScope | "inbox" | null, { projectId: string; scope: string; resourceId: string }, boolean]
  >([
    [null, { projectId: "p1", scope: "planning", resourceId: "p1" }, false],
    ["inbox", { projectId: "sys", scope: "inbox", resourceId: "u1" }, true],
    [
      {
        projectId: SYSTEM_SCOPE_PROJECT_ID,
        scope: "projects",
        resourceId: SYSTEM_SCOPE_PROJECT_ID,
      },
      { projectId: "p2", scope: "projects", resourceId: "p2" },
      true,
    ],
    [
      { projectId: "p1", scope: "ticket", resourceId: "t1" },
      { projectId: "p1", scope: "ticket", resourceId: "t1" },
      true,
    ],
    [
      { projectId: "p1", scope: "ticket", resourceId: "t1" },
      { projectId: "p1", scope: "ticket", resourceId: "t2" },
      false,
    ],
  ])("matchesSource(%o)", (cur, payload, expected) => {
    expect(matchesSource(cur, payload)).toBe(expected);
  });
});

describe("planning optimistic helpers & Solid 2.0 createAsyncRead lifecycle", () => {
  test("optimistic rollback, createAsyncRead initialData/scope abort/401, and keyed projection", async () => {
    const readsPath = new URL("./reads.ts", import.meta.url).pathname;
    const pqPath = new URL("./planning-queries.ts", import.meta.url).pathname;
    const errPath = new URL("../../shared/command-error.ts", import.meta.url).pathname;
    const child = Bun.spawn(
      [
        process.execPath,
        "--conditions=development",
        "--conditions=browser",
        "--no-env-file",
        "-e",
        `import assert from "node:assert/strict";
import { createOptimistic, createRenderEffect, createRoot, createSignal, flush, untrack } from "solid-js";
import { CommandError } from ${JSON.stringify(errPath)};
import { optimisticMoveTicket, optimisticSetProjectBackground } from ${JSON.stringify(pqPath)};
import { createAsyncRead, createKabiroReadsContext, createKeyedListProjection, KabiroReads } from ${JSON.stringify(readsPath)};
globalThis.document = { hidden: false, addEventListener() {}, removeEventListener() {} };
globalThis.window = { addEventListener() {}, removeEventListener() {} };
const mkCell = (init) => { let c; const dispose = createRoot((e) => { const [r, sr] = createSignal(init); const [d, so] = createOptimistic(() => r()); c = { data: d, mutate: (v) => sr(() => v), optimistic: (v) => so(() => v) }; return e; }); return { ...c, dispose }; };
const [U, P, T1, T2] = ["aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa","11111111-1111-4111-8111-111111111111","33333333-3333-4333-8333-333333333333","44444444-4444-4444-8444-444444444444"];
const tk = (id, state) => ({ id, projectId: P, title: "T", description: "", state, version: 1, createdBy: U, createdAt: 1, updatedAt: 1, epicId: null, trashedAt: null, convertedToEpicId: null, responsibleUserId: null, approvedRequirementRevisionId: null, approvedTechnicalDesignRevisionId: null, requirementApprovedBy: null, requirementApprovedAt: null });
const pCell = mkCell({ projects: [{ id: P, slug: "c", name: "C", repositoryUrl: "https://f/o/c.git", defaultBranch: "main", actorTemplatePath: ".kabiro/actor-template.json", createdAt: 1, updatedAt: 1, desktopBackgroundKey: "seaport-at-sunrise" }], memberships: [] });
await assert.rejects(optimisticSetProjectBackground(pCell, { projectId: P, desktopBackgroundKey: "the-harvesters" }, async () => { await Bun.sleep(0); assert.equal(untrack(pCell.data)?.projects[0]?.desktopBackgroundKey, "the-harvesters"); throw new CommandError("conflict", "Save rejected"); }), /Save rejected/);
await Bun.sleep(0); flush(); assert.equal(untrack(pCell.data)?.projects[0]?.desktopBackgroundKey, "seaport-at-sunrise"); pCell.dispose();
const bCell = mkCell({ activeTickets: [tk(T1, "inbox"), tk(T2, "ready")], historyTickets: [], prerequisiteTickets: [], epics: [], dependencies: [] });
await assert.rejects(optimisticMoveTicket(bCell, { projectId: P, ticketId: T1, expectedVersion: 1, state: "ready" }, async () => { await Bun.sleep(0); assert.equal(untrack(bCell.data)?.activeTickets[0]?.state, "ready"); throw new CommandError("conflict", "Conflict"); }), /Conflict/);
await Bun.sleep(0); flush(); assert.equal(untrack(bCell.data)?.activeTickets[0]?.state, "inbox"); bCell.dispose();
const gates = new Map(), sigs = []; let calls = 0, mode = "gate", q, setScope, proj, setRows;
const dispose = createRoot((end) => {
  const provided = KabiroReads({ value: createKabiroReadsContext({ userId: () => "u1" }), get children() {
    const [scope, us] = createSignal("a"), [rows, ur] = createSignal([{ id: "r1", title: "A" }, { id: "r2", title: "B" }]);
    [setScope, setRows, proj] = [us, ur, createKeyedListProjection(rows)];
    q = createAsyncRead({ scope, initialData: (id) => (id === "a" ? { id: "a", cached: true } : undefined), readSource: (id) => ({ projectId: id, scope: "inputs", resourceId: id }), fallbackError: "F", fetch: async (id, signal) => {
      const n = ++calls; sigs.push({ id, signal });
      if (mode === "error") throw new Error("Boom");
      if (mode === "401") throw new CommandError("unauthenticated", "Expired");
      if (mode === "direct") return { id, n };
      const g = Promise.withResolvers(); signal?.addEventListener("abort", () => g.reject(new DOMException("Aborted", "AbortError")), { once: true });
      gates.set(id + ":" + n, g); return g.promise;
    }}); return null;
  }});
  createRenderEffect(() => (typeof provided === "function" ? provided() : provided), () => {}); return end;
});
flush();
try {
  assert.deepEqual([untrack(q.data), calls], [{ id: "a", cached: true }, 0]);
  setScope("b"); flush(); await Bun.sleep(5); flush(); assert.equal(sigs[0].signal.aborted, false);
  setScope("c"); flush(); await Bun.sleep(5); flush(); assert.equal(sigs[0].signal.aborted, true);
  gates.get("c:2").resolve({ id: "c", n: 2 }); await Bun.sleep(10); flush(); assert.deepEqual(untrack(q.data), { id: "c", n: 2 });
  mode = "error"; await q.reload(); flush(); assert.equal(untrack(q.error), "Boom");
  mode = "direct"; await q.reload(); flush(); assert.deepEqual(untrack(q.data), { id: "c", n: 4 });
  q.mutate({ id: "c", n: 99 }); flush(); assert.deepEqual(untrack(q.data), { id: "c", n: 99 });
  mode = "401"; await q.reload(); flush(); assert.equal(untrack(q.data), undefined);
  const [r0, r1] = [untrack(() => proj[0]), untrack(() => proj[1])];
  setRows([{ id: "r1", title: "A" }, { id: "r2", title: "B2" }]); flush();
  assert.equal(untrack(() => proj[0]), r0); assert.equal(untrack(() => proj[1]), r1); assert.equal(untrack(() => proj[1].title), "B2");
} finally { dispose(); }`,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    const [status, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    expect({ status, stderr }).toEqual({ status: 0, stderr: "" });
  });
});
