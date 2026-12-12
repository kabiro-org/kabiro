import { expect, test } from "bun:test";
import { createInvalidatedRead } from "./invalidated-read";
import {
  createReadInvalidationHub,
  type ReadInvalidationEvent,
  SYSTEM_SCOPE_PROJECT_ID,
  type UserAuthority,
} from "./invalidation-hub";
import { createPlanningLocalCache } from "./planning-cache-idb";
import { matchesSource, nextReconnectDelayMs, type ReadScope } from "./reads";

test("invalidated-read coalesces in-flight refreshes, respects visibility, reports failures once, and aborts on stop", async () => {
  let reads = 0;
  const gate = Promise.withResolvers<void>();
  const obs1 = createInvalidatedRead({
    visible: () => true,
    async read() {
      reads++;
      if (reads === 1) await gate.promise;
    },
  });
  const pending = obs1.refresh();
  void obs1.refresh();
  void obs1.refresh();
  expect(reads).toBe(1);
  gate.resolve();
  await pending;
  expect(reads).toBe(2);
  await Bun.sleep(20);
  expect(reads).toBe(2);
  obs1.stop();

  let visible = false;
  let visReads = 0;
  let lastSig: AbortSignal | undefined;
  const obs2 = createInvalidatedRead({
    visible: () => visible,
    async read(s) {
      visReads++;
      lastSig = s;
    },
  });
  await obs2.refresh();
  expect(visReads).toBe(0);
  visible = true;
  await obs2.refresh();
  expect(visReads).toBe(1);
  obs2.stop();
  await obs2.refresh();
  expect(visReads).toBe(1);
  expect(lastSig).toBeDefined();

  const errors: unknown[] = [];
  let failReads = 0;
  const obs3 = createInvalidatedRead({
    visible: () => true,
    async read() {
      failReads++;
      throw new Error("unavailable");
    },
    onError: (c) => errors.push(c),
  });
  await obs3.refresh();
  await Bun.sleep(20);
  expect({ failReads, errs: errors.length }).toEqual({ failReads: 1, errs: 1 });
  await obs3.refresh();
  expect(failReads).toBe(2);
  obs3.stop();

  const stopGate = Promise.withResolvers<void>();
  let stopSig: AbortSignal | undefined;
  let lateErrors = 0;
  const obs4 = createInvalidatedRead({
    visible: () => true,
    async read(s) {
      stopSig = s;
      await stopGate.promise;
      throw new Error("late");
    },
    onError: () => void lateErrors++,
  });
  const p4 = obs4.refresh();
  obs4.stop();
  expect(stopSig?.aborted).toBe(true);
  stopGate.resolve();
  await p4;
  expect(lateErrors).toBe(0);
});

function createFakeListenDatabase() {
  let onNotify: ((payload: string) => void) | undefined;
  let onListen: (() => void) | undefined;
  return {
    database: {
      client: {
        async listen(_channel: string, notify: (payload: string) => void, listen?: () => void) {
          onNotify = notify;
          onListen = listen;
          listen?.();
          return {
            async unlisten() {},
          };
        },
      },
    },
    emit(payload: unknown) {
      onNotify?.(JSON.stringify(payload));
    },
    reconnect() {
      onListen?.();
    },
  };
}

function createTrackedAuthority(
  options: {
    active?: boolean;
    systemManager?: boolean;
    projects?: ReadonlyMap<string, "developer" | "product-contributor">;
  } = {},
) {
  let activeReads = 0;
  const authority: UserAuthority = {
    get active() {
      activeReads++;
      return options.active ?? true;
    },
    systemManager: options.systemManager ?? false,
    projects: options.projects ?? new Map(),
  };
  return {
    authority,
    get checks() {
      return activeReads;
    },
    reset() {
      activeReads = 0;
    },
  };
}

async function readSseUntil(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  predicate: (buffer: string) => boolean,
  timeoutMs = 500,
): Promise<string> {
  const decoder = new TextDecoder();
  let buffer = "";
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && !predicate(buffer)) {
    const remaining = Math.max(1, deadline - Date.now());
    const result = await Promise.race([reader.read(), Bun.sleep(remaining).then(() => null)]);
    if (result === null) break;
    if (result.done) break;
    buffer += decoder.decode(result.value, { stream: true });
  }
  return buffer;
}

test("read invalidation hub delivers user-targeted events in O(1) without checking other users", async () => {
  const fake = createFakeListenDatabase();
  const userA = crypto.randomUUID();
  const userB = crypto.randomUUID();
  const userC = crypto.randomUUID();
  const projectA = crypto.randomUUID();
  const projectB = crypto.randomUUID();
  const ticketId = crypto.randomUUID();

  const authA = createTrackedAuthority({ projects: new Map([[projectA, "developer"]]) });
  const authB = createTrackedAuthority({ projects: new Map([[projectB, "developer"]]) });
  const authC = createTrackedAuthority({ projects: new Map([[projectA, "developer"]]) });
  const authorities = new Map<string, UserAuthority>([
    [userA, authA.authority],
    [userB, authB.authority],
    [userC, authC.authority],
  ]);
  const loadCalls: string[] = [];

  const hub = createReadInvalidationHub(fake.database, {
    coalesceMs: 0,
    async loadAuthority(userID) {
      loadCalls.push(userID);
      const found = authorities.get(userID);
      if (!found) throw new Error(`Unknown user ${userID}`);
      return found;
    },
  });

  const eventsA: ReadInvalidationEvent[] = [];
  const eventsB: ReadInvalidationEvent[] = [];
  const eventsC: ReadInvalidationEvent[] = [];
  let resyncsA = 0;

  try {
    const unsubA = await hub.subscribe(
      userA,
      (e) => eventsA.push(e),
      () => void resyncsA++,
    );
    const unsubB = await hub.subscribe(userB, (e) => eventsB.push(e));
    const unsubC = await hub.subscribe(userC, (e) => eventsC.push(e));

    authB.reset();
    authC.reset();
    loadCalls.length = 0;

    fake.emit({
      projectId: projectA,
      scope: "inbox",
      resourceId: ticketId,
      audience: userA,
    });
    await Bun.sleep(10);

    expect(eventsA).toEqual([{ projectId: projectA, scope: "inbox", resourceId: ticketId }]);
    expect(eventsB).toEqual([]);
    expect(eventsC).toEqual([]);
    expect(authB.checks).toBe(0);
    expect(authC.checks).toBe(0);

    // After PG LISTEN reconnect clears authority cache, user-targeted delivery only reloads target user.
    fake.reconnect();
    expect(resyncsA).toBe(1);
    loadCalls.length = 0;

    fake.emit({
      projectId: projectA,
      scope: "conversation",
      resourceId: projectA,
      audience: userA,
    });
    await Bun.sleep(10);

    expect(loadCalls).toEqual([userA]);
    expect(eventsA).toHaveLength(2);
    expect(eventsB).toEqual([]);
    expect(eventsC).toEqual([]);

    unsubA();
    unsubB();
    unsubC();
  } finally {
    await hub.close();
  }
});

