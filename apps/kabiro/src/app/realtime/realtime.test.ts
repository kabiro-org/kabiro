import { describe, expect, test } from "bun:test";
import { subscribeInvalidationSse, uid } from "../../../../../test/fixtures/integration-helpers";
import {
  createReadInvalidationHub,
  type ReadInvalidationEvent,
  SYSTEM_SCOPE_PROJECT_ID,
  type UserAuthority,
} from "../../platform/server/invalidation-hub";
import { createPreloadStore, matchesSource, nextReconnectDelayMs, type ReadScope } from "./reads";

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
    [
      process.execPath,
      "--conditions=development",
      "--conditions=browser",
      "--no-env-file",
      "-e",
      script,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const [status, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  expect({ status, stderr }).toEqual({ status: 0, stderr: "" });
}

function createHubHarness(
  loadAuthority: (userID: string) => Promise<UserAuthority> | UserAuthority,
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
    { loadAuthority: async (userID) => loadAuthority(userID) },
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

describe("SSE invalidation hub & routing", () => {
  test("ReadInvalidationHub caches authority, routes project & user events, and closes on auth/disable/reconnect", async () => {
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
    });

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
      await Bun.sleep(20);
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
      await Bun.sleep(20);
      expect([sBob.events.length, sAlice.events.length]).toEqual([1, 1]);

      authorities.set(alice, makeAuthority([]));
      harness.emit({ kind: "auth", userId: alice });
      harness.emit(ev);
      await Bun.sleep(20);
      expect([sAlice.isClosed(), sAlice.events.length, sAdmin.events.length]).toEqual([true, 1, 2]);

      authorities.set(bob, makeAuthority([], { active: false }));
      harness.emit({ kind: "auth", userId: bob });
      await Bun.sleep(20);
      expect(sBob.isClosed()).toBe(true);

      harness.reconnect();
      await Bun.sleep(20);
      expect(sAdmin.isClosed()).toBe(true);
    } finally {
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

describe("planning optimistic helpers & Solid 2.0 createAsyncRead lifecycle", () => {
  test("optimistic rollback, cycle guard, createAsyncRead scope abort/preload/401, and keyed projection", async () => {
    await runBrowserCondition(`
      import assert from "node:assert/strict";
      import { createOptimistic, createRenderEffect, createRoot, createSignal, flush, untrack } from "solid-js";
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
        createPreloadStore,
        KabiroReads,
      } from ${JSON.stringify(readsPath)};

      globalThis.document = { hidden: false, addEventListener() {}, removeEventListener() {} };
      globalThis.window = { addEventListener() {}, removeEventListener() {} };

      const makeCell = (initial) => {
        let cell;
        const dispose = createRoot((end) => {
          const [raw, setRaw] = createSignal(initial);
          const [data, setOpt] = createOptimistic(() => raw());
          cell = {
            data,
            mutate: (next) => setRaw(() => next),
            optimistic: (next) => setOpt(() => next),
            dispose: end,
          };
          return end;
        });
        return { ...cell, dispose };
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
        convertedToEpicId: null,
        responsibleUserId: null, approvedRequirementRevisionId: null,
        approvedTechnicalDesignRevisionId: null, requirementApprovedBy: null,
        requirementApprovedAt: null,
      });

      // 1. Solid 2.0 action + createOptimistic apply immediately, roll back on error, and block cycles.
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
            await Bun.sleep(0);
            assert.equal(untrack(projectsCell.data)?.projects[0]?.desktopBackgroundKey, "the-harvesters");
            throw new CommandError("conflict", "Save rejected");
          },
        ),
        /Save rejected/,
      );
      await Bun.sleep(0); flush();
      assert.equal(untrack(projectsCell.data)?.projects[0]?.desktopBackgroundKey, "seaport-at-sunrise");
      projectsCell.dispose();

      const boardCell = makeCell({
        activeTickets: [makeTicket(T1, "inbox", 1), makeTicket(T2, "ready", 1)],
        historyTickets: [], prerequisiteTickets: [], epics: [], dependencies: [],
      });
      await assert.rejects(
        optimisticMoveTicket(
          boardCell,
          { projectId: PROJ_A, ticketId: T1, expectedVersion: 1, state: "ready" },
          async () => {
            await Bun.sleep(0);
            assert.equal(untrack(boardCell.data)?.activeTickets.find((t) => t.id === T1)?.state, "ready");
            throw new CommandError("conflict", "Version conflict");
          },
        ),
        /Version conflict/,
      );
      await Bun.sleep(0); flush();
      assert.equal(untrack(boardCell.data)?.activeTickets.find((t) => t.id === T1)?.state, "inbox");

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
      flush();
      await assert.rejects(
        mutateBoardDependency(boardCell, "add", {
          projectId: PROJ_A, ticketId: T2, prerequisiteId: T1, expectedVersion: 1,
        }),
        /cycle/,
      );
      boardCell.dispose();

      const outlineCell = makeCell({
        pages: [
          { id: P1, projectId: PROJ_A, parentId: null, title: "One", icon: null, sortOrder: 0, version: 1 },
          { id: P2, projectId: PROJ_A, parentId: null, title: "Two", icon: null, sortOrder: 1, version: 1 },
        ],
      });
      const pageCell = makeCell(null);
      await assert.rejects(
        optimisticMoveKnowledgePage(
          outlineCell,
          pageCell,
          { projectId: PROJ_A, pageId: P2, parentId: null, beforeId: P1, expectedVersion: 1 },
          async () => {
            await Bun.sleep(0);
            assert.equal(untrack(outlineCell.data)?.pages.find((p) => p.id === P2)?.sortOrder, 0);
            throw new Error("Move failed");
          },
        ),
        /Move failed/,
      );
      await Bun.sleep(0); flush();
      assert.equal(untrack(outlineCell.data)?.pages.find((p) => p.id === P2)?.sortOrder, 1);
      outlineCell.dispose();
      pageCell.dispose();

      const mountWithProvider = (build, preloads) =>
        createRoot((end) => {
          const provided = KabiroReads({
            value: createKabiroReadsContext({ userId: () => "u1", preloads }),
            get children() { build(); return null; },
          });
          createRenderEffect(() => (typeof provided === "function" ? provided() : provided), () => {});
          return end;
        });

      // 2. Solid 2.0 createAsyncRead lifecycle: preload seed, scope abort, reload, error, mutate, 401 clear.
      const preloads1 = createPreloadStore();
      preloads1.seed("k:a", { id: "a", cached: true });
      const gates = new Map();
      const signals = [];
      let calls = 0, mode = "gate", query, setScope;
      const dispose1 = mountWithProvider(() => {
        const [scope, updateScope] = createSignal("a");
        setScope = updateScope;
        query = createAsyncRead({
          scope,
          preloadKey: (id) => "k:" + id,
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
      }, preloads1);
      flush();
      try {
        // Seeded preload is available synchronously on first render with 0 network calls!
        assert.deepEqual(untrack(query.data), { id: "a", cached: true });
        assert.equal(calls, 0);
        setScope("b"); flush();
        await Bun.sleep(5); flush();
        assert.equal(signals.length, 1);
        assert.equal(signals[0].id, "b");
        assert.equal(signals[0].signal.aborted, false);
        assert.equal(untrack(query.loading), true);
        // Switching scope aborts the in-flight AbortController via Solid 2.0 onCleanup!
        setScope("c"); flush();
        await Bun.sleep(5); flush();
        assert.equal(signals[0].signal.aborted, true);
        gates.get("c:2").resolve({ id: "c", n: 2 });
        await Bun.sleep(10); flush();
        assert.deepEqual(untrack(query.data), { id: "c", n: 2 });
        assert.equal(untrack(query.loading), false);
        mode = "error";
        await query.reload(); flush();
        assert.equal(untrack(query.error), "Boom");
        mode = "direct";
        await query.reload(); flush();
        assert.equal(untrack(query.error), "");
        assert.deepEqual(untrack(query.data), { id: "c", n: 4 });
        query.mutate({ id: "c", n: 99 }); flush();
        assert.deepEqual(untrack(query.data), { id: "c", n: 99 });
        mode = "401";
        await query.reload(); flush();
        assert.equal(untrack(query.data), undefined);
        setScope(undefined); flush();
        assert.equal(untrack(query.data), undefined);
      } finally {
        dispose1();
        preloads1.clear();
      }

      // 3. Solid 2.0 createKeyedListProjection preserves item identity and createAsyncRead refreshes.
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
          scope: () => "singleton",
          fetch: async () => ({ n: ++asyncCalls }),
          fallbackError: "err",
        });
      }, createPreloadStore());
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
        assert.deepEqual(untrack(asyncRead.data), { n: 1 });
        await asyncRead.reload(); flush();
        assert.deepEqual(untrack(asyncRead.data), { n: 2 });
      } finally {
        dispose3();
      }
    `);
  });

  test("createPreloadStore hands off once, deduplicates active preloads, and swallows loader errors", async () => {
    const prevWindow = globalThis.window;
    Object.defineProperty(globalThis, "window", { value: {}, configurable: true, writable: true });
    try {
      const store = createPreloadStore();
      let calls = 0;
      await store.preload("inbox:main", async () => ({ n: ++calls }));
      expect(calls).toBe(1);
      expect(store.has("inbox:main")).toBe(true);
      // Warm preload skips duplicate fetch
      await store.preload("inbox:main", async () => ({ n: ++calls }));
      expect(calls).toBe(1);
      // One-shot take consumes the entry cleanly
      expect(store.takeSync("inbox:main")).toEqual({ n: 1 });
      expect(store.has("inbox:main")).toBe(false);
      // Errors are swallowed gracefully for non-blocking route preloads
      await store.preload("broken:key", async () => {
        throw new Error("404");
      });
      expect(store.has("broken:key")).toBe(false);
    } finally {
      Object.defineProperty(globalThis, "window", {
        value: prevWindow,
        configurable: true,
        writable: true,
      });
    }
  });
});
