import { expect, test } from "bun:test";
import { createDatabase } from "#db/client";
import { handleZeroMutate, zeroDatabase } from "./http";
import { createInvalidatedRead } from "./invalidated-read";
import {
  createReadInvalidationHub,
  type ReadInvalidationEvent,
  type UserAuthority,
} from "./invalidation-hub";
import { nextReconnectDelayMs } from "./reads";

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

test("Zero retains its schema provider per database and rejects unauthenticated mutations", async () => {
  const first = createDatabase(1);
  const second = createDatabase(1);
  try {
    expect(zeroDatabase(first)).toBe(zeroDatabase(first));
    expect(zeroDatabase(first)).not.toBe(zeroDatabase(second));
    expect(
      (
        await handleZeroMutate(
          new Request("http://localhost/api/zero/mutate", { method: "POST" }),
          first,
          null,
        )
      ).status,
    ).toBe(401);
  } finally {
    await Promise.all([first.client.end(), second.client.end()]);
  }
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

test("read invalidation hub emits monotonic SSE id headers and resyncs stale Last-Event-ID clients", async () => {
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

    // Emit duplicate + distinct notifications in one burst.
    fake.emit({ projectId: projectA, scope: "ticket", resourceId: ticket1, audience: "shared" });
    fake.emit({ projectId: projectA, scope: "ticket", resourceId: ticket1, audience: "shared" });
    fake.emit({ projectId: projectA, scope: "review", resourceId: ticket2, audience: "shared" });

    const frames = await readSseUntil(reader1, (buf) => buf.includes("id: 2\n"));
    expect(frames).toContain(
      `id: 1\nevent: invalidate\ndata: ${JSON.stringify({ projectId: projectA, scope: "ticket", resourceId: ticket1 })}\n\n`,
    );
    expect(frames).toContain(
      `id: 2\nevent: invalidate\ndata: ${JSON.stringify({ projectId: projectA, scope: "review", resourceId: ticket2 })}\n\n`,
    );
    expect(frames).not.toContain("id: 3\n");

    // Current Last-Event-ID matches eventSeq=2 -> no server-side resync.
    const upToDateReader = await openStream({ "last-event-id": "2" });
    const upToDateFrames = await readSseUntil(upToDateReader, (buf) =>
      buf.includes("event: ready\n"),
    );
    expect(upToDateFrames).toBe("event: ready\ndata: {}\n\n");

    // Older Last-Event-ID -> emits resync with monotonic id right after ready.
    const staleReader = await openStream({ "last-event-id": "1" });
    const staleFrames = await readSseUntil(staleReader, (buf) => buf.includes("event: resync\n"));
    expect(staleFrames).toBe("event: ready\ndata: {}\n\nid: 3\nevent: resync\ndata: {}\n\n");

    // Last-Event-ID from a previous server instance -> emits resync right after ready.
    const prevInstanceReader = await openStream({ "last-event-id": "999" });
    const prevInstanceFrames = await readSseUntil(prevInstanceReader, (buf) =>
      buf.includes("event: resync\n"),
    );
    expect(prevInstanceFrames).toBe("event: ready\ndata: {}\n\nid: 4\nevent: resync\ndata: {}\n\n");
  } finally {
    for (const controller of controllers) controller.abort();
    await hub.close();
  }
});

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