test("read invalidation hub routes project-scoped notifications via project and system-manager indexes", async () => {
  const fake = createFakeListenDatabase();
  const memberA = crypto.randomUUID();
  const contributorA = crypto.randomUUID();
  const outsiderB = crypto.randomUUID();
  const sysAdmin = crypto.randomUUID();
  const adminMember = crypto.randomUUID();
  const projectA = crypto.randomUUID();
  const projectB = crypto.randomUUID();
  const ticketId = crypto.randomUUID();

  let outsiderTracked = createTrackedAuthority({
    projects: new Map([[projectB, "developer"]]),
  });
  const authorities = new Map<string, () => UserAuthority>([
    [
      memberA,
      () => ({
        active: true,
        systemManager: false,
        projects: new Map([[projectA, "developer"]]),
      }),
    ],
    [
      contributorA,
      () => ({
        active: true,
        systemManager: false,
        projects: new Map([[projectA, "product-contributor"]]),
      }),
    ],
    [outsiderB, () => outsiderTracked.authority],
    [
      sysAdmin,
      () => ({
        active: true,
        systemManager: true,
        projects: new Map(),
      }),
    ],
    [
      adminMember,
      () => ({
        active: true,
        systemManager: true,
        projects: new Map([[projectA, "developer"]]),
      }),
    ],
  ]);

  const hub = createReadInvalidationHub(fake.database, {
    coalesceMs: 0,
    async loadAuthority(userID) {
      const factory = authorities.get(userID);
      if (!factory) throw new Error(`Unknown user ${userID}`);
      return factory();
    },
  });

  const memberEvents: ReadInvalidationEvent[] = [];
  const contributorEvents: ReadInvalidationEvent[] = [];
  const outsiderEvents: ReadInvalidationEvent[] = [];
  const sysAdminEvents: ReadInvalidationEvent[] = [];
  const adminMemberEvents: ReadInvalidationEvent[] = [];

  try {
    const unsubs = await Promise.all([
      hub.subscribe(memberA, (e) => memberEvents.push(e)),
      hub.subscribe(contributorA, (e) => contributorEvents.push(e)),
      hub.subscribe(outsiderB, (e) => outsiderEvents.push(e)),
      hub.subscribe(sysAdmin, (e) => sysAdminEvents.push(e)),
      hub.subscribe(adminMember, (e) => adminMemberEvents.push(e)),
    ]);

    outsiderTracked.reset();

    // Shared projectA event reaches projectA members and system managers once; outsiderB is never checked.
    fake.emit({
      projectId: projectA,
      scope: "ticket",
      resourceId: ticketId,
      audience: "shared",
    });
    await Bun.sleep(10);

    expect(memberEvents).toHaveLength(1);
    expect(contributorEvents).toHaveLength(1);
    expect(sysAdminEvents).toHaveLength(1);
    expect(adminMemberEvents).toHaveLength(1);
    expect(outsiderEvents).toEqual([]);
    expect(outsiderTracked.checks).toBe(0);

    // Developer-only projectA event skips product-contributor and never touches outsiderB.
    fake.emit({
      projectId: projectA,
      scope: "conversation",
      resourceId: ticketId,
      audience: "developer",
    });
    await Bun.sleep(10);

    expect(memberEvents).toHaveLength(2);
    expect(contributorEvents).toHaveLength(1);
    expect(sysAdminEvents).toHaveLength(2);
    expect(adminMemberEvents).toHaveLength(2);
    expect(outsiderEvents).toEqual([]);
    expect(outsiderTracked.checks).toBe(0);

    // Auth refresh updates secondary project index cleanly.
    outsiderTracked = createTrackedAuthority({
      projects: new Map([[projectA, "developer"]]),
    });
    fake.emit({ kind: "auth", userId: outsiderB });
    await Bun.sleep(15);

    fake.emit({
      projectId: projectA,
      scope: "lifecycle",
      resourceId: projectA,
      audience: "shared",
    });
    await Bun.sleep(10);
    expect(outsiderEvents).toEqual([
      { projectId: projectA, scope: "lifecycle", resourceId: projectA },
    ]);

    // Former projectB no longer visits outsiderB after re-index.
    outsiderTracked.reset();
    fake.emit({
      projectId: projectB,
      scope: "ticket",
      resourceId: ticketId,
      audience: "shared",
    });
    await Bun.sleep(10);
    expect(outsiderTracked.checks).toBe(0);

    for (const unsub of unsubs) unsub();
  } finally {
    await hub.close();
  }
});

test("read invalidation hub coalesces duplicate burst events per subscriber and flushes on close", async () => {
  const fake = createFakeListenDatabase();
  const userA = crypto.randomUUID();
  const projectA = crypto.randomUUID();
  const ticket1 = crypto.randomUUID();
  const ticket2 = crypto.randomUUID();

  const hub = createReadInvalidationHub(fake.database, {
    coalesceMs: 25,
    async loadAuthority() {
      return {
        active: true,
        systemManager: false,
        projects: new Map([[projectA, "developer"]]),
      };
    },
  });

  const received: ReadInvalidationEvent[] = [];
  await hub.subscribe(userA, (e) => received.push(e));

  // Burst of duplicate and distinct notifications within the coalesce window.
  for (let i = 0; i < 4; i++) {
    fake.emit({ projectId: projectA, scope: "ticket", resourceId: ticket1, audience: "shared" });
  }
  fake.emit({ projectId: projectA, scope: "ticket", resourceId: ticket2, audience: "shared" });
  fake.emit({ projectId: projectA, scope: "lifecycle", resourceId: projectA, audience: "shared" });
  fake.emit({ projectId: projectA, scope: "lifecycle", resourceId: projectA, audience: "shared" });

  await Bun.sleep(45);
  expect(received).toEqual([
    { projectId: projectA, scope: "ticket", resourceId: ticket1 },
    { projectId: projectA, scope: "ticket", resourceId: ticket2 },
    { projectId: projectA, scope: "lifecycle", resourceId: projectA },
  ]);

  // Pending coalesced events flush immediately on hub close.
  received.length = 0;
  fake.emit({ projectId: projectA, scope: "inbox", resourceId: ticket1, audience: userA });
  fake.emit({ projectId: projectA, scope: "inbox", resourceId: ticket1, audience: userA });
  await Bun.sleep(5);
  expect(received).toEqual([]);
  await hub.close();
  expect(received).toEqual([{ projectId: projectA, scope: "inbox", resourceId: ticket1 }]);
});

test("read invalidation hub emits monotonic SSE id headers, replays missed authorized events, and resyncs stale Last-Event-ID clients", async () => {
  const fake = createFakeListenDatabase();
  const userA = crypto.randomUUID();
  const projectA = crypto.randomUUID();
  const ticket1 = crypto.randomUUID();
  const ticket2 = crypto.randomUUID();

  const hub = createReadInvalidationHub(fake.database, {
    coalesceMs: 10,
    async loadAuthority() {
      return {
        active: true,
        systemManager: false,
        projects: new Map([[projectA, "developer"]]),
      };
    },
  });

  const controllers: AbortController[] = [];
  const openStream = async (headers?: HeadersInit) => {
    const controller = new AbortController();
    controllers.push(controller);
    const init: RequestInit = headers
      ? { method: "GET", headers, signal: controller.signal }
      : { method: "GET", signal: controller.signal };
    const response = await hub.handleRoute(
      new Request("http://localhost/api/events/invalidation", init),
      userA,
    );
    expect(response?.status).toBe(200);
    const reader = response?.body?.getReader();
    if (!reader) throw new Error("Expected readable SSE body");
    return reader;
  };

  try {
    const reader1 = await openStream();
    const readyChunk = await readSseUntil(reader1, (buf) => buf.includes("event: ready\n"));
    expect(readyChunk).toContain("event: ready\ndata: {}\n\n");
    expect(readyChunk).not.toContain("event: resync\n");

    // Emit duplicate + distinct notifications in one burst (seq 1, 2, 3).
    fake.emit({ projectId: projectA, scope: "ticket", resourceId: ticket1, audience: "shared" });
    fake.emit({ projectId: projectA, scope: "ticket", resourceId: ticket1, audience: "shared" });
    fake.emit({ projectId: projectA, scope: "review", resourceId: ticket2, audience: "shared" });

    const frames = await readSseUntil(reader1, (buf) => buf.includes("id: 3\n"));
    expect(frames).toContain(
      `id: 2\nevent: invalidate\ndata: ${JSON.stringify({ projectId: projectA, scope: "ticket", resourceId: ticket1 })}\n\n`,
    );
    expect(frames).toContain(
      `id: 3\nevent: invalidate\ndata: ${JSON.stringify({ projectId: projectA, scope: "review", resourceId: ticket2 })}\n\n`,
    );
    expect(frames).not.toContain("id: 1\n");
    expect(frames).not.toContain("id: 4\n");

    // Current Last-Event-ID matches eventSeq=3 -> no server-side replay or resync.
    const upToDateReader = await openStream({ "last-event-id": "3" });
    const upToDateFrames = await readSseUntil(upToDateReader, (buf) =>
      buf.includes("event: ready\n"),
    );
    expect(upToDateFrames).toBe("event: ready\ndata: {}\n\n");

    // Recent Last-Event-ID within ring buffer -> replays only missed events (no resync).
    const replayReader = await openStream({ "last-event-id": "2" });
    const replayFrames = await readSseUntil(replayReader, (buf) => buf.includes("id: 3\n"));
    expect(replayFrames).toBe(
      `event: ready\ndata: {}\n\nid: 3\nevent: invalidate\ndata: ${JSON.stringify({ projectId: projectA, scope: "review", resourceId: ticket2 })}\n\n`,
    );
    expect(replayFrames).not.toContain("event: resync\n");

    // Last-Event-ID from a previous server instance -> emits resync without bumping seq for others.
    const prevInstanceReader = await openStream({ "last-event-id": "999" });
    const prevInstanceFrames = await readSseUntil(prevInstanceReader, (buf) =>
      buf.includes("event: resync\n"),
    );
    expect(prevInstanceFrames).toBe("event: ready\ndata: {}\n\nid: 3\nevent: resync\ndata: {}\n\n");
  } finally {
    for (const controller of controllers) controller.abort();
    await hub.close();
  }
});

