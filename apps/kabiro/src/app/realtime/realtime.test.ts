import { describe, expect, test } from "bun:test";
import {
  createReadInvalidationHub,
  type ReadInvalidationEvent,
  SYSTEM_SCOPE_PROJECT_ID,
  type UserAuthority,
} from "../../platform/server/invalidation-hub";
import { createInvalidatedRead } from "./invalidated-read";
import {
  clearLiveQueryCache,
  getLiveQueryCache,
  matchesSource,
  nextReconnectDelayMs,
  type ReadScope,
  seedLiveQueryCache,
} from "./reads";

const uid = () => crypto.randomUUID();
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
  const database = {
    client: {
      async listen(_channel: string, notify: (payload: string) => void, listen?: () => void) {
        onNotify = notify;
        onListen = listen;
        listen?.();
        return { async unlisten() {} };
      },
    },
  };
  const hub = createReadInvalidationHub(database, {
    coalesceMs,
    loadAuthority: async (userID) => loadAuthority(userID),
  });
  const cleanups: Array<() => void> = [];

  const subscribe = async (
    userID: string,
    onEvent: (event: ReadInvalidationEvent) => void,
    onResync?: () => void,
  ) => {
    const controller = new AbortController();
    const response = await hub.handleRoute(
      new Request("http://localhost/api/events/invalidation", {
        method: "GET",
        signal: controller.signal,
      }),
      userID,
    );
    if (response?.status !== 200 || !response.body) return () => {};
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    void (async () => {
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          for (let sep = buffer.indexOf("\n\n"); sep >= 0; sep = buffer.indexOf("\n\n")) {
            const frame = buffer.slice(0, sep);
            buffer = buffer.slice(sep + 2);
            let eventName = "";
            let data = "";
            for (const line of frame.split("\n")) {
              if (line.startsWith("event: ")) eventName = line.slice(7);
              else if (line.startsWith("data: ")) data = line.slice(6);
            }
            if (eventName === "invalidate" && data)
              onEvent(JSON.parse(data) as ReadInvalidationEvent);
            else if (eventName === "resync") onResync?.();
          }
        }
      } catch {
        /* Stream aborted on cleanup. */
      }
    })();
    const unsub = () => {
      controller.abort();
      void reader.cancel().catch(() => {});
    };
    cleanups.push(unsub);
    return unsub;
  };

  return {
    hub,
    subscribe,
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
    const first = Promise.withResolvers<void>();
    const second = Promise.withResolvers<void>();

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

  test("hub routes project, user, and system-manager invalidations and coalesces bursts", async () => {
    const projectA = uid();
    const alice = uid();
    const bob = uid();
    const admin = uid();
    const authorities = new Map<string, UserAuthority>([
      [alice, makeAuthority([[projectA, "developer"]])],
      [bob, makeAuthority([])],
      [admin, makeAuthority([], { systemManager: true })],
    ]);
    const harness = createHubHarness((id) => authorities.get(id) ?? makeAuthority([]), 10);
    await harness.hub.start();
    try {
      const aliceEvents: ReadInvalidationEvent[] = [];
      const bobEvents: ReadInvalidationEvent[] = [];
      const adminEvents: ReadInvalidationEvent[] = [];
      await harness.subscribe(alice, (e) => aliceEvents.push(e));
      await harness.subscribe(bob, (e) => bobEvents.push(e));
      await harness.subscribe(admin, (e) => adminEvents.push(e));
      await Bun.sleep(20);

      const ev = {
        projectId: projectA,
        scope: "planning",
        resourceId: projectA,
        audience: "shared",
      };
      harness.emit(ev);
      harness.emit(ev);
      await Bun.sleep(35);

      expect(aliceEvents).toHaveLength(1);
      expect(adminEvents).toHaveLength(1);
      expect(bobEvents).toHaveLength(0);

      harness.emit({
        projectId: SYSTEM_SCOPE_PROJECT_ID,
        scope: "inbox",
        resourceId: bob,
        audience: bob,
      });
      await Bun.sleep(35);
      expect(bobEvents).toHaveLength(1);
      expect(aliceEvents).toHaveLength(1);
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

  test("stale cache seed, get, and clear helpers", () => {
    clearLiveQueryCache();
    seedLiveQueryCache("k:1", { ok: true }, { freshMs: 5_000 });
    expect(getLiveQueryCache<{ ok: boolean }>("k:1")).toEqual({ ok: true });
    clearLiveQueryCache();
    expect(getLiveQueryCache("k:1")).toBeUndefined();
  });
});

const readsPath = new URL("./reads.tsx", import.meta.url).pathname;
const planningQueriesPath = new URL("./planning-queries.ts", import.meta.url).pathname;
const commandErrorPath = new URL("../../shared/command-error.ts", import.meta.url).pathname;

describe("planning optimistic helpers & createLiveQuery lifecycle", () => {
  test("optimistic helpers apply immediately, roll back on error, and block dependency cycles", async () => {
    await runBrowserCondition(`
      import assert from "node:assert/strict";
      import { createSignal, flush } from "solid-js";
      import { CommandError } from ${JSON.stringify(commandErrorPath)};
      import {
        mutateBoardDependency,
        optimisticMoveKnowledgePage,
        optimisticMoveTicket,
        optimisticSetProjectBackground,
      } from ${JSON.stringify(planningQueriesPath)};

      const makeCell = (initial) => {
        const [data, setData] = createSignal(initial);
        return { data, mutate: (next) => { setData(() => next); flush(); } };
      };
      const USER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
      const PROJ_A = "11111111-1111-4111-8111-111111111111";
      const T1 = "33333333-3333-4333-8333-333333333333";
      const T2 = "44444444-4444-4444-8444-444444444444";
      const P1 = "55555555-5555-4555-8555-555555555555";
      const P2 = "66666666-6666-4666-8666-666666666666";

      const makeProject = (bg) => ({
        id: PROJ_A, slug: "coastal", name: "Coastal", repositoryUrl: "https://forge.test/o/c.git",
        defaultBranch: "main", actorTemplatePath: ".kabiro/actor-template.json",
        createdAt: 1000, updatedAt: 1000, desktopBackgroundKey: bg,
      });
      const makeTicket = (id, state = "inbox", version = 1) => ({
        id, projectId: PROJ_A, title: "T", description: "", state, version,
        createdBy: USER, createdAt: 1000, updatedAt: 1000, epicId: null, trashedAt: null,
        trashStopPending: false, trashError: null, convertedToEpicId: null,
        responsibleUserId: null, approvedRequirementRevisionId: null,
        approvedTechnicalDesignRevisionId: null, requirementApprovedBy: null,
        requirementApprovedAt: null,
      });

      const projectsCell = makeCell({ projects: [makeProject("seaport-at-sunrise")], memberships: [] });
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
      const pageCell = makeCell(null);
      await assert.rejects(
        optimisticMoveKnowledgePage(
          outlineCell,
          pageCell,
          { projectId: PROJ_A, pageId: P2, parentId: null, beforeId: P1, expectedVersion: 1 },
          async () => {
            assert.equal(outlineCell.data()?.pages.find((p) => p.id === P2)?.sortOrder, 0);
            throw new Error("Move failed");
          },
        ),
        /Move failed/,
      );
      assert.equal(outlineCell.data()?.pages.find((p) => p.id === P2)?.sortOrder, 1);
    `);
  });

  test("createLiveQuery aborts on scope change, warms staleCacheKey, mutates, reloads, formats errors, and clears on 401", async () => {
    await runBrowserCondition(`
      import assert from "node:assert/strict";
      import { createRenderEffect, createRoot, createSignal, flush, untrack } from "solid-js";
      import { KabiroReadProvider, createLiveQuery, seedLiveQueryCache, clearLiveQueryCache } from ${JSON.stringify(readsPath)};
      import { CommandError } from ${JSON.stringify(commandErrorPath)};

      globalThis.document = { hidden: false, addEventListener() {}, removeEventListener() {} };
      globalThis.window = { addEventListener() {}, removeEventListener() {} };

      clearLiveQueryCache();
      seedLiveQueryCache("k:a", { id: "a", cached: true });

      const gates = new Map();
      const signals = [];
      let calls = 0, mode = "gate", query, setScope;
      const dispose = createRoot((end) => {
        const [scope, updateScope] = createSignal("a");
        setScope = updateScope;
        const provided = KabiroReadProvider({
          userId: "u1",
          get children() {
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
            return null;
          },
        });
        createRenderEffect(() => (typeof provided === "function" ? provided() : provided), () => {});
        return end;
      });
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
        dispose();
        clearLiveQueryCache();
      }
    `);
  });

  test("createLiveQuery deduplicates overlapping reads and lets one caller switch scope without aborting or stalling on another", async () => {
    await runBrowserCondition(`
      import assert from "node:assert/strict";
      import { createRenderEffect, createRoot, createSignal, flush, untrack } from "solid-js";
      import { KabiroReadProvider, createLiveQuery, deleteLiveQueryCache, clearLiveQueryCache } from ${JSON.stringify(readsPath)};

      globalThis.document = { hidden: false, addEventListener() {}, removeEventListener() {} };
      globalThis.window = { addEventListener() {}, removeEventListener() {} };

      clearLiveQueryCache();
      const gates = new Map();
      const started = [];
      let q1, q2, setScope1;
      const dispose = createRoot((end) => {
        const [scope1, updateScope1] = createSignal("t1");
        const [scope2] = createSignal("t1");
        setScope1 = updateScope1;
        const makeFetch = () => async (id, signal) => {
          const gate = Promise.withResolvers();
          started.push({ id, signal });
          signal?.addEventListener("abort", () => gate.reject(new DOMException("Aborted", "AbortError")), { once: true });
          gates.set(id + ":" + started.length, gate);
          return await gate.promise;
        };
        const provided = KabiroReadProvider({
          userId: "u1",
          get children() {
            q1 = createLiveQuery({
              scope: scope1,
              staleCacheKey: (id) => "shared:" + id,
              readSource: (id) => ({ projectId: id, scope: "inputs", resourceId: id }),
              fetch: makeFetch(),
              fallbackError: "Fallback.",
            });
            q2 = createLiveQuery({
              scope: scope2,
              staleCacheKey: (id) => "shared:" + id,
              readSource: (id) => ({ projectId: id, scope: "inputs", resourceId: id }),
              fetch: makeFetch(),
              fallbackError: "Fallback.",
            });
            return null;
          },
        });
        createRenderEffect(() => (typeof provided === "function" ? provided() : provided), () => {});
        return end;
      });
      flush();

      try {
        // Two queries on the same key coalesce into a single fetch.
        assert.equal(started.length, 1);
        assert.equal(started[0].signal.aborted, false);

        // Caller 1 switches to t2 while t1 is still in flight: t1 stays alive for Caller 2 AND t2 starts immediately.
        setScope1("t2"); flush();
        await Bun.sleep(10); flush();
        assert.equal(started[0].signal.aborted, false);
        assert.equal(started.length, 2);
        assert.equal(started[1].id, "t2");

        gates.get("t2:2").resolve({ id: "t2" });
        gates.get("t1:1").resolve({ id: "t1" });
        await Bun.sleep(15); flush();
        assert.deepEqual(untrack(q1.data), { id: "t2" });
        assert.deepEqual(untrack(q2.data), { id: "t1" });

        // deleteLiveQueryCache evicts stale cache & any in-flight entry so reload fetches fresh.
        deleteLiveQueryCache("shared:t1");
        const reloading = q2.reload();
        await Bun.sleep(5);
        assert.equal(started.length, 3);
        gates.get("t1:3").resolve({ id: "t1", fresh: true });
        await reloading; flush();
        assert.deepEqual(untrack(q2.data), { id: "t1", fresh: true });
      } finally {
        dispose();
        clearLiveQueryCache();
      }
    `);
  });
});
