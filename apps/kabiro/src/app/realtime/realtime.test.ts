import { describe, expect, test } from "bun:test";
import { subscribeInvalidationSse, uid } from "../../../../../test/fixtures/integration-helpers";
import {
  createReadInvalidationHub,
  type ReadInvalidationEvent,
  SYSTEM_SCOPE_PROJECT_ID,
  type UserAuthority,
} from "../../platform/server/invalidation-hub";
import { createLiveQueryCache, prefetchIntoCache } from "./cache";
import {
  createInvalidatedRead,
  matchesSource,
  nextReconnectDelayMs,
  type ReadScope,
} from "./reads";

const makeAuthority = (
  projects: ReadonlyArray<readonly [string, "developer" | "product-contributor"]> = [],
  opts: { active?: boolean; systemManager?: boolean } = {},
): UserAuthority => ({
  active: opts.active ?? true,
  systemManager: opts.systemManager ?? false,
  projects: new Map(projects),
});

async function runBrowserCondition(script: string) {
  const child = Bun.spawn(
    [process.execPath, "--conditions=browser", "--no-env-file", "-e", script],
    { stdout: "pipe", stderr: "pipe" },
  );
  const [status, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  expect({ status, stderr }).toEqual({ status: 0, stderr: "" });
}

function createHubHarness(
  loadAuthority: (userID: string) => Promise<UserAuthority> | UserAuthority,
  coalesceMs = 0,
) {
  let onNotify: ((payload: string) => void) | undefined;
  let onListen: (() => void) | undefined;
  const hub = createReadInvalidationHub(
    {
      client: {
        async listen(_channel: string, notify: (payload: string) => void, listen?: () => void) {
          onNotify = notify;
          onListen = listen;
          listen?.();
          return { async unlisten() {} };
        },
      },
    },
    { coalesceMs, loadAuthority: async (userID) => loadAuthority(userID) },
  );
  const cleanups: Array<() => void> = [];
  const open = async (userID: string) => {
    const events: ReadInvalidationEvent[] = [];
    let closed = false;
    const stop = await subscribeInvalidationSse(
      hub,
      userID,
      (e) => events.push(e),
      () => {
        closed = true;
      },
    );
    cleanups.push(stop);
    return { events, isClosed: () => closed, stop };
  };
  return {
    hub,
    open,
    emit: (payload: unknown) => onNotify?.(JSON.stringify(payload)),
    reconnect: () => onListen?.(),
    async close() {
      for (const fn of cleanups.splice(0)) fn();
      await hub.close();
    },
  };
}

describe("invalidated-read & SSE hub", () => {
  test("createInvalidatedRead coalesces in-flight refreshes, respects visibility, reports failures once, and aborts on stop", async () => {
    let visible = true;
    let calls = 0;
    const errors: unknown[] = [];
    const [first, second] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const runner = createInvalidatedRead({
      visible: () => visible,
      read: async () => {
        const n = ++calls;
        if (n === 1) return first.promise;
        if (n === 2) return second.promise;
        throw new Error("boom");
      },
      onError: (cause) => errors.push(cause),
    });

    const p1 = runner.refresh();
    const p2 = runner.refresh();
    expect(calls).toBe(1);
    first.resolve();
    await Bun.sleep(5);
    expect(calls).toBe(2);
    second.resolve();
    await Promise.all([p1, p2]);

    visible = false;
    await runner.refresh();
    expect(calls).toBe(2);

    visible = true;
    await runner.refresh();
    expect(errors).toHaveLength(1);
    runner.stop();
  });

  test("ReadInvalidationHub caches authority, routes/coalesces project & user events, closes on auth/disable/reconnect, and dispatches settings", async () => {
    const [projectA, projectB, alice, bob, admin] = [uid(), uid(), uid(), uid(), uid()];
    let authorityLoads = 0;
    const authorities = new Map<string, UserAuthority>([
      [alice, makeAuthority([[projectA, "developer"]])],
      [bob, makeAuthority([[projectB, "developer"]])],
      [admin, makeAuthority([], { systemManager: true })],
    ]);
    const harness = createHubHarness((id) => {
      authorityLoads++;
      return authorities.get(id) ?? makeAuthority([]);
    }, 10);
    const settingEvents: string[] = [];
    let reconnects = 0;
    const offMaint = harness.hub.onSettingChange("maintenance", () =>
      settingEvents.push("maintenance"),
    );
    const offReconnect = harness.hub.onListenReconnect(() => reconnects++);

    await harness.hub.start();
    try {
      const [sAlice, sBob, sAdmin] = await Promise.all([
        harness.open(alice),
        harness.open(bob),
        harness.open(admin),
      ]);
      expect(authorityLoads).toBe(3);

      const ev = {
        projectId: projectA,
        scope: "planning",
        resourceId: projectA,
        audience: "shared",
      };
      harness.emit(ev);
      harness.emit(ev);
      await Bun.sleep(30);
      expect([
        sAlice.events.length,
        sAdmin.events.length,
        sBob.events.length,
        authorityLoads,
      ]).toEqual([1, 1, 0, 3]);

      harness.emit({
        projectId: SYSTEM_SCOPE_PROJECT_ID,
        scope: "inbox",
        resourceId: bob,
        audience: bob,
      });
      await Bun.sleep(30);
      expect([sBob.events.length, sAlice.events.length]).toEqual([1, 1]);

      authorities.set(alice, makeAuthority([]));
      harness.emit({ kind: "auth", userId: alice });
      harness.emit(ev);
      await Bun.sleep(30);
      expect([sAlice.isClosed(), sAlice.events.length, sAdmin.events.length]).toEqual([true, 1, 2]);

      authorities.set(bob, makeAuthority([], { active: false }));
      harness.emit({ kind: "auth", userId: bob });
      await Bun.sleep(20);
      expect(sBob.isClosed()).toBe(true);

      harness.emit({ kind: "setting", key: "maintenance" });
      expect(settingEvents).toEqual(["maintenance"]);

      const beforeReconnect = reconnects;
      harness.reconnect();
      await Bun.sleep(20);
      expect([reconnects, sAdmin.isClosed()]).toEqual([beforeReconnect + 1, true]);
    } finally {
      offMaint();
      offReconnect();
      await harness.close();
    }
  });

  test.each([
    ["base floor", 100, 0, 375, 1_000],
    ["mid backoff", 2_000, 0.5, 2_000, 4_000],
    ["capped max", 30_000, 1, 15_000, 15_000],
  ] as const)("nextReconnectDelayMs: %s", (_label, cur, rand, expectedDelay, expectedNext) => {
    expect(nextReconnectDelayMs(cur, () => rand)).toEqual({
      delayMs: expectedDelay,
      nextBaseMs: expectedNext,
    });
  });

  test.each<
    [
      string,
      ReadScope | "inbox" | null,
      { projectId: string; scope: string; resourceId: string },
      boolean,
    ]
  >([
    ["null never matches", null, { projectId: "p1", scope: "planning", resourceId: "p1" }, false],
    ["inbox matches inbox", "inbox", { projectId: "sys", scope: "inbox", resourceId: "u1" }, true],
    [
      "projects scope matches any project",
      {
        projectId: SYSTEM_SCOPE_PROJECT_ID,
        scope: "projects",
        resourceId: SYSTEM_SCOPE_PROJECT_ID,
      },
      { projectId: "p2", scope: "projects", resourceId: "p2" },
      true,
    ],
    [
      "exact resource match",
      { projectId: "p1", scope: "ticket", resourceId: "t1" },
      { projectId: "p1", scope: "ticket", resourceId: "t1" },
      true,
    ],
    [
      "different resource rejected",
      { projectId: "p1", scope: "ticket", resourceId: "t1" },
      { projectId: "p1", scope: "ticket", resourceId: "t2" },
      false,
    ],
  ])("matchesSource: %s", (_name, current, payload, expected) => {
    expect(matchesSource(current, payload)).toBe(expected);
  });
});

const readsPath = new URL("./reads.ts", import.meta.url).pathname;
const planningQueriesPath = new URL("./planning-queries.ts", import.meta.url).pathname;
const commandErrorPath = new URL("../../shared/command-error.ts", import.meta.url).pathname;

describe("planning optimistic helpers & createLiveQuery lifecycle", () => {
  test("optimistic rollback, cycle guard, createLiveQuery scope abort/cache/401, and overlapping deduplication", async () => {
    await runBrowserCondition(`
      import assert from "node:assert/strict";
      import { createRenderEffect, createRoot, createSignal, flush, untrack } from "solid-js";
      import { CommandError } from ${JSON.stringify(commandErrorPath)};
      import {
        mutateBoardDependency,
        optimisticMoveKnowledgePage,
        optimisticMoveTicket,
        optimisticSetProjectBackground,
      } from ${JSON.stringify(planningQueriesPath)};
      import {
        createAsyncRead,
        createKabiroReadsContext,
        createKeyedListProjection,
        createLiveQuery,
        createLiveQueryCache,
        KabiroReads,
      } from ${JSON.stringify(readsPath)};

      globalThis.document = { hidden: false, addEventListener() {}, removeEventListener() {} };
      globalThis.window = { addEventListener() {}, removeEventListener() {} };

      const makeCell = (initial) => {
        const [data, setData] = createSignal(initial);
        return { data, mutate: (next) => { setData(() => next); flush(); } };
      };
      const [USER, PROJ_A, T1, T2, P1, P2] = [
        "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        "11111111-1111-4111-8111-111111111111",
        "33333333-3333-4333-8333-333333333333",
        "44444444-4444-4444-8444-444444444444",
        "55555555-5555-4555-8555-555555555555",
        "66666666-6666-4666-8666-666666666666",
      ];
      const makeTicket = (id, state = "inbox", version = 1) => ({
        id, projectId: PROJ_A, title: "T", description: "", state, version,
        createdBy: USER, createdAt: 1000, updatedAt: 1000, epicId: null, trashedAt: null,
        trashStopPending: false, trashError: null, convertedToEpicId: null,
        responsibleUserId: null, approvedRequirementRevisionId: null,
        approvedTechnicalDesignRevisionId: null, requirementApprovedBy: null,
        requirementApprovedAt: null,
      });

      // 1. Optimistic helpers apply immediately, roll back on error, and block dependency cycles.
      const projectsCell = makeCell({
        projects: [{
          id: PROJ_A, slug: "coastal", name: "Coastal", repositoryUrl: "https://forge.test/o/c.git",
          defaultBranch: "main", actorTemplatePath: ".kabiro/actor-template.json",
          createdAt: 1000, updatedAt: 1000, desktopBackgroundKey: "seaport-at-sunrise",
        }],
        memberships: [],
      });
      await assert.rejects(
        optimisticSetProjectBackground(
          projectsCell,
          { projectId: PROJ_A, desktopBackgroundKey: "the-harvesters" },
          async () => {
            assert.equal(projectsCell.data()?.projects[0]?.desktopBackgroundKey, "the-harvesters");
            throw new CommandError("conflict", "Save rejected");
          },
        ),
        /Save rejected/,
      );
      assert.equal(projectsCell.data()?.projects[0]?.desktopBackgroundKey, "seaport-at-sunrise");

      const boardCell = makeCell({
        activeTickets: [makeTicket(T1, "inbox", 1), makeTicket(T2, "ready", 1)],
        historyTickets: [], prerequisiteTickets: [], epics: [], dependencies: [],
      });
      await assert.rejects(
        optimisticMoveTicket(
          boardCell,
          { projectId: PROJ_A, ticketId: T1, expectedVersion: 1, state: "ready" },
          async () => {
            assert.equal(boardCell.data()?.activeTickets.find((t) => t.id === T1)?.state, "ready");
            throw new CommandError("conflict", "Version conflict");
          },
        ),
        /Version conflict/,
      );
      assert.equal(boardCell.data()?.activeTickets.find((t) => t.id === T1)?.state, "inbox");

      await mutateBoardDependency(
        boardCell,
        "add",
        { projectId: PROJ_A, ticketId: T1, prerequisiteId: T2, expectedVersion: 1 },
        {
          add: async (i) => ({
            dependency: {
              projectId: PROJ_A, ticketId: i.ticketId, prerequisiteId: i.prerequisiteId,
              createdBy: USER, createdAt: 2000,
            },
            version: i.expectedVersion + 1,
          }),
        },
      );
      await assert.rejects(
        mutateBoardDependency(boardCell, "add", {
          projectId: PROJ_A, ticketId: T2, prerequisiteId: T1, expectedVersion: 1,
        }),
        /cycle/,
      );

      const outlineCell = makeCell({
        pages: [
          { id: P1, projectId: PROJ_A, parentId: null, title: "One", icon: null, sortOrder: 0, version: 1 },
          { id: P2, projectId: PROJ_A, parentId: null, title: "Two", icon: null, sortOrder: 1, version: 1 },
        ],
      });
      await assert.rejects(
        optimisticMoveKnowledgePage(
          outlineCell,
          makeCell(null),
          { projectId: PROJ_A, pageId: P2, parentId: null, beforeId: P1, expectedVersion: 1 },
          async () => {
            assert.equal(outlineCell.data()?.pages.find((p) => p.id === P2)?.sortOrder, 0);
            throw new Error("Move failed");
          },
        ),
        /Move failed/,
      );
      assert.equal(outlineCell.data()?.pages.find((p) => p.id === P2)?.sortOrder, 1);

      const mountWithProvider = (build, cache) =>
        createRoot((end) => {
          const provided = KabiroReads({
            value: createKabiroReadsContext({ userId: () => "u1", cache }),
            get children() { build(); return null; },
          });
          createRenderEffect(() => (typeof provided === "function" ? provided() : provided), () => {});
          return end;
        });

      // 2. createLiveQuery lifecycle: cache warm, scope abort, reload, error, mutate, 401 clear.
      const cache1 = createLiveQueryCache();
      cache1.seed("k:a", { id: "a", cached: true });
      const gates = new Map();
      const signals = [];
      let calls = 0, mode = "gate", query, setScope;
      const dispose1 = mountWithProvider(() => {
        const [scope, updateScope] = createSignal("a");
        setScope = updateScope;
        query = createLiveQuery({
          scope,
          staleCacheKey: (id) => "k:" + id,
          readSource: (id) => ({ projectId: id, scope: "inputs", resourceId: id }),
          fetch: async (id, signal) => {
            const n = ++calls;
            signals.push({ id, signal });
            if (mode === "error") throw new Error("Boom");
            if (mode === "401") throw new CommandError("unauthenticated", "Expired");
            if (mode === "direct") return { id, n };
            const gate = Promise.withResolvers();
            signal?.addEventListener("abort", () => gate.reject(new DOMException("Aborted", "AbortError")), { once: true });
            gates.set(id + ":" + n, gate);
            return await gate.promise;
          },
          fallbackError: "Fallback.",
        });
      }, cache1);
      flush();
      try {
        assert.deepEqual(untrack(query.data), { id: "a", cached: true });
        assert.equal(signals[0].signal.aborted, false);
        setScope("b"); flush();
        assert.equal(signals[0].signal.aborted, true);
        await Bun.sleep(5); flush();
        assert.equal(untrack(query.loading), true);
        gates.get("b:2").resolve({ id: "b", n: 2 });
        await Bun.sleep(10); flush();
        assert.deepEqual(untrack(query.data), { id: "b", n: 2 });
        assert.equal(untrack(query.loading), false);
        mode = "error";
        await query.reload(); flush();
        assert.equal(untrack(query.error), "Boom");
        mode = "direct";
        await query.reload(); flush();
        assert.equal(untrack(query.error), "");
        assert.deepEqual(untrack(query.data), { id: "b", n: 4 });
        query.mutate({ id: "b", n: 99 }); flush();
        assert.deepEqual(untrack(query.data), { id: "b", n: 99 });
        mode = "401";
        await query.reload(); flush();
        assert.equal(untrack(query.data), undefined);
        setScope(undefined); flush();
        assert.equal(untrack(query.data), undefined);
      } finally {
        dispose1();
        cache1.clear();
      }

      // 3. Overlapping reads deduplicate and caller scope switch doesn't abort sibling.
      const cache2 = createLiveQueryCache();
      const gates2 = new Map();
      const started = [];
      let q1, q2, setScope1;
      const dispose2 = mountWithProvider(() => {
        const [scope1, updateScope1] = createSignal("t1");
        const [scope2] = createSignal("t1");
        setScope1 = updateScope1;
        const makeFetch = () => async (id, signal) => {
          const gate = Promise.withResolvers();
          started.push({ id, signal });
          signal?.addEventListener("abort", () => gate.reject(new DOMException("Aborted", "AbortError")), { once: true });
          gates2.set(id + ":" + started.length, gate);
          return await gate.promise;
        };
        const mkQ = (scope) =>
          createLiveQuery({
            scope,
            staleCacheKey: (id) => "shared:" + id,
            readSource: (id) => ({ projectId: id, scope: "inputs", resourceId: id }),
            fetch: makeFetch(),
            fallbackError: "Fallback.",
          });
        q1 = mkQ(scope1);
        q2 = mkQ(scope2);
      }, cache2);
      flush();
      try {
        assert.equal(started.length, 1);
        assert.equal(started[0].signal.aborted, false);
        setScope1("t2"); flush();
        await Bun.sleep(10); flush();
        assert.equal(started[0].signal.aborted, false);
        assert.equal(started.length, 2);
        assert.equal(started[1].id, "t2");
        gates2.get("t2:2").resolve({ id: "t2" });
        gates2.get("t1:1").resolve({ id: "t1" });
        await Bun.sleep(15); flush();
        assert.deepEqual(untrack(q1.data), { id: "t2" });
        assert.deepEqual(untrack(q2.data), { id: "t1" });
        cache2.delete("shared:t1");
        const reloading = q2.reload();
        await Bun.sleep(5);
        assert.equal(started.length, 3);
        gates2.get("t1:3").resolve({ id: "t1", fresh: true });
        await reloading; flush();
        assert.deepEqual(untrack(q2.data), { id: "t1", fresh: true });
      } finally {
        dispose2();
        cache2.clear();
      }

      // 4. Solid 2.0 createKeyedListProjection preserves item identity and createAsyncRead refreshes.
      let asyncCalls = 0;
      let projected, setRows, asyncRead;
      const dispose3 = mountWithProvider(() => {
        const [rows, updateRows] = createSignal([
          { id: "r1", title: "Alpha" },
          { id: "r2", title: "Beta" },
        ]);
        setRows = updateRows;
        projected = createKeyedListProjection(rows);
        asyncRead = createAsyncRead({
          fetch: async () => ({ n: ++asyncCalls }),
        });
      }, createLiveQueryCache());
      flush();
      try {
        const ref0 = untrack(() => projected[0]);
        const ref1 = untrack(() => projected[1]);
        setRows([
          { id: "r1", title: "Alpha" },
          { id: "r2", title: "Beta updated" },
        ]);
        flush();
        assert.equal(untrack(() => projected[0]), ref0);
        assert.equal(untrack(() => projected[1]), ref1);
        assert.equal(untrack(() => projected[1].title), "Beta updated");
        await Bun.sleep(10); flush();
        assert.deepEqual(untrack(asyncRead.value), { n: 1 });
        asyncRead.reload();
        await Bun.sleep(10); flush();
        assert.deepEqual(untrack(asyncRead.value), { n: 2 });
      } finally {
        dispose3();
      }
    `);
  });

  test("prefetchIntoCache warms fresh cache, skips fresh hits, and swallows loader errors", async () => {
    const prevWindow = globalThis.window;
    Object.defineProperty(globalThis, "window", { value: {}, configurable: true, writable: true });
    try {
      const cache = createLiveQueryCache();
      let calls = 0;
      await prefetchIntoCache(cache, "inbox:main", async () => ({ n: ++calls }));
      expect(calls).toBe(1);
      expect(cache.get("inbox:main")?.value).toEqual({ n: 1 });
      // Fresh hit skips duplicate fetch
      await prefetchIntoCache(cache, "inbox:main", async () => ({ n: ++calls }));
      expect(calls).toBe(1);
      // Consuming fresh returns value once
      expect(cache.consumeFresh("inbox:main", true)).toEqual({ n: 1 });
      // Errors are swallowed gracefully for non-blocking route preloads
      await prefetchIntoCache(cache, "broken:key", async () => {
        throw new Error("404");
      });
      expect(cache.get("broken:key")).toBeUndefined();
    } finally {
      Object.defineProperty(globalThis, "window", {
        value: prevWindow,
        configurable: true,
        writable: true,
      });
    }
  });
});