test.each<{
  name: string;
  setup: (ctx: {
    emit: (payload: unknown) => void;
    reconnect: () => void;
    userA: string;
    userB: string;
    projectA: string;
    projectB: string;
    res1: string;
    res2: string;
  }) => { userID: string; lastEventId: string };
  expectedKind: "none" | "replay" | "resync";
  expectedReplayResources?: ("res1" | "res2")[];
}>([
  {
    name: "up-to-date reconnect emits nothing beyond ready",
    setup: ({ emit, userA, projectA, res1 }) => {
      emit({ projectId: projectA, scope: "ticket", resourceId: res1, audience: "shared" });
      return { userID: userA, lastEventId: "1" };
    },
    expectedKind: "none",
  },
  {
    name: "recent reconnect replays only missed authorized events (skips other project & developer-only & private)",
    setup: ({ emit, userA, userB, projectA, projectB, res1, res2 }) => {
      // seq 1: contributor userA saw this
      emit({ projectId: projectA, scope: "ticket", resourceId: res1, audience: "shared" });
      // seq 2: unauthorized projectB
      emit({ projectId: projectB, scope: "ticket", resourceId: res2, audience: "shared" });
      // seq 3: developer-only in projectA (userA is product-contributor)
      emit({ projectId: projectA, scope: "conversation", resourceId: res2, audience: "developer" });
      // seq 4: private to userB
      emit({ projectId: projectA, scope: "inbox", resourceId: res2, audience: userB });
      // seq 5: shared in projectA -> authorized for userA
      emit({ projectId: projectA, scope: "review", resourceId: res2, audience: "shared" });
      return { userID: userA, lastEventId: "1" };
    },
    expectedKind: "replay",
    expectedReplayResources: ["res2"],
  },
  {
    name: "multi-user reconnect with only other users' events emits nothing and avoids resync storm",
    setup: ({ emit, userA, projectA, projectB, res1, res2 }) => {
      emit({ projectId: projectA, scope: "ticket", resourceId: res1, audience: "shared" });
      for (let i = 0; i < 40; i++) {
        emit({ projectId: projectB, scope: "ticket", resourceId: res2, audience: "shared" });
      }
      return { userID: userA, lastEventId: "1" };
    },
    expectedKind: "none",
  },
  {
    name: "boundary Last-Event-ID at exact 256-event window edge replays without resync",
    setup: ({ emit, userA, projectA, projectB, res1, res2 }) => {
      // seq 1: baseline
      emit({ projectId: projectA, scope: "ticket", resourceId: res1, audience: "shared" });
      // seq 2..256: 255 events on projectB
      for (let i = 0; i < 255; i++) {
        emit({ projectId: projectB, scope: "ticket", resourceId: res1, audience: "shared" });
      }
      // seq 257: 1 authorized event on projectA -> ring holds seq 2..257 (256 entries)
      emit({ projectId: projectA, scope: "review", resourceId: res2, audience: "shared" });
      return { userID: userA, lastEventId: "1" };
    },
    expectedKind: "replay",
    expectedReplayResources: ["res2"],
  },
  {
    name: "evicted Last-Event-ID older than 256-event window emits resync",
    setup: ({ emit, userA, projectA, projectB, res1 }) => {
      emit({ projectId: projectA, scope: "ticket", resourceId: res1, audience: "shared" });
      // 257 subsequent events push seq 2 out of the 256-event ring buffer (holds seq 3..258)
      for (let i = 0; i < 257; i++) {
        emit({ projectId: projectB, scope: "ticket", resourceId: res1, audience: "shared" });
      }
      return { userID: userA, lastEventId: "1" };
    },
    expectedKind: "resync",
  },
  {
    name: "invalid non-numeric Last-Event-ID emits resync",
    setup: ({ emit, userA, projectA, res1 }) => {
      emit({ projectId: projectA, scope: "ticket", resourceId: res1, audience: "shared" });
      return { userID: userA, lastEventId: "not-a-number" };
    },
    expectedKind: "resync",
  },
  {
    name: "Last-Event-ID older than PG LISTEN reconnect barrier emits resync",
    setup: ({ emit, reconnect, userA, projectA, res1 }) => {
      emit({ projectId: projectA, scope: "ticket", resourceId: res1, audience: "shared" });
      reconnect();
      emit({ projectId: projectA, scope: "review", resourceId: res1, audience: "shared" });
      return { userID: userA, lastEventId: "1" };
    },
    expectedKind: "resync",
  },
])(
  "read invalidation hub SSE reconnect: $name",
  async ({ setup, expectedKind, expectedReplayResources }) => {
    const fake = createFakeListenDatabase();
    const userA = crypto.randomUUID();
    const userB = crypto.randomUUID();
    const projectA = crypto.randomUUID();
    const projectB = crypto.randomUUID();
    const res1 = crypto.randomUUID();
    const res2 = crypto.randomUUID();
    const resourceByAlias: Record<"res1" | "res2", string> = { res1, res2 };

    const hub = createReadInvalidationHub(fake.database, {
      coalesceMs: 0,
      async loadAuthority(userID) {
        if (userID === userA) {
          return {
            active: true,
            systemManager: false,
            projects: new Map([[projectA, "product-contributor"]]),
          };
        }
        return {
          active: true,
          systemManager: false,
          projects: new Map([[projectB, "developer"]]),
        };
      },
    });

    const controller = new AbortController();
    try {
      await hub.start();
      const { userID, lastEventId } = setup({
        emit: fake.emit,
        reconnect: fake.reconnect,
        userA,
        userB,
        projectA,
        projectB,
        res1,
        res2,
      });

      const response = await hub.handleRoute(
        new Request("http://localhost/api/events/invalidation", {
          method: "GET",
          headers: { "last-event-id": lastEventId },
          signal: controller.signal,
        }),
        userID,
      );
      expect(response?.status).toBe(200);
      const reader = response?.body?.getReader();
      if (!reader) throw new Error("Expected SSE reader");

      // All initial reconnect frames (ready + replay/resync) are enqueued synchronously in start().
      const frames = await readSseUntil(
        reader,
        (buf) =>
          expectedKind === "resync"
            ? buf.includes("event: resync\n")
            : expectedKind === "replay"
              ? buf.includes("event: invalidate\n")
              : false,
        expectedKind === "none" ? 25 : 200,
      );

      expect(frames).toContain("event: ready\ndata: {}\n\n");
      if (expectedKind === "none") {
        expect(frames).toBe("event: ready\ndata: {}\n\n");
      } else if (expectedKind === "resync") {
        expect(frames).toContain("event: resync\ndata: {}\n\n");
        expect(frames).not.toContain("event: invalidate\n");
      } else {
        expect(frames).not.toContain("event: resync\n");
        const invalidateMatches = [...frames.matchAll(/event: invalidate\ndata: ([^\n]+)\n/g)].map(
          (m) => JSON.parse(m[1] ?? "{}") as ReadInvalidationEvent,
        );
        expect(invalidateMatches.map((item) => item.resourceId)).toEqual(
          (expectedReplayResources ?? []).map((alias) => resourceByAlias[alias]),
        );
      }
    } finally {
      controller.abort();
      await hub.close();
    }
  },
);

test.each([
  { base: 500, random: 0, expectedDelay: 375, expectedNext: 1_000 },
  { base: 500, random: 0.5, expectedDelay: 500, expectedNext: 1_000 },
  { base: 500, random: 1, expectedDelay: 625, expectedNext: 1_000 },
  { base: 4_000, random: 0.5, expectedDelay: 4_000, expectedNext: 8_000 },
  { base: 8_000, random: 0.5, expectedDelay: 8_000, expectedNext: 15_000 },
  { base: 15_000, random: 1, expectedDelay: 15_000, expectedNext: 15_000 },
])(
  "nextReconnectDelayMs doubles base $base with jitter (r=$random) capped at 15s",
  ({ base, random, expectedDelay, expectedNext }) => {
    expect(nextReconnectDelayMs(base, () => random)).toEqual({
      delayMs: expectedDelay,
      nextBaseMs: expectedNext,
    });
  },
);

test("read invalidation hub supports planning & projects scopes, removed-member projects notification, and closes disabled subscribers", async () => {
  const fake = createFakeListenDatabase();
  const member = crypto.randomUUID();
  const removedUser = crypto.randomUUID();
  const projectA = crypto.randomUUID();
  const boardId = crypto.randomUUID();

  let removedUserActive = true;
  const hub = createReadInvalidationHub(fake.database, {
    coalesceMs: 0,
    async loadAuthority(userID) {
      if (userID === member) {
        return {
          active: true,
          systemManager: false,
          projects: new Map([[projectA, "developer"]]),
        };
      }
      return {
        active: removedUserActive,
        systemManager: false,
        projects: new Map(),
      };
    },
  });

  const memberEvents: ReadInvalidationEvent[] = [];
  const removedEvents: ReadInvalidationEvent[] = [];
  const controller = new AbortController();

  try {
    const unsubMember = await hub.subscribe(member, (e) => memberEvents.push(e));
    const unsubRemoved = await hub.subscribe(removedUser, (e) => removedEvents.push(e));

    // Also open an SSE stream for removedUser to verify clean closure when deactivated.
    const sseResponse = await hub.handleRoute(
      new Request("http://localhost/api/events/invalidation", {
        method: "GET",
        signal: controller.signal,
      }),
      removedUser,
    );
    expect(sseResponse?.status).toBe(200);
    const reader = sseResponse?.body?.getReader();
    if (!reader) throw new Error("Expected SSE reader");
    expect(await readSseUntil(reader, (buf) => buf.includes("event: ready\n"))).toContain(
      "event: ready\n",
    );

    // 1. Shared planning event reaches member only, not removedUser.
    fake.emit({
      projectId: projectA,
      scope: "planning",
      resourceId: boardId,
      audience: "shared",
    });
    await Bun.sleep(10);
    expect(memberEvents).toEqual([{ projectId: projectA, scope: "planning", resourceId: boardId }]);
    expect(removedEvents).toEqual([]);

    // 2. Non-projects user-targeted event for a removed project is still denied.
    fake.emit({
      projectId: projectA,
      scope: "planning",
      resourceId: boardId,
      audience: removedUser,
    });
    await Bun.sleep(10);
    expect(removedEvents).toEqual([]);

    // 3. Projects user-targeted event delivers to removedUser even though they are no longer a member.
    fake.emit({
      projectId: projectA,
      scope: "projects",
      resourceId: projectA,
      audience: removedUser,
    });
    await Bun.sleep(10);
    expect(removedEvents).toEqual([
      { projectId: projectA, scope: "projects", resourceId: projectA },
    ]);

    // 4. System-scoped shared projects event reaches active subscribers.
    fake.emit({
      projectId: SYSTEM_SCOPE_PROJECT_ID,
      scope: "projects",
      resourceId: projectA,
      audience: "shared",
    });
    await Bun.sleep(10);
    expect(memberEvents).toHaveLength(2);
    expect(removedEvents).toHaveLength(2);

    // 5. Deactivating account cleanly closes active SSE stream and blocks further projects notifications.
    removedUserActive = false;
    fake.emit({ kind: "auth", userId: removedUser });
    let closed = false;
    const closeDeadline = Date.now() + 300;
    while (Date.now() < closeDeadline) {
      const next = await Promise.race([
        reader.read(),
        Bun.sleep(Math.max(1, closeDeadline - Date.now())).then(() => null),
      ]);
      if (next === null) break;
      if (next.done) {
        closed = true;
        break;
      }
    }
    expect(closed).toBe(true);

    fake.emit({
      projectId: projectA,
      scope: "projects",
      resourceId: projectA,
      audience: removedUser,
    });
    await Bun.sleep(10);
    expect(removedEvents).toHaveLength(2);

    unsubMember();
    unsubRemoved();
  } finally {
    controller.abort();
    await hub.close();
  }
});

const projectOne = "11111111-1111-4111-8111-111111111111";
const projectTwo = "22222222-2222-4222-8222-222222222222";
const resourceOne = "33333333-3333-4333-8333-333333333333";

test.each<{
  name: string;
  current: ReadScope | "inbox" | null;
  payload: { projectId: string; scope: string; resourceId: string };
  expected: boolean;
}>([
  {
    name: "projects scope matches system-scoped projects payload",
    current: {
      projectId: SYSTEM_SCOPE_PROJECT_ID,
      scope: "projects",
      resourceId: SYSTEM_SCOPE_PROJECT_ID,
    },
    payload: {
      projectId: SYSTEM_SCOPE_PROJECT_ID,
      scope: "projects",
      resourceId: projectOne,
    },
    expected: true,
  },
  {
    name: "projects scope matches project-specific membership projects payload",
    current: {
      projectId: SYSTEM_SCOPE_PROJECT_ID,
      scope: "projects",
      resourceId: SYSTEM_SCOPE_PROJECT_ID,
    },
    payload: { projectId: projectOne, scope: "projects", resourceId: projectOne },
    expected: true,
  },
  {
    name: "projects scope ignores planning payload",
    current: {
      projectId: SYSTEM_SCOPE_PROJECT_ID,
      scope: "projects",
      resourceId: SYSTEM_SCOPE_PROJECT_ID,
    },
    payload: { projectId: projectOne, scope: "planning", resourceId: projectOne },
    expected: false,
  },
  {
    name: "planning scope matches exact projectId and resourceId",
    current: { projectId: projectOne, scope: "planning", resourceId: resourceOne },
    payload: { projectId: projectOne, scope: "planning", resourceId: resourceOne },
    expected: true,
  },
  {
    name: "planning scope rejects different projectId",
    current: { projectId: projectOne, scope: "planning", resourceId: resourceOne },
    payload: { projectId: projectTwo, scope: "planning", resourceId: resourceOne },
    expected: false,
  },
  {
    name: "sources scope matches system-scoped sources payload",
    current: { projectId: projectOne, scope: "sources", resourceId: projectOne },
    payload: {
      projectId: SYSTEM_SCOPE_PROJECT_ID,
      scope: "sources",
      resourceId: SYSTEM_SCOPE_PROJECT_ID,
    },
    expected: true,
  },
  {
    name: "sources scope matches project-specific sources payload",
    current: { projectId: projectOne, scope: "sources", resourceId: projectOne },
    payload: { projectId: projectOne, scope: "sources", resourceId: projectOne },
    expected: true,
  },
])("matchesSource: $name", ({ current, payload, expected }) => {
  expect(matchesSource(current, payload)).toBe(expected);
});

type FakeIDBRequest<T = unknown> = {
  result?: T;
  onsuccess?: () => void;
};

type FakeIDBOpenRequest = {
  result?: unknown;
  onupgradeneeded?: () => void;
  onsuccess?: () => void;
};

type FakeIDBTransaction = {
  oncomplete?: () => void;
  objectStore?: () => unknown;
};

function createFakeIndexedDB(options: { failOpen?: boolean; failTx?: boolean } = {}) {
  const stores = new Map<string, Map<string, unknown>>();
  const makeRequest = <T>(executor: (req: FakeIDBRequest<T>) => void) => {
    const req: FakeIDBRequest<T> = {};
    queueMicrotask(() => executor(req));
    return req as unknown as IDBRequest<T>;
  };

  const factory = {
    open(_name: string, _version?: number) {
      if (options.failOpen) throw new Error("SecurityError: IndexedDB disabled");
      const openReq: FakeIDBOpenRequest = {};
      const db = {
        objectStoreNames: {
          contains: (storeName: string) => stores.has(storeName),
        },
        createObjectStore(storeName: string) {
          if (!stores.has(storeName)) stores.set(storeName, new Map());
          return {};
        },
        close() {},
        transaction(storeName: string, _mode: IDBTransactionMode) {
          if (options.failTx) throw new Error("QuotaExceededError");
          const map = stores.get(storeName) ?? new Map<string, unknown>();
          stores.set(storeName, map);
          const tx: FakeIDBTransaction = {};
          let pendingOps = 0;
          let scheduled = false;
          const finishCheck = () => {
            if (scheduled) return;
            scheduled = true;
            queueMicrotask(() => {
              scheduled = false;
              if (pendingOps === 0) tx.oncomplete?.();
            });
          };
          const store = {
            get(key: string) {
              pendingOps += 1;
              return makeRequest((req) => {
                req.result = map.get(key);
                req.onsuccess?.();
                pendingOps -= 1;
                finishCheck();
              });
            },
            put(value: { storageKey: string }) {
              pendingOps += 1;
              return makeRequest((req) => {
                map.set(value.storageKey, structuredClone(value));
                req.onsuccess?.();
                pendingOps -= 1;
                finishCheck();
              });
            },
            delete(key: string) {
              pendingOps += 1;
              return makeRequest((req) => {
                map.delete(key);
                req.onsuccess?.();
                pendingOps -= 1;
                finishCheck();
              });
            },
            openCursor() {
              pendingOps += 1;
              const req: FakeIDBRequest = {};
              const entries = [...map.entries()];
              let index = 0;
              const emit = () => {
                if (index >= entries.length) {
                  req.result = null;
                  req.onsuccess?.();
                  pendingOps -= 1;
                  finishCheck();
                  return;
                }
                const [key, value] = entries[index++] ?? [];
                req.result = {
                  key,
                  value,
                  delete() {
                    if (key !== undefined) map.delete(key);
                  },
                  continue() {
                    queueMicrotask(emit);
                  },
                };
                req.onsuccess?.();
              };
              queueMicrotask(emit);
              return req as unknown as IDBRequest<IDBCursorWithValue | null>;
            },
          };
          tx.objectStore = () => store;
          return tx as unknown as IDBTransaction;
        },
      };
      queueMicrotask(() => {
        openReq.result = db;
        openReq.onupgradeneeded?.();
        openReq.onsuccess?.();
      });
      return openReq as unknown as IDBOpenDBRequest;
    },
  } as unknown as IDBFactory;

  return { factory, stores };
}

test("createPlanningLocalCache degrades gracefully when IndexedDB is unavailable or fails", async () => {
  const noopCache = createPlanningLocalCache(
    { userId: "u1", cacheScope: "epoch-1", schemaVersion: "v1" },
    null,
  );
  await noopCache.write("projects", [{ id: "p1" }]);
  expect(await noopCache.read("projects")).toBeUndefined();
  await noopCache.remove("projects");
  await noopCache.clearScope();

  const openFail = createPlanningLocalCache(
    { userId: "u1", cacheScope: "epoch-1", schemaVersion: "v1" },
    createFakeIndexedDB({ failOpen: true }).factory,
  );
  await openFail.write("projects", [{ id: "p1" }]);
  expect(await openFail.read("projects")).toBeUndefined();

  const txFail = createPlanningLocalCache(
    { userId: "u1", cacheScope: "epoch-1", schemaVersion: "v1" },
    createFakeIndexedDB({ failTx: true }).factory,
  );
  await txFail.write("projects", [{ id: "p1" }]);
  expect(await txFail.read("projects")).toBeUndefined();
  await txFail.remove("projects");
  await txFail.clearScope();
});

test.each([
  {
    label: "different userId",
    other: { userId: "user-b", cacheScope: "epoch-1", schemaVersion: "v1" },
  },
  {
    label: "different cacheScope (backup restore epoch)",
    other: { userId: "user-a", cacheScope: "epoch-2", schemaVersion: "v1" },
  },
  {
    label: "different schemaVersion",
    other: { userId: "user-a", cacheScope: "epoch-1", schemaVersion: "v2" },
  },
])(
  "createPlanningLocalCache isolates snapshots across $label and evicts stale scopes on write",
  async ({ other }) => {
    const fake = createFakeIndexedDB();
    const cacheA = createPlanningLocalCache(
      { userId: "user-a", cacheScope: "epoch-1", schemaVersion: "v1" },
      fake.factory,
    );
    const cacheB = createPlanningLocalCache(other, fake.factory);

    await cacheA.write("projects", [{ id: "p1" }]);
    await cacheA.write("board:p1", { tickets: ["t1"] });

    // Strict read isolation across scopes without colliding or leaking.
    expect(await cacheA.read("projects")).toEqual([{ id: "p1" }]);
    expect(await cacheB.read("projects")).toBeUndefined();
    expect(await cacheB.read("board:p1")).toBeUndefined();

    // First write from new scope stores its own data and evicts stale entries from old scope.
    await cacheB.write("projects", [{ id: "p2" }]);
    expect(await cacheB.read("projects")).toEqual([{ id: "p2" }]);
    expect(await cacheA.read("projects")).toBeUndefined();
    expect(await cacheA.read("board:p1")).toBeUndefined();

    // remove() and clearScope() only remove targeted entries cleanly.
    await cacheB.write("knowledge-outline:p2", { pages: 3 });
    await cacheB.remove("projects");
    expect(await cacheB.read("projects")).toBeUndefined();
    expect(await cacheB.read("knowledge-outline:p2")).toEqual({ pages: 3 });

    await cacheB.clearScope();
    expect(await cacheB.read("knowledge-outline:p2")).toBeUndefined();
  },
);

test("PlanningProvider hydrates scoped IDB cache, isolates optimistic background/board/knowledge mutations with rollback, and clears on 401", async () => {
  const planningStorePath = new URL("./planning-state.tsx", import.meta.url).pathname;
  const cachePath = new URL("./planning-cache-idb.ts", import.meta.url).pathname;
  const commandErrorPath = new URL("../../shared/command-error.ts", import.meta.url).pathname;
  const child = Bun.spawn(
    [
      process.execPath,
      "--conditions=browser",
      "--no-env-file",
      "-e",
      `
      import assert from "node:assert/strict";
      import { createRoot, createSignal, flush, untrack } from "solid-js";
      import { PlanningProvider, usePlanning } from ${JSON.stringify(planningStorePath)};
      import { createPlanningLocalCache } from ${JSON.stringify(cachePath)};
      import { CommandError } from ${JSON.stringify(commandErrorPath)};

      const USER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
      const PROJ_A = "11111111-1111-4111-8111-111111111111";
      const PROJ_B = "22222222-2222-4222-8222-222222222222";
      const T1 = "33333333-3333-4333-8333-333333333333";
      const T2 = "44444444-4444-4444-8444-444444444444";
      const EPIC_1 = "55555555-5555-4555-8555-555555555555";
      const PAGE_1 = "66666666-6666-4666-8666-666666666666";
      const PAGE_2 = "77777777-7777-4777-8777-777777777777";

      const makeProject = (id, slug, bg) => ({
        id, slug, name: slug, repositoryUrl: "https://forge.test/o/" + slug + ".git",
        defaultBranch: "main", actorTemplatePath: ".kabiro/actor-template.json",
        createdAt: 1000, updatedAt: 1000, desktopBackgroundKey: bg,
      });
      const makeTicket = (id, projectId, state = "inbox", version = 1) => ({
        id, projectId, title: "Ticket " + id.slice(0, 4), description: "", state, version,
        createdBy: USER, createdAt: 1000, updatedAt: 1000, epicId: null, trashedAt: null,
        trashStopPending: false, trashError: null, convertedToEpicId: null,
        responsibleUserId: null, requirementApprovalId: null, approvedRequirementRevisionId: null,
        approvedTechnicalDesignRevisionId: null, requirementApprovedBy: null,
        requirementApprovedAt: null, approvedMonitoringIncidentId: null, approvedMonitoringPolicyId: null,
      });
      const makePage = (id, sortOrder, icon = "knowledge") => ({
        id, projectId: PROJ_A, slug: "p-" + sortOrder, title: "Page " + sortOrder, state: "active",
        version: 1, currentRevisionId: null, createdAt: 1000, updatedAt: 1000,
        parentId: null, sortOrder, icon, metadataVersion: 1,
      });

      const memCache = new Map();
      const cache = {
        async read(key) { return memCache.has(key) ? structuredClone(memCache.get(key)) : undefined; },
        async write(key, value) { memCache.set(key, structuredClone(value)); },
        async remove(key) { memCache.delete(key); },
        async clearScope() { memCache.clear(); },
      };

      const projectA = makeProject(PROJ_A, "coastal-studio", "seaport-at-sunrise");
      const projectB = makeProject(PROJ_B, "harvest-studio", "the-harvesters");
      await cache.write("projects", { projects: [projectA, projectB], memberships: [] });

      const projectsGate = Promise.withResolvers();
      const bgGate = Promise.withResolvers();
      const bgFailGate = Promise.withResolvers();
      let bgCalls = 0;
      let failMove = false;
      let failIcon = false;
      let force401 = false;

      const transport = {
        listProjects: () => force401 ? Promise.reject(new CommandError("unauthenticated", "Expired")) : projectsGate.promise,
        getProjectBoard: async () => ({
          activeTickets: [makeTicket(T1, PROJ_A, "inbox", 1), makeTicket(T2, PROJ_A, "ready", 1)],
          historyTickets: [], prerequisiteTickets: [], epics: [], dependencies: [],
        }),
        listTrashTickets: async () => ({ tickets: [] }),
        findTickets: async () => ({ tickets: [] }),
        listKnowledgeOutline: async () => ({ pages: [makePage(PAGE_1, 0), makePage(PAGE_2, 1, "home")] }),
        getKnowledgePage: async (_p, id) => id === PAGE_1 ? { ...makePage(PAGE_1, 0), currentRevision: { id: "88888888-8888-4888-8888-888888888888", pageId: PAGE_1, ordinal: 1, title: "Page 0", body: "# P0", createdAt: 1000 } } : null,
        setProjectBackground: () => (++bgCalls === 1 ? bgGate.promise : bgFailGate.promise),
        createTicket: async (i) => makeTicket(i.id, i.projectId, i.state ?? "inbox", 1),
        moveTicket: async (i) => {
          if (failMove) throw new CommandError("conflict", "Ticket version conflict");
          return makeTicket(i.ticketId, i.projectId, i.state, i.expectedVersion + 1);
        },
        assignTicketEpic: async (i) => ({ ...makeTicket(i.ticketId, i.projectId, "inbox", i.expectedVersion + 1), epicId: i.epicId }),
        createEpic: async (i) => ({ id: i.id, projectId: i.projectId, parentId: i.parentId ?? null, title: i.title, description: i.description ?? "", version: 1, createdBy: USER, createdAt: 1000, updatedAt: 1000 }),
        updateEpic: async (i) => ({ id: i.epicId, projectId: i.projectId, parentId: i.parentId ?? null, title: i.title ?? "E", description: i.description ?? "", version: i.expectedVersion + 1, createdBy: USER, createdAt: 1000, updatedAt: 1000 }),
        addTicketDependency: async (i) => ({ dependency: { projectId: i.projectId, ticketId: i.ticketId, prerequisiteId: i.prerequisiteId, createdBy: USER, createdAt: 2000 }, version: i.expectedVersion + 1 }),
        removeTicketDependency: async (i) => ({ ticketId: i.ticketId, prerequisiteId: i.prerequisiteId, version: i.expectedVersion + 1 }),
        moveKnowledgePage: async (i) => ({ pageId: i.pageId, parentId: i.parentId, metadataVersion: i.expectedMetadataVersion + 1 }),
        setKnowledgePageIcon: async (i) => {
          if (failIcon) throw new CommandError("conflict", "Wiki page changed");
          return { pageId: i.pageId, icon: i.icon, metadataVersion: i.expectedMetadataVersion + 1 };
        },
      };

      let ctx;
      const dispose = createRoot((end) => {
        const provided = PlanningProvider({
          userId: USER,
          cacheScope: "a".repeat(64),
          systemManager: true,
          transport,
          cache,
          get children() {
            const client = usePlanning();
            const [projectId] = createSignal(PROJ_A);
            const { projects } = client.useProjects();
            const board = client.useBoard(() => ({ projectId: projectId(), activeLimit: 201, historyLimit: 51 }));
            const outline = client.useKnowledgeOutline(() => projectId());
            const page = client.useKnowledgePage(() => ({ projectId: projectId(), pageId: PAGE_1 }));
            ctx = { client, projects, board, outline, page };
            return null;
          },
        });
        if (typeof provided === "function") provided();
        return end;
      });
      flush();

      try {
        // 1. IDB hydration paints immediately with completeness "unknown".
        await Bun.sleep(15);
        flush();
        assert.deepEqual(untrack(ctx.projects.data)?.map((p) => p.id), [PROJ_A, PROJ_B]);
        assert.equal(untrack(ctx.projects.completeness), "unknown");

        // 2. Server confirmation flips completeness to "complete".
        projectsGate.resolve({ projects: [projectA, projectB], memberships: [] });
        await Bun.sleep(15);
        flush();
        assert.equal(untrack(ctx.projects.completeness), "complete");
        assert.equal(untrack(ctx.board.tickets.completeness), "complete");

        // 3. Optimistic background save on A isolates B, persists on confirm, rolls back on error.
        const heldBg = ctx.client.mutate.projects.setBackground({ projectId: PROJ_A, desktopBackgroundKey: "grand-canal-venice" });
        flush();
        assert.equal(untrack(ctx.projects.data)?.find((p) => p.id === PROJ_A)?.desktopBackgroundKey, "grand-canal-venice");
        assert.equal(untrack(ctx.projects.data)?.find((p) => p.id === PROJ_B)?.desktopBackgroundKey, "the-harvesters");
        bgGate.resolve({ ...projectA, desktopBackgroundKey: "grand-canal-venice", updatedAt: 2000 });
        await heldBg.server;
        flush();
        assert.equal(untrack(ctx.projects.data)?.find((p) => p.id === PROJ_A)?.desktopBackgroundKey, "grand-canal-venice");
        assert.equal(untrack(ctx.projects.data)?.find((p) => p.id === PROJ_B)?.desktopBackgroundKey, "the-harvesters");

        const badBg = ctx.client.mutate.projects.setBackground({ projectId: PROJ_A, desktopBackgroundKey: "keelmen-by-moonlight" });
        flush();
        assert.equal(untrack(ctx.projects.data)?.find((p) => p.id === PROJ_A)?.desktopBackgroundKey, "keelmen-by-moonlight");
        bgFailGate.reject(new Error("Project Manager access required"));
        await assert.rejects(badBg.server, /Project Manager access required/);
        flush();
        assert.equal(untrack(ctx.projects.data)?.find((p) => p.id === PROJ_A)?.desktopBackgroundKey, "grand-canal-venice");

        // 4. Optimistic epic create + assign + move rollback + dependency cycle rejection.
        const epicCreate = ctx.client.mutate.epics.create({ id: EPIC_1, projectId: PROJ_A, title: "Launch", description: "", parentId: null });
        flush();
        assert.deepEqual(untrack(ctx.board.epics.data)?.map((e) => e.id), [EPIC_1]);
        await epicCreate.server;

        const assign = ctx.client.mutate.tickets.assignEpic({ projectId: PROJ_A, ticketId: T1, expectedVersion: 1, epicId: EPIC_1 });
        flush();
        assert.equal(untrack(ctx.board.tickets.data)?.find((t) => t.id === T1)?.epicId, EPIC_1);
        await assign.server;

        failMove = true;
        const badMove = ctx.client.mutate.tickets.move({ projectId: PROJ_A, ticketId: T1, expectedVersion: 2, state: "ready" });
        flush();
        assert.equal(untrack(ctx.board.tickets.data)?.find((t) => t.id === T1)?.state, "ready");
        await assert.rejects(badMove.server, /Ticket version conflict/);
        flush();
        assert.equal(untrack(ctx.board.tickets.data)?.find((t) => t.id === T1)?.state, "inbox");
        failMove = false;

        const depAdd = ctx.client.mutate.dependencies.add({ projectId: PROJ_A, ticketId: T1, prerequisiteId: T2, expectedVersion: 2 });
        flush();
        assert.equal(untrack(ctx.board.dependencies.data)?.length, 1);
        await depAdd.server;
        const cyclic = ctx.client.mutate.dependencies.add({ projectId: PROJ_A, ticketId: T2, prerequisiteId: T1, expectedVersion: 1 });
        await assert.rejects(cyclic.client, /cycle/);

        // 5. Optimistic knowledge icon update & rollback on outline + open page.
        failIcon = true;
        const badIcon = ctx.client.mutate.knowledge.setIcon({ projectId: PROJ_A, pageId: PAGE_1, expectedMetadataVersion: 1, icon: "settings" });
        flush();
        assert.equal(untrack(ctx.outline.data)?.find((p) => p.id === PAGE_1)?.icon, "settings");
        assert.equal(untrack(ctx.page.data)?.icon, "settings");
        await assert.rejects(badIcon.server, /Wiki page changed/);
        flush();
        assert.equal(untrack(ctx.outline.data)?.find((p) => p.id === PAGE_1)?.icon, "knowledge");
        assert.equal(untrack(ctx.page.data)?.icon, "knowledge");

        // 6. 401 unauthenticated clears in-memory stores immediately.
        force401 = true;
        ctx.projects.retry();
        await Bun.sleep(15);
        flush();
        assert.equal(untrack(ctx.projects.data), undefined);
        assert.equal(untrack(ctx.board.tickets.data), undefined);
        assert.equal(untrack(ctx.projects.completeness), "unknown");
      } finally {
        dispose();
      }
      `,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const [status, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  expect(stderr).toBe("");
  expect(status).toBe(0);
});

test("createLiveQuery handles abort-on-scope-change, error formatting, mutate, and reload", async () => {
  const readsPath = new URL("./reads.tsx", import.meta.url).pathname;
  const child = Bun.spawn(
    [
      process.execPath,
      "--conditions=browser",
      "--no-env-file",
      "-e",
      `
      import assert from "node:assert/strict";
      import { createRenderEffect, createRoot, createSignal, flush, untrack } from "solid-js";
      import { createLiveQuery } from ${JSON.stringify(readsPath)};

      const gates = new Map();
      const signals = [];
      let callCount = 0;
      let nextMode = "gate";

      let query;
      let setScope;
      const dispose = createRoot((end) => {
        const [scope, updateScope] = createSignal("scope-a");
        setScope = updateScope;
        query = createLiveQuery({
          scope,
          readSource: (id) => ({ projectId: id, scope: "inputs", resourceId: id }),
          fetch: async (id, signal) => {
            const idx = ++callCount;
            signals.push({ id, signal });
            if (nextMode === "error") throw new Error("Boom");
            if (nextMode === "non-error") throw "weird";
            if (nextMode === "direct") return { id, n: idx };
            const gate = Promise.withResolvers();
            gates.set(id + ":" + idx, gate);
            return await gate.promise;
          },
          fallbackError: "Fallback failure.",
        });
        return end;
      });
      flush();

      try {
        // 1. Scope change aborts in-flight request and ignores its late result.
        assert.equal(untrack(query.loading), true);
        assert.equal(signals.length, 1);
        assert.equal(signals[0].signal.aborted, false);

        setScope("scope-b");
        flush();
        assert.equal(signals[0].signal.aborted, true);
        assert.equal(signals.length, 2);
        assert.equal(signals[1].id, "scope-b");

        gates.get("scope-a:1").resolve({ id: "scope-a", n: 1 });
        await Bun.sleep(5);
        flush();
        assert.equal(untrack(query.data), undefined);
        assert.equal(untrack(query.loading), true);

        gates.get("scope-b:2").resolve({ id: "scope-b", n: 2 });
        await Bun.sleep(5);
        flush();
        assert.deepEqual(untrack(query.data), { id: "scope-b", n: 2 });
        assert.equal(untrack(query.loading), false);
        assert.equal(untrack(query.error), "");

        // 2. Error handling uses Error message or fallbackError, and clears on reload.
        nextMode = "error";
        await query.reload();
        flush();
        assert.equal(untrack(query.error), "Boom");

        nextMode = "non-error";
        await query.reload();
        flush();
        assert.equal(untrack(query.error), "Fallback failure.");

        nextMode = "direct";
        await query.reload();
        flush();
        assert.equal(untrack(query.error), "");
        assert.deepEqual(untrack(query.data), { id: "scope-b", n: 5 });

        // 3. mutate() updates data immediately and aborts any in-flight read.
        nextMode = "gate";
        const pending = query.reload();
        assert.equal(signals.at(-1).signal.aborted, false);
        query.mutate({ id: "scope-b", n: 99 });
        flush();
        assert.equal(signals.at(-1).signal.aborted, true);
        assert.deepEqual(untrack(query.data), { id: "scope-b", n: 99 });
        assert.equal(untrack(query.loading), false);
        gates.get("scope-b:6").resolve({ id: "scope-b", n: 6 });
        await pending;
        flush();
        assert.deepEqual(untrack(query.data), { id: "scope-b", n: 99 });

        // 4. Cleanup aborts any in-flight read.
        void query.reload();
        const lastSignal = signals.at(-1).signal;
        assert.equal(lastSignal.aborted, false);
        dispose();
        assert.equal(lastSignal.aborted, true);

        // 5. Under KabiroReadProvider, changing an object scope that shares the same readSource still fetches once,
        // and equal object scopes do not spuriously refetch.
        globalThis.document = { hidden: false, addEventListener() {}, removeEventListener() {} };
        globalThis.window = { addEventListener() {}, removeEventListener() {} };
        const { KabiroReadProvider } = await import(${JSON.stringify(readsPath)});
        const objectFetches = [];
        let setObjScope;
        let objQuery;
        const disposeProvider = createRoot((end) => {
          const [objScope, updateObjScope] = createSignal({ workspaceID: "ws-1", space: "ide" });
          setObjScope = updateObjScope;
          const provided = KabiroReadProvider({
            get children() {
              objQuery = createLiveQuery({
                scope: objScope,
                readSource: ({ workspaceID }) => ({
                  projectId: "proj-1",
                  scope: "personal-coding",
                  resourceId: workspaceID,
                }),
                fetch: async (target) => {
                  objectFetches.push(target.workspaceID + ":" + target.space);
                  return target.workspaceID + ":" + target.space;
                },
                fallbackError: "failed",
              });
              return null;
            },
          });
          createRenderEffect(
            () => (typeof provided === "function" ? provided() : provided),
            () => {},
          );
          return end;
        });
        flush();
        await Bun.sleep(10);
        flush();
        assert.deepEqual(objectFetches, ["ws-1:ide"]);
        assert.equal(untrack(objQuery.data), "ws-1:ide");

        // Equal object scope must not refetch.
        setObjScope({ workspaceID: "ws-1", space: "ide" });
        flush();
        await Bun.sleep(10);
        assert.deepEqual(objectFetches, ["ws-1:ide"]);

        // Same readSource, different space must refetch once.
        setObjScope({ workspaceID: "ws-1", space: "system" });
        flush();
        await Bun.sleep(10);
        flush();
        assert.deepEqual(objectFetches, ["ws-1:ide", "ws-1:system"]);
        assert.equal(untrack(objQuery.data), "ws-1:system");

        // Different readSource must fetch once via observer without double-fetching.
        setObjScope({ workspaceID: "ws-2", space: "system" });
        flush();
        await Bun.sleep(10);
        flush();
        assert.deepEqual(objectFetches, ["ws-1:ide", "ws-1:system", "ws-2:system"]);
        assert.equal(untrack(objQuery.data), "ws-2:system");
        disposeProvider();
      } finally {
        dispose();
      }
      `,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const [status, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  expect(stderr).toBe("");
  expect(status).toBe(0);
});

test("KabiroReadProvider skips focus/visibility resync while SSE is OPEN, closes CONNECTING streams when hidden, and reconnects on return", async () => {
  const readsPath = new URL("./reads.tsx", import.meta.url).pathname;
  const child = Bun.spawn(
    [
      process.execPath,
      "--conditions=browser",
      "--no-env-file",
      "-e",
      `
      import assert from "node:assert/strict";
      import { createRenderEffect, createRoot, flush, untrack } from "solid-js";

      const windowListeners = new Map();
      const docListeners = new Map();
      const addListener = (map) => (type, fn) => {
        const set = map.get(type) ?? new Set();
        set.add(fn);
        map.set(type, set);
      };
      const removeListener = (map) => (type, fn) => {
        map.get(type)?.delete(fn);
      };
      const dispatch = (map, type) => {
        const event = { type };
        for (const fn of map.get(type) ?? []) fn(event);
      };

      globalThis.window = {
        addEventListener: addListener(windowListeners),
        removeEventListener: removeListener(windowListeners),
      };
      globalThis.document = {
        hidden: false,
        documentElement: { lang: "", dataset: {} },
        addEventListener: addListener(docListeners),
        removeEventListener: removeListener(docListeners),
      };
      Object.defineProperty(globalThis, "navigator", {
        value: { onLine: true },
        configurable: true,
      });

      const instances = [];
      class FakeEventSource {
        static CONNECTING = 0;
        static OPEN = 1;
        static CLOSED = 2;
        readyState = FakeEventSource.CONNECTING;
        closed = false;
        onerror = null;
        listeners = new Map();
        constructor(url) {
          this.url = url;
          instances.push(this);
        }
        addEventListener(type, fn) {
          const set = this.listeners.get(type) ?? new Set();
          set.add(fn);
          this.listeners.set(type, set);
        }
        emit(type, event = {}) {
          for (const fn of this.listeners.get(type) ?? []) fn(event);
        }
        close() {
          this.closed = true;
          this.readyState = FakeEventSource.CLOSED;
        }
      }
      globalThis.EventSource = FakeEventSource;

      const { KabiroReadProvider, observeKabiroRead, useKabiroReadConnection } = await import(
        ${JSON.stringify(readsPath)}
      );

      let reads = 0;
      let connection;
      const dispose = createRoot((end) => {
        const provided = KabiroReadProvider({
          get children() {
            connection = useKabiroReadConnection();
            observeKabiroRead(
              () => ({ projectId: "proj-1", scope: "ticket", resourceId: "ticket-1" }),
              async () => {
                reads++;
              },
            );
            return null;
          },
        });
        createRenderEffect(
          () => (typeof provided === "function" ? provided() : provided),
          () => {},
        );
        return end;
      });
      flush();
      await Bun.sleep(10);

      try {
        assert.equal(instances.length, 1);
        assert.equal(reads, 1);

        // Mark SSE stream OPEN and ready.
        instances[0].readyState = FakeEventSource.OPEN;
        instances[0].emit("ready");
        flush();
        assert.deepEqual(untrack(connection.state), { name: "connected" });
        assert.equal(reads, 1);

        // Focus and visibilitychange must NOT resync or reconnect while stream is OPEN.
        dispatch(windowListeners, "focus");
        dispatch(docListeners, "visibilitychange");
        await Bun.sleep(10);
        assert.equal(reads, 1);
        assert.equal(instances.length, 1);

        // Online still resyncs when visible.
        dispatch(windowListeners, "online");
        await Bun.sleep(10);
        assert.equal(reads, 2);
        assert.equal(instances.length, 1);

        // Hidden tab stream error while CONNECTING must close the EventSource to stop background retries.
        globalThis.document.hidden = true;
        instances[0].readyState = FakeEventSource.CONNECTING;
        instances[0].onerror?.();
        flush();
        assert.equal(instances[0].closed, true);
        assert.equal(instances[0].readyState, FakeEventSource.CLOSED);
        assert.deepEqual(untrack(connection.state), { name: "disconnected", reason: "hidden" });
        assert.equal(untrack(connection.hiddenTabDisconnect), true);

        // Returning to the tab reconnects and resyncs because the stream was closed.
        globalThis.document.hidden = false;
        dispatch(docListeners, "visibilitychange");
        await Bun.sleep(10);
        assert.equal(instances.length, 2);
        assert.equal(reads, 3);
      } finally {
        dispose();
      }
      assert.equal(instances[1].closed, true);
      `,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const [status, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  expect(stderr).toBe("");
  expect(status).toBe(0);
});

test("KabiroReadProvider probes session on CLOSED SSE stream, stops on 401/null session and clears stale cache, and still reconnects on network error", async () => {
  const readsPath = new URL("./reads.tsx", import.meta.url).pathname;
  const child = Bun.spawn(
    [
      process.execPath,
      "--conditions=browser",
      "--no-env-file",
      "-e",
      `
      import assert from "node:assert/strict";
      import { createRenderEffect, createRoot, createSignal, flush, untrack } from "solid-js";

      globalThis.window = { addEventListener() {}, removeEventListener() {} };
      globalThis.document = {
        hidden: false,
        documentElement: { lang: "", dataset: {} },
        addEventListener() {},
        removeEventListener() {},
      };
      Object.defineProperty(globalThis, "navigator", {
        value: { onLine: true },
        configurable: true,
      });

      const instances = [];
      class FakeEventSource {
        static CONNECTING = 0;
        static OPEN = 1;
        static CLOSED = 2;
        readyState = FakeEventSource.CONNECTING;
        closed = false;
        onerror = null;
        listeners = new Map();
        constructor(url) {
          this.url = url;
          instances.push(this);
        }
        addEventListener(type, fn) {
          const set = this.listeners.get(type) ?? new Set();
          set.add(fn);
          this.listeners.set(type, set);
        }
        close() {
          this.closed = true;
          this.readyState = FakeEventSource.CLOSED;
        }
      }
      globalThis.EventSource = FakeEventSource;

      const scheduledTimers = [];
      const realSetTimeout = globalThis.setTimeout;
      const realClearTimeout = globalThis.clearTimeout;
      globalThis.setTimeout = (fn, delay, ...args) => {
        const entry = { fn, delay, cleared: false };
        scheduledTimers.push(entry);
        return entry;
      };
      globalThis.clearTimeout = (handle) => {
        if (handle && typeof handle === "object" && "cleared" in handle) {
          handle.cleared = true;
          return;
        }
        return realClearTimeout(handle);
      };

      const fetchCalls = [];
      let nextFetch = async () => new Response("null", { status: 200 });
      globalThis.fetch = (url, init) => {
        fetchCalls.push({ url, credentials: init?.credentials });
        return nextFetch(url, init);
      };

      const { KabiroReadProvider, createLiveQuery, useKabiroReadConnection } = await import(
        ${JSON.stringify(readsPath)}
      );

      const readCachedValue = (cacheKey) => {
        let initialData;
        const dispose = createRoot((end) => {
          const query = createLiveQuery({
            scope: () => "scope-1",
            readSource: () => null,
            staleCacheKey: () => cacheKey,
            fetch: () => new Promise(() => {}),
            fallbackError: "err",
          });
          initialData = untrack(query.data);
          return end;
        });
        dispose();
        return initialData;
      };

      const mountWithCachedEntry = async (userId, cacheKey, value) => {
        let connection;
        const [uid, setUid] = createSignal(userId);
        const dispose = createRoot((end) => {
          const provided = KabiroReadProvider({
            get userId() {
              return uid();
            },
            get children() {
              connection = useKabiroReadConnection();
              createLiveQuery({
                scope: () => "scope-1",
                readSource: () => ({ projectId: "p1", scope: "inputs", resourceId: "r1" }),
                staleCacheKey: () => cacheKey,
                fetch: async () => value,
                fallbackError: "err",
              });
              return null;
            },
          });
          createRenderEffect(
            () => (typeof provided === "function" ? provided() : provided),
            () => {},
          );
          return end;
        });
        flush();
        await Promise.resolve();
        await Promise.resolve();
        flush();
        return { connection, setUid, dispose };
      };

      // 1. CLOSED SSE stream + 401 session probe -> markNeedsAuth(), no reconnect timer, stale cache cleared.
      {
        scheduledTimers.length = 0;
        fetchCalls.length = 0;
        nextFetch = async () => new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401 });
        const { connection, dispose } = await mountWithCachedEntry("user-a", "secret:a", "alpha-data");
        assert.equal(readCachedValue("secret:a"), "alpha-data");
        const stream = instances.at(-1);
        stream.readyState = FakeEventSource.CLOSED;
        stream.onerror?.();
        await new Promise((resolve) => realSetTimeout(resolve, 15));
        flush();
        assert.deepEqual(fetchCalls, [{ url: "/api/auth/get-session", credentials: "same-origin" }]);
        assert.deepEqual(untrack(connection.state), { name: "needs-auth" });
        assert.equal(scheduledTimers.filter((t) => !t.cleared).length, 0);
        assert.equal(readCachedValue("secret:a"), undefined);
        dispose();
      }

      // 2. CLOSED SSE stream + 200 null session probe -> markNeedsAuth(), no reconnect timer, stale cache cleared.
      {
        scheduledTimers.length = 0;
        fetchCalls.length = 0;
        nextFetch = async () =>
          new Response("null", { status: 200, headers: { "content-type": "application/json" } });
        const { connection, dispose } = await mountWithCachedEntry("user-b", "secret:b", "beta-data");
        assert.equal(readCachedValue("secret:b"), "beta-data");
        const stream = instances.at(-1);
        stream.readyState = FakeEventSource.CLOSED;
        stream.onerror?.();
        await new Promise((resolve) => realSetTimeout(resolve, 15));
        flush();
        assert.deepEqual(untrack(connection.state), { name: "needs-auth" });
        assert.equal(scheduledTimers.filter((t) => !t.cleared).length, 0);
        assert.equal(readCachedValue("secret:b"), undefined);
        dispose();
      }

      // 3. CLOSED SSE stream + transient network failure -> stays in error state and schedules reconnect backoff.
      {
        scheduledTimers.length = 0;
        fetchCalls.length = 0;
        nextFetch = async () => {
          throw new TypeError("Failed to fetch");
        };
        const beforeCount = instances.length;
        const { connection, dispose } = await mountWithCachedEntry("user-c", "secret:c", "gamma-data");
        const stream = instances.at(-1);
        stream.readyState = FakeEventSource.CLOSED;
        stream.onerror?.();
        await new Promise((resolve) => realSetTimeout(resolve, 15));
        flush();
        assert.deepEqual(untrack(connection.state), {
          name: "error",
          reason: "Stream connection interrupted",
        });
        const activeTimers = scheduledTimers.filter((t) => !t.cleared);
        assert.equal(activeTimers.length, 1);
        assert.ok(activeTimers[0].delay >= 375 && activeTimers[0].delay <= 625);
        activeTimers[0].fn();
        assert.equal(instances.length, beforeCount + 2);
        assert.equal(readCachedValue("secret:c"), "gamma-data");
        dispose();
      }

      // 4. Auth identity change clears stale cache immediately.
      {
        const { setUid, dispose } = await mountWithCachedEntry("user-1", "secret:identity", "user-1-data");
        assert.equal(readCachedValue("secret:identity"), "user-1-data");
        setUid("user-2");
        flush();
        assert.equal(readCachedValue("secret:identity"), undefined);
        dispose();
      }
      `,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const [status, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  expect(stderr).toBe("");
  expect(status).toBe(0);
});
