import { expect, test } from "bun:test";
import {
  createReadInvalidationHub,
  type ReadInvalidationEvent,
  SYSTEM_SCOPE_PROJECT_ID,
  type UserAuthority,
} from "../../platform/server/invalidation-hub";
import { createInvalidatedRead } from "./invalidated-read";
import { matchesSource, nextReconnectDelayMs, type ReadScope } from "./reads";

const makeAuthority = (
  projects: ReadonlyArray<readonly [string, "developer" | "product-contributor"]> = [],
  opts: { active?: boolean; systemManager?: boolean } = {},
): UserAuthority => ({
  active: opts.active ?? true,
  systemManager: opts.systemManager ?? false,
  projects: new Map(projects),
});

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
    if (result === null || result.done) break;
    buffer += decoder.decode(result.value, { stream: true });
  }
  return buffer;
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
  const controllers: AbortController[] = [];
  const cleanups: Array<() => void> = [];

  const openStream = async (userID: string, headers?: HeadersInit) => {
    const controller = new AbortController();
    controllers.push(controller);
    const response = await hub.handleRoute(
      new Request("http://localhost/api/events/invalidation", {
        method: "GET",
        ...(headers ? { headers } : {}),
        signal: controller.signal,
      }),
      userID,
    );
    expect(response?.status).toBe(200);
    const reader = response?.body?.getReader();
    if (!reader) throw new Error("Expected readable SSE body");
    return reader;
  };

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
    emit: (payload: unknown) => onNotify?.(JSON.stringify(payload)),
    reconnect: () => onListen?.(),
    openStream,
    subscribe,
    async close() {
      for (const unsub of cleanups.splice(0)) unsub();
      for (const c of controllers.splice(0)) c.abort();
      await hub.close();
    },
  };
}

async function runBrowserScript(code: string) {
  const child = Bun.spawn([process.execPath, "--conditions=browser", "--no-env-file", "-e", code], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [status, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  expect(stderr).toBe("");
  expect(status).toBe(0);
}

const BROWSER_SSE_PRELUDE = `
const windowListeners = new Map();
const docListeners = new Map();
const addListener = (map) => (type, fn) => {
  const set = map.get(type) ?? new Set();
  set.add(fn);
  map.set(type, set);
};
const removeListener = (map) => (type, fn) => { map.get(type)?.delete(fn); };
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
Object.defineProperty(globalThis, "navigator", { value: { onLine: true }, configurable: true });
const instances = [];
class FakeEventSource {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSED = 2;
  readyState = FakeEventSource.CONNECTING;
  closed = false;
  onerror = null;
  listeners = new Map();
  constructor(url) { this.url = url; instances.push(this); }
  addEventListener(type, fn) {
    const set = this.listeners.get(type) ?? new Set();
    set.add(fn);
    this.listeners.set(type, set);
  }
  emit(type, event = {}) { for (const fn of this.listeners.get(type) ?? []) fn(event); }
  close() { this.closed = true; this.readyState = FakeEventSource.CLOSED; }
}
globalThis.EventSource = FakeEventSource;
`;

test("invalidated-read coalesces in-flight refreshes, respects visibility, reports failures once, and aborts on stop", async () => {
  let reads = 0;
  const gate = Promise.withResolvers<void>();
  const obs1 = createInvalidatedRead({
    visible: () => true,
    async read() {
      if (++reads === 1) await gate.promise;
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

test("read invalidation hub delivers user-targeted events in O(1) without checking other users", async () => {
  const [userA, userB, userC, projectA, projectB, ticketId] = Array.from({ length: 6 }, () =>
    crypto.randomUUID(),
  ) as [string, string, string, string, string, string];
  const authA = createTrackedAuthority({ projects: new Map([[projectA, "developer"]]) });
  const authB = createTrackedAuthority({ projects: new Map([[projectB, "developer"]]) });
  const authC = createTrackedAuthority({ projects: new Map([[projectA, "developer"]]) });
  const authorities = new Map<string, UserAuthority>([
    [userA, authA.authority],
    [userB, authB.authority],
    [userC, authC.authority],
  ]);
  const loadCalls: string[] = [];
  const h = createHubHarness((userID) => {
    loadCalls.push(userID);
    const found = authorities.get(userID);
    if (!found) throw new Error(`Unknown user ${userID}`);
    return found;
  });

  const eventsA: ReadInvalidationEvent[] = [];
  const eventsB: ReadInvalidationEvent[] = [];
  const eventsC: ReadInvalidationEvent[] = [];
  let resyncsA = 0;
  try {
    await h.subscribe(
      userA,
      (e) => eventsA.push(e),
      () => void resyncsA++,
    );
    await h.subscribe(userB, (e) => eventsB.push(e));
    await h.subscribe(userC, (e) => eventsC.push(e));

    authB.reset();
    authC.reset();
    loadCalls.length = 0;

    h.emit({ projectId: projectA, scope: "inbox", resourceId: ticketId, audience: userA });
    await Bun.sleep(10);
    expect(eventsA).toEqual([{ projectId: projectA, scope: "inbox", resourceId: ticketId }]);
    expect(eventsB).toEqual([]);
    expect(eventsC).toEqual([]);
    expect(authB.checks).toBe(0);
    expect(authC.checks).toBe(0);

    // After PG LISTEN reconnect clears authority cache, user-targeted delivery only reloads target user.
    h.reconnect();
    await Bun.sleep(10);
    expect(resyncsA).toBe(1);
    loadCalls.length = 0;

    h.emit({ projectId: projectA, scope: "conversation", resourceId: projectA, audience: userA });
    await Bun.sleep(10);
    expect(loadCalls).toEqual([userA]);
    expect(eventsA).toHaveLength(2);
    expect(eventsB).toEqual([]);
    expect(eventsC).toEqual([]);
  } finally {
    await h.close();
  }
});

test("read invalidation hub routes project-scoped notifications via project and system-manager indexes", async () => {
  const [memberA, contributorA, outsiderB, sysAdmin, adminMember, projectA, projectB, ticketId] =
    Array.from({ length: 8 }, () => crypto.randomUUID()) as [
      string,
      string,
      string,
      string,
      string,
      string,
      string,
      string,
    ];
  let outsiderTracked = createTrackedAuthority({ projects: new Map([[projectB, "developer"]]) });
  const authorities = new Map<string, () => UserAuthority>([
    [memberA, () => makeAuthority([[projectA, "developer"]])],
    [contributorA, () => makeAuthority([[projectA, "product-contributor"]])],
    [outsiderB, () => outsiderTracked.authority],
    [sysAdmin, () => makeAuthority([], { systemManager: true })],
    [adminMember, () => makeAuthority([[projectA, "developer"]], { systemManager: true })],
  ]);
  const h = createHubHarness((userID) => {
    const factory = authorities.get(userID);
    if (!factory) throw new Error(`Unknown user ${userID}`);
    return factory();
  });

  const buckets = {
    member: [] as ReadInvalidationEvent[],
    contributor: [] as ReadInvalidationEvent[],
    outsider: [] as ReadInvalidationEvent[],
    sysAdmin: [] as ReadInvalidationEvent[],
    adminMember: [] as ReadInvalidationEvent[],
  };
  try {
    await Promise.all([
      h.subscribe(memberA, (e) => buckets.member.push(e)),
      h.subscribe(contributorA, (e) => buckets.contributor.push(e)),
      h.subscribe(outsiderB, (e) => buckets.outsider.push(e)),
      h.subscribe(sysAdmin, (e) => buckets.sysAdmin.push(e)),
      h.subscribe(adminMember, (e) => buckets.adminMember.push(e)),
    ]);
    outsiderTracked.reset();

    // Shared projectA event reaches projectA members and system managers once; outsiderB is never checked.
    h.emit({ projectId: projectA, scope: "ticket", resourceId: ticketId, audience: "shared" });
    await Bun.sleep(10);
    expect(buckets.member).toHaveLength(1);
    expect(buckets.contributor).toHaveLength(1);
    expect(buckets.sysAdmin).toHaveLength(1);
    expect(buckets.adminMember).toHaveLength(1);
    expect(buckets.outsider).toEqual([]);
    expect(outsiderTracked.checks).toBe(0);

    // Developer-only projectA event skips product-contributor and never touches outsiderB.
    h.emit({
      projectId: projectA,
      scope: "conversation",
      resourceId: ticketId,
      audience: "developer",
    });
    await Bun.sleep(10);
    expect(buckets.member).toHaveLength(2);
    expect(buckets.contributor).toHaveLength(1);
    expect(buckets.sysAdmin).toHaveLength(2);
    expect(buckets.adminMember).toHaveLength(2);
    expect(buckets.outsider).toEqual([]);
    expect(outsiderTracked.checks).toBe(0);

    // Auth refresh updates secondary project index cleanly.
    outsiderTracked = createTrackedAuthority({ projects: new Map([[projectA, "developer"]]) });
    h.emit({ kind: "auth", userId: outsiderB });
    await Bun.sleep(15);

    h.emit({ projectId: projectA, scope: "lifecycle", resourceId: projectA, audience: "shared" });
    await Bun.sleep(10);
    expect(buckets.outsider).toEqual([
      { projectId: projectA, scope: "lifecycle", resourceId: projectA },
    ]);

    // Former projectB no longer visits outsiderB after re-index.
    outsiderTracked.reset();
    h.emit({ projectId: projectB, scope: "ticket", resourceId: ticketId, audience: "shared" });
    await Bun.sleep(10);
    expect(outsiderTracked.checks).toBe(0);
  } finally {
    await h.close();
  }
});

test("read invalidation hub coalesces duplicate burst events per subscriber and flushes on close", async () => {
  const [userA, projectA, ticket1, ticket2] = Array.from({ length: 4 }, () =>
    crypto.randomUUID(),
  ) as [string, string, string, string];
  const h = createHubHarness(() => makeAuthority([[projectA, "developer"]]), 25);
  const received: ReadInvalidationEvent[] = [];
  await h.subscribe(userA, (e) => received.push(e));

  for (let i = 0; i < 4; i++)
    h.emit({ projectId: projectA, scope: "ticket", resourceId: ticket1, audience: "shared" });
  h.emit({ projectId: projectA, scope: "ticket", resourceId: ticket2, audience: "shared" });
  h.emit({ projectId: projectA, scope: "lifecycle", resourceId: projectA, audience: "shared" });
  h.emit({ projectId: projectA, scope: "lifecycle", resourceId: projectA, audience: "shared" });

  await Bun.sleep(45);
  expect(received).toEqual([
    { projectId: projectA, scope: "ticket", resourceId: ticket1 },
    { projectId: projectA, scope: "ticket", resourceId: ticket2 },
    { projectId: projectA, scope: "lifecycle", resourceId: projectA },
  ]);

  // Pending coalesced events flush immediately on hub close.
  received.length = 0;
  h.emit({ projectId: projectA, scope: "inbox", resourceId: ticket1, audience: userA });
  h.emit({ projectId: projectA, scope: "inbox", resourceId: ticket1, audience: userA });
  await Bun.sleep(5);
  expect(received).toEqual([]);
  await h.hub.close();
  await Bun.sleep(10);
  expect(received).toEqual([{ projectId: projectA, scope: "inbox", resourceId: ticket1 }]);
});

test("read invalidation hub emits monotonic SSE id headers, replays missed authorized events, and resyncs stale Last-Event-ID clients", async () => {
  const [userA, projectA, ticket1, ticket2] = Array.from({ length: 4 }, () =>
    crypto.randomUUID(),
  ) as [string, string, string, string];
  const h = createHubHarness(() => makeAuthority([[projectA, "developer"]]), 10);
  try {
    const reader1 = await h.openStream(userA);
    const readyChunk = await readSseUntil(reader1, (buf) => buf.includes("event: ready\n"));
    expect(readyChunk).toContain("event: ready\ndata: {}\n\n");
    expect(readyChunk).not.toContain("event: resync\n");

    // Emit duplicate + distinct notifications in one burst (seq 1, 2, 3).
    h.emit({ projectId: projectA, scope: "ticket", resourceId: ticket1, audience: "shared" });
    h.emit({ projectId: projectA, scope: "ticket", resourceId: ticket1, audience: "shared" });
    h.emit({ projectId: projectA, scope: "review", resourceId: ticket2, audience: "shared" });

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
    const upToDateReader = await h.openStream(userA, { "last-event-id": "3" });
    expect(await readSseUntil(upToDateReader, (buf) => buf.includes("event: ready\n"))).toBe(
      "event: ready\ndata: {}\n\n",
    );

    // Recent Last-Event-ID within ring buffer -> replays only missed events (no resync).
    const replayReader = await h.openStream(userA, { "last-event-id": "2" });
    const replayFrames = await readSseUntil(replayReader, (buf) => buf.includes("id: 3\n"));
    expect(replayFrames).toBe(
      `event: ready\ndata: {}\n\nid: 3\nevent: invalidate\ndata: ${JSON.stringify({ projectId: projectA, scope: "review", resourceId: ticket2 })}\n\n`,
    );
    expect(replayFrames).not.toContain("event: resync\n");

    // Last-Event-ID from a previous server instance -> emits resync without bumping seq for others.
    const prevInstanceReader = await h.openStream(userA, { "last-event-id": "999" });
    expect(await readSseUntil(prevInstanceReader, (buf) => buf.includes("event: resync\n"))).toBe(
      'event: ready\ndata: {}\n\nid: 3\nevent: resync\ndata: {"reason":"connect"}\n\n',
    );
  } finally {
    await h.close();
  }
});

type ReconnectCtx = {
  emit: (payload: unknown) => void;
  reconnect: () => void;
  userA: string;
  userB: string;
  projectA: string;
  projectB: string;
  res1: string;
  res2: string;
};

test.each<
  [
    string,
    (ctx: ReconnectCtx) => { userID: string; lastEventId: string },
    "none" | "replay" | "resync",
    ("res1" | "res2")[] | undefined,
  ]
>([
  [
    "up-to-date reconnect emits nothing beyond ready",
    ({ emit, userA, projectA, res1 }) => {
      emit({ projectId: projectA, scope: "ticket", resourceId: res1, audience: "shared" });
      return { userID: userA, lastEventId: "1" };
    },
    "none",
    undefined,
  ],
  [
    "recent reconnect replays only missed authorized events (skips other project & developer-only & private)",
    ({ emit, userA, userB, projectA, projectB, res1, res2 }) => {
      emit({ projectId: projectA, scope: "ticket", resourceId: res1, audience: "shared" });
      emit({ projectId: projectB, scope: "ticket", resourceId: res2, audience: "shared" });
      emit({ projectId: projectA, scope: "conversation", resourceId: res2, audience: "developer" });
      emit({ projectId: projectA, scope: "inbox", resourceId: res2, audience: userB });
      emit({ projectId: projectA, scope: "review", resourceId: res2, audience: "shared" });
      return { userID: userA, lastEventId: "1" };
    },
    "replay",
    ["res2"],
  ],
  [
    "multi-user reconnect with only other users' events emits nothing and avoids resync storm",
    ({ emit, userA, projectA, projectB, res1, res2 }) => {
      emit({ projectId: projectA, scope: "ticket", resourceId: res1, audience: "shared" });
      for (let i = 0; i < 40; i++)
        emit({ projectId: projectB, scope: "ticket", resourceId: res2, audience: "shared" });
      return { userID: userA, lastEventId: "1" };
    },
    "none",
    undefined,
  ],
  [
    "boundary Last-Event-ID at exact 256-event window edge replays without resync",
    ({ emit, userA, projectA, projectB, res1, res2 }) => {
      emit({ projectId: projectA, scope: "ticket", resourceId: res1, audience: "shared" });
      for (let i = 0; i < 255; i++)
        emit({ projectId: projectB, scope: "ticket", resourceId: res1, audience: "shared" });
      emit({ projectId: projectA, scope: "review", resourceId: res2, audience: "shared" });
      return { userID: userA, lastEventId: "1" };
    },
    "replay",
    ["res2"],
  ],
  [
    "evicted Last-Event-ID older than 256-event window emits resync",
    ({ emit, userA, projectA, projectB, res1 }) => {
      emit({ projectId: projectA, scope: "ticket", resourceId: res1, audience: "shared" });
      for (let i = 0; i < 257; i++)
        emit({ projectId: projectB, scope: "ticket", resourceId: res1, audience: "shared" });
      return { userID: userA, lastEventId: "1" };
    },
    "resync",
    undefined,
  ],
  [
    "invalid non-numeric Last-Event-ID emits resync",
    ({ emit, userA, projectA, res1 }) => {
      emit({ projectId: projectA, scope: "ticket", resourceId: res1, audience: "shared" });
      return { userID: userA, lastEventId: "not-a-number" };
    },
    "resync",
    undefined,
  ],
  [
    "Last-Event-ID older than PG LISTEN reconnect barrier emits resync",
    ({ emit, reconnect, userA, projectA, res1 }) => {
      emit({ projectId: projectA, scope: "ticket", resourceId: res1, audience: "shared" });
      reconnect();
      emit({ projectId: projectA, scope: "review", resourceId: res1, audience: "shared" });
      return { userID: userA, lastEventId: "1" };
    },
    "resync",
    undefined,
  ],
])(
  "read invalidation hub SSE reconnect: %s",
  async (_name, setup, expectedKind, expectedReplayResources) => {
    const [userA, userB, projectA, projectB, res1, res2] = Array.from({ length: 6 }, () =>
      crypto.randomUUID(),
    ) as [string, string, string, string, string, string];
    const resourceByAlias: Record<"res1" | "res2", string> = { res1, res2 };
    const h = createHubHarness((userID) =>
      userID === userA
        ? makeAuthority([[projectA, "product-contributor"]])
        : makeAuthority([[projectB, "developer"]]),
    );
    try {
      await h.hub.start();
      const { userID, lastEventId } = setup({
        emit: h.emit,
        reconnect: h.reconnect,
        userA,
        userB,
        projectA,
        projectB,
        res1,
        res2,
      });
      const reader = await h.openStream(userID, { "last-event-id": lastEventId });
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
        expect(frames).toContain('event: resync\ndata: {"reason":"connect"}\n\n');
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
      await h.close();
    }
  },
);

test.each([
  [500, 0, 375, 1_000],
  [500, 0.5, 500, 1_000],
  [500, 1, 625, 1_000],
  [4_000, 0.5, 4_000, 8_000],
  [8_000, 0.5, 8_000, 15_000],
  [15_000, 1, 15_000, 15_000],
] as const)(
  "nextReconnectDelayMs doubles base %d with jitter (r=%d) capped at 15s",
  (base, random, expectedDelay, expectedNext) => {
    expect(nextReconnectDelayMs(base, () => random)).toEqual({
      delayMs: expectedDelay,
      nextBaseMs: expectedNext,
    });
  },
);

test("read invalidation hub supports planning & projects scopes, removed-member projects notification, and closes disabled subscribers", async () => {
  const [member, removedUser, projectA, boardId] = Array.from({ length: 4 }, () =>
    crypto.randomUUID(),
  ) as [string, string, string, string];
  let removedUserActive = true;
  const h = createHubHarness((userID) =>
    userID === member
      ? makeAuthority([[projectA, "developer"]])
      : makeAuthority([], { active: removedUserActive }),
  );
  const memberEvents: ReadInvalidationEvent[] = [];
  const removedEvents: ReadInvalidationEvent[] = [];
  try {
    await h.subscribe(member, (e) => memberEvents.push(e));
    await h.subscribe(removedUser, (e) => removedEvents.push(e));
    const reader = await h.openStream(removedUser);
    expect(await readSseUntil(reader, (buf) => buf.includes("event: ready\n"))).toContain(
      "event: ready\n",
    );

    // 1. Shared planning event reaches member only, not removedUser.
    h.emit({ projectId: projectA, scope: "planning", resourceId: boardId, audience: "shared" });
    await Bun.sleep(10);
    expect(memberEvents).toEqual([{ projectId: projectA, scope: "planning", resourceId: boardId }]);
    expect(removedEvents).toEqual([]);

    // 2. Non-projects user-targeted event for a removed project is still denied.
    h.emit({ projectId: projectA, scope: "planning", resourceId: boardId, audience: removedUser });
    await Bun.sleep(10);
    expect(removedEvents).toEqual([]);

    // 3. Projects user-targeted event delivers to removedUser even though they are no longer a member.
    h.emit({ projectId: projectA, scope: "projects", resourceId: projectA, audience: removedUser });
    await Bun.sleep(10);
    expect(removedEvents).toEqual([
      { projectId: projectA, scope: "projects", resourceId: projectA },
    ]);

    // 4. System-scoped shared projects event reaches active subscribers.
    h.emit({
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
    h.emit({ kind: "auth", userId: removedUser });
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

    h.emit({ projectId: projectA, scope: "projects", resourceId: projectA, audience: removedUser });
    await Bun.sleep(10);
    expect(removedEvents).toHaveLength(2);
  } finally {
    await h.close();
  }
});

const projectOne = "11111111-1111-4111-8111-111111111111";
const projectTwo = "22222222-2222-4222-8222-222222222222";
const resourceOne = "33333333-3333-4333-8333-333333333333";
const projectsScope: ReadScope = {
  projectId: SYSTEM_SCOPE_PROJECT_ID,
  scope: "projects",
  resourceId: SYSTEM_SCOPE_PROJECT_ID,
};
const planningScope: ReadScope = {
  projectId: projectOne,
  scope: "planning",
  resourceId: resourceOne,
};
const sourcesScope: ReadScope = { projectId: projectOne, scope: "sources", resourceId: projectOne };

test.each<
  [
    string,
    ReadScope | "inbox" | null,
    { projectId: string; scope: string; resourceId: string },
    boolean,
  ]
>([
  [
    "projects scope matches system-scoped projects payload",
    projectsScope,
    { projectId: SYSTEM_SCOPE_PROJECT_ID, scope: "projects", resourceId: projectOne },
    true,
  ],
  [
    "projects scope matches project-specific membership projects payload",
    projectsScope,
    { projectId: projectOne, scope: "projects", resourceId: projectOne },
    true,
  ],
  [
    "projects scope ignores planning payload",
    projectsScope,
    { projectId: projectOne, scope: "planning", resourceId: projectOne },
    false,
  ],
  [
    "planning scope matches exact projectId and resourceId",
    planningScope,
    { projectId: projectOne, scope: "planning", resourceId: resourceOne },
    true,
  ],
  [
    "planning scope rejects different projectId",
    planningScope,
    { projectId: projectTwo, scope: "planning", resourceId: resourceOne },
    false,
  ],
  [
    "sources scope matches system-scoped sources payload",
    sourcesScope,
    { projectId: SYSTEM_SCOPE_PROJECT_ID, scope: "sources", resourceId: SYSTEM_SCOPE_PROJECT_ID },
    true,
  ],
  [
    "sources scope matches project-specific sources payload",
    sourcesScope,
    { projectId: projectOne, scope: "sources", resourceId: projectOne },
    true,
  ],
])("matchesSource: %s", (_name, current, payload, expected) => {
  expect(matchesSource(current, payload)).toBe(expected);
});

const readsPath = new URL("./reads.tsx", import.meta.url).pathname;

test("PlanningProvider isolates optimistic background/board/knowledge mutations with rollback, and clears on 401", async () => {
  const planningStorePath = new URL("./planning-state.tsx", import.meta.url).pathname;
  const commandErrorPath = new URL("../../shared/command-error.ts", import.meta.url).pathname;
  await runBrowserScript(`
    import assert from "node:assert/strict";
    import { createRoot, createSignal, flush, untrack } from "solid-js";
    import { PlanningProvider, usePlanning } from ${JSON.stringify(planningStorePath)};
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
      responsibleUserId: null, approvedRequirementRevisionId: null,
      approvedTechnicalDesignRevisionId: null, requirementApprovedBy: null,
      requirementApprovedAt: null,
    });
    const makePage = (id, sortOrder, icon = "knowledge") => ({
      id, projectId: PROJ_A, slug: "p-" + sortOrder, title: "Page " + sortOrder, state: "active",
      version: 1, currentRevisionId: null, createdAt: 1000, updatedAt: 1000,
      parentId: null, sortOrder, icon,
    });

    const projectA = makeProject(PROJ_A, "coastal-studio", "seaport-at-sunrise");
    const projectB = makeProject(PROJ_B, "harvest-studio", "the-harvesters");
    const projectsGate = Promise.withResolvers();
    const bgGate = Promise.withResolvers();
    const bgFailGate = Promise.withResolvers();
    let bgCalls = 0, failMove = false, failIcon = false, force401 = false;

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
      moveKnowledgePage: async (i) => ({ pageId: i.pageId, parentId: i.parentId, version: i.expectedVersion + 1 }),
      setKnowledgePageIcon: async (i) => {
        if (failIcon) throw new CommandError("conflict", "Wiki page changed");
        return { pageId: i.pageId, icon: i.icon, version: i.expectedVersion + 1 };
      },
    };

    let ctx;
    const dispose = createRoot((end) => {
      const provided = PlanningProvider({
        userId: USER,
        transport,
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
      await Bun.sleep(15); flush();
      assert.equal(untrack(ctx.projects.data), undefined);
      assert.equal(untrack(ctx.projects.loading), true);

      projectsGate.resolve({ projects: [projectA, projectB], memberships: [] });
      await Bun.sleep(15); flush();
      assert.deepEqual(untrack(ctx.projects.data)?.map((p) => p.id), [PROJ_A, PROJ_B]);
      assert.equal(untrack(ctx.projects.loading), false);
      assert.equal(untrack(ctx.board.tickets.loading), false);

      const heldBg = ctx.client.mutate.projects.setBackground({ projectId: PROJ_A, desktopBackgroundKey: "grand-canal-venice" });
      flush();
      assert.equal(untrack(ctx.projects.data)?.find((p) => p.id === PROJ_A)?.desktopBackgroundKey, "grand-canal-venice");
      assert.equal(untrack(ctx.projects.data)?.find((p) => p.id === PROJ_B)?.desktopBackgroundKey, "the-harvesters");
      bgGate.resolve({ ...projectA, desktopBackgroundKey: "grand-canal-venice", updatedAt: 2000 });
      await heldBg; flush();
      assert.equal(untrack(ctx.projects.data)?.find((p) => p.id === PROJ_A)?.desktopBackgroundKey, "grand-canal-venice");
      assert.equal(untrack(ctx.projects.data)?.find((p) => p.id === PROJ_B)?.desktopBackgroundKey, "the-harvesters");

      const badBg = ctx.client.mutate.projects.setBackground({ projectId: PROJ_A, desktopBackgroundKey: "keelmen-by-moonlight" });
      flush();
      assert.equal(untrack(ctx.projects.data)?.find((p) => p.id === PROJ_A)?.desktopBackgroundKey, "keelmen-by-moonlight");
      bgFailGate.reject(new Error("Project Manager access required"));
      await assert.rejects(badBg, /Project Manager access required/); flush();
      assert.equal(untrack(ctx.projects.data)?.find((p) => p.id === PROJ_A)?.desktopBackgroundKey, "grand-canal-venice");

      const epicCreate = ctx.client.mutate.epics.create({ id: EPIC_1, projectId: PROJ_A, title: "Launch", description: "", parentId: null });
      flush();
      assert.deepEqual(untrack(ctx.board.epics.data)?.map((e) => e.id), [EPIC_1]);
      await epicCreate;

      const assign = ctx.client.mutate.tickets.assignEpic({ projectId: PROJ_A, ticketId: T1, expectedVersion: 1, epicId: EPIC_1 });
      flush();
      assert.equal(untrack(ctx.board.tickets.data)?.find((t) => t.id === T1)?.epicId, EPIC_1);
      await assign;

      failMove = true;
      const badMove = ctx.client.mutate.tickets.move({ projectId: PROJ_A, ticketId: T1, expectedVersion: 2, state: "ready" });
      flush();
      assert.equal(untrack(ctx.board.tickets.data)?.find((t) => t.id === T1)?.state, "ready");
      await assert.rejects(badMove, /Ticket version conflict/); flush();
      assert.equal(untrack(ctx.board.tickets.data)?.find((t) => t.id === T1)?.state, "inbox");
      failMove = false;

      const depAdd = ctx.client.mutate.dependencies.add({ projectId: PROJ_A, ticketId: T1, prerequisiteId: T2, expectedVersion: 2 });
      flush();
      assert.equal(untrack(ctx.board.dependencies.data)?.length, 1);
      await depAdd;
      await assert.rejects(ctx.client.mutate.dependencies.add({ projectId: PROJ_A, ticketId: T2, prerequisiteId: T1, expectedVersion: 1 }), /cycle/);

      failIcon = true;
      const badIcon = ctx.client.mutate.knowledge.setIcon({ projectId: PROJ_A, pageId: PAGE_1, expectedVersion: 1, icon: "settings" });
      flush();
      assert.equal(untrack(ctx.outline.data)?.find((p) => p.id === PAGE_1)?.icon, "settings");
      assert.equal(untrack(ctx.page.data)?.icon, "settings");
      await assert.rejects(badIcon, /Wiki page changed/); flush();
      assert.equal(untrack(ctx.outline.data)?.find((p) => p.id === PAGE_1)?.icon, "knowledge");
      assert.equal(untrack(ctx.page.data)?.icon, "knowledge");

      force401 = true;
      ctx.projects.retry();
      await Bun.sleep(15); flush();
      assert.equal(untrack(ctx.projects.data), undefined);
      assert.equal(untrack(ctx.board.tickets.data), undefined);
      assert.equal(untrack(ctx.projects.loading), true);
    } finally {
      dispose();
    }
  `);
});

test("createLiveQuery handles abort-on-scope-change, error formatting, mutate, and reload", async () => {
  await runBrowserScript(`
    import assert from "node:assert/strict";
    import { createRenderEffect, createRoot, createSignal, flush, untrack } from "solid-js";
    import { createLiveQuery } from ${JSON.stringify(readsPath)};

    const gates = new Map();
    const signals = [];
    let callCount = 0, nextMode = "gate", query, setScope;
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
      assert.equal(untrack(query.loading), true);
      assert.equal(signals.length, 1);
      assert.equal(signals[0].signal.aborted, false);

      setScope("scope-b"); flush();
      assert.equal(signals[0].signal.aborted, true);
      assert.equal(signals.length, 2);
      assert.equal(signals[1].id, "scope-b");

      gates.get("scope-a:1").resolve({ id: "scope-a", n: 1 });
      await Bun.sleep(5); flush();
      assert.equal(untrack(query.data), undefined);
      assert.equal(untrack(query.loading), true);

      gates.get("scope-b:2").resolve({ id: "scope-b", n: 2 });
      await Bun.sleep(5); flush();
      assert.deepEqual(untrack(query.data), { id: "scope-b", n: 2 });
      assert.equal(untrack(query.loading), false);
      assert.equal(untrack(query.error), "");

      for (const [mode, err] of [["error", "Boom"], ["non-error", "Fallback failure."]]) {
        nextMode = mode;
        await query.reload(); flush();
        assert.equal(untrack(query.error), err);
      }

      nextMode = "direct";
      await query.reload(); flush();
      assert.equal(untrack(query.error), "");
      assert.deepEqual(untrack(query.data), { id: "scope-b", n: 5 });

      nextMode = "gate";
      const pending = query.reload();
      assert.equal(signals.at(-1).signal.aborted, false);
      query.mutate({ id: "scope-b", n: 99 }); flush();
      assert.equal(signals.at(-1).signal.aborted, true);
      assert.deepEqual(untrack(query.data), { id: "scope-b", n: 99 });
      assert.equal(untrack(query.loading), false);
      gates.get("scope-b:6").resolve({ id: "scope-b", n: 6 });
      await pending; flush();
      assert.deepEqual(untrack(query.data), { id: "scope-b", n: 99 });

      void query.reload();
      const lastSignal = signals.at(-1).signal;
      assert.equal(lastSignal.aborted, false);
      dispose();
      assert.equal(lastSignal.aborted, true);

      globalThis.document = { hidden: false, addEventListener() {}, removeEventListener() {} };
      globalThis.window = { addEventListener() {}, removeEventListener() {} };
      const { KabiroReadProvider } = await import(${JSON.stringify(readsPath)});
      const objectFetches = [];
      let setObjScope, objQuery;
      const disposeProvider = createRoot((end) => {
        const [objScope, updateObjScope] = createSignal({ workspaceID: "ws-1", space: "ide" });
        setObjScope = updateObjScope;
        const provided = KabiroReadProvider({
          get children() {
            objQuery = createLiveQuery({
              scope: objScope,
              readSource: ({ workspaceID }) => ({ projectId: "proj-1", scope: "personal-coding", resourceId: workspaceID }),
              fetch: async (target) => {
                const key = target.workspaceID + ":" + target.space;
                objectFetches.push(key);
                return key;
              },
              fallbackError: "failed",
            });
            return null;
          },
        });
        createRenderEffect(() => (typeof provided === "function" ? provided() : provided), () => {});
        return end;
      });
      flush(); await Bun.sleep(10); flush();
      assert.deepEqual(objectFetches, ["ws-1:ide"]);
      assert.equal(untrack(objQuery.data), "ws-1:ide");

      for (const [nextScope, expectedFetches, expectedData] of [
        [{ workspaceID: "ws-1", space: "ide" }, ["ws-1:ide"], "ws-1:ide"],
        [{ workspaceID: "ws-1", space: "system" }, ["ws-1:ide", "ws-1:system"], "ws-1:system"],
        [{ workspaceID: "ws-2", space: "system" }, ["ws-1:ide", "ws-1:system", "ws-2:system"], "ws-2:system"],
      ]) {
        setObjScope(nextScope); flush(); await Bun.sleep(10); flush();
        assert.deepEqual(objectFetches, expectedFetches);
        assert.equal(untrack(objQuery.data), expectedData);
      }
      disposeProvider();
    } finally {
      dispose();
    }
  `);
});

test("KabiroReadProvider skips focus/visibility resync while SSE is OPEN, closes CONNECTING streams when hidden, and reconnects on return", async () => {
  await runBrowserScript(`
    import assert from "node:assert/strict";
    import { createRenderEffect, createRoot, flush, untrack } from "solid-js";
    ${BROWSER_SSE_PRELUDE}
    const { KabiroReadProvider, observeKabiroRead, useKabiroReadConnection } = await import(${JSON.stringify(readsPath)});
    let reads = 0, connection;
    const dispose = createRoot((end) => {
      const provided = KabiroReadProvider({
        get children() {
          connection = useKabiroReadConnection();
          observeKabiroRead(
            () => ({ projectId: "proj-1", scope: "ticket", resourceId: "ticket-1" }),
            async () => { reads++; },
          );
          return null;
        },
      });
      createRenderEffect(() => (typeof provided === "function" ? provided() : provided), () => {});
      return end;
    });
    flush(); await Bun.sleep(10);
    try {
      assert.equal(instances.length, 1);
      assert.equal(reads, 1);

      instances[0].readyState = FakeEventSource.OPEN;
      instances[0].emit("ready"); flush();
      assert.deepEqual(untrack(connection.state), { name: "connected" });
      assert.equal(reads, 1);

      dispatch(windowListeners, "focus");
      dispatch(docListeners, "visibilitychange");
      await Bun.sleep(10);
      assert.equal(reads, 1);
      assert.equal(instances.length, 1);

      dispatch(windowListeners, "online");
      await Bun.sleep(10);
      assert.equal(reads, 2);
      assert.equal(instances.length, 1);

      globalThis.document.hidden = true;
      instances[0].readyState = FakeEventSource.CONNECTING;
      instances[0].onerror?.(); flush();
      assert.equal(instances[0].closed, true);
      assert.equal(instances[0].readyState, FakeEventSource.CLOSED);
      assert.deepEqual(untrack(connection.state), { name: "disconnected", reason: "hidden" });
      assert.equal(untrack(connection.hiddenTabDisconnect), true);

      globalThis.document.hidden = false;
      dispatch(docListeners, "visibilitychange");
      await Bun.sleep(10);
      assert.equal(instances.length, 2);
      assert.equal(reads, 3);
    } finally {
      dispose();
    }
    assert.equal(instances[1].closed, true);
  `);
});

test("KabiroReadProvider probes session on CLOSED SSE stream, stops on 401/null session and clears stale cache, and still reconnects on network error", async () => {
  await runBrowserScript(`
    import assert from "node:assert/strict";
    import { createRenderEffect, createRoot, createSignal, flush, untrack } from "solid-js";
    ${BROWSER_SSE_PRELUDE}

    const scheduledTimers = [];
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    globalThis.setTimeout = (fn, delay) => {
      const entry = { fn, delay, cleared: false };
      scheduledTimers.push(entry);
      return entry;
    };
    globalThis.clearTimeout = (handle) => {
      if (handle && typeof handle === "object" && "cleared" in handle) { handle.cleared = true; return; }
      return realClearTimeout(handle);
    };

    const fetchCalls = [];
    let nextFetch = async () => new Response("null", { status: 200 });
    globalThis.fetch = (url, init) => {
      fetchCalls.push({ url, credentials: init?.credentials });
      return nextFetch(url, init);
    };

    const { KabiroReadProvider, createLiveQuery, useKabiroReadConnection } = await import(${JSON.stringify(readsPath)});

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
          get userId() { return uid(); },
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
        createRenderEffect(() => (typeof provided === "function" ? provided() : provided), () => {});
        return end;
      });
      flush(); await Promise.resolve(); await Promise.resolve(); flush();
      return { connection, setUid, dispose };
    };

    // 1 & 2. CLOSED SSE stream + 401 or 200-null session probe -> markNeedsAuth(), no reconnect timer, stale cache cleared.
    for (const [uid, key, val, respond, checkFetch] of [
      ["user-a", "secret:a", "alpha-data", () => new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401 }), true],
      ["user-b", "secret:b", "beta-data", () => new Response("null", { status: 200, headers: { "content-type": "application/json" } }), false],
    ]) {
      scheduledTimers.length = 0; fetchCalls.length = 0;
      nextFetch = async () => respond();
      const { connection, dispose } = await mountWithCachedEntry(uid, key, val);
      assert.equal(readCachedValue(key), val);
      const stream = instances.at(-1);
      stream.readyState = FakeEventSource.CLOSED;
      stream.onerror?.();
      await new Promise((r) => realSetTimeout(r, 15)); flush();
      if (checkFetch) assert.deepEqual(fetchCalls, [{ url: "/api/auth/get-session", credentials: "same-origin" }]);
      assert.deepEqual(untrack(connection.state), { name: "needs-auth" });
      assert.equal(scheduledTimers.filter((t) => !t.cleared).length, 0);
      assert.equal(readCachedValue(key), undefined);
      dispose();
    }

    // 3. CLOSED SSE stream + transient network failure -> stays in error state and schedules reconnect backoff.
    {
      scheduledTimers.length = 0; fetchCalls.length = 0;
      nextFetch = async () => { throw new TypeError("Failed to fetch"); };
      const beforeCount = instances.length;
      const { connection, dispose } = await mountWithCachedEntry("user-c", "secret:c", "gamma-data");
      const stream = instances.at(-1);
      stream.readyState = FakeEventSource.CLOSED;
      stream.onerror?.();
      await new Promise((r) => realSetTimeout(r, 15)); flush();
      assert.deepEqual(untrack(connection.state), { name: "error", reason: "Stream connection interrupted" });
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
      setUid("user-2"); flush();
      assert.equal(readCachedValue("secret:identity"), undefined);
      dispose();
    }
  `);
});

test("KabiroReadProvider coalesces ready+resync on reconnect and deduplicates shared reads on retry()", async () => {
  const sharedReadsPath = new URL(
    "../../platform/server-functions/shared-reads.ts",
    import.meta.url,
  ).pathname;
  await runBrowserScript(`
    import assert from "node:assert/strict";
    import { createRenderEffect, createRoot, flush } from "solid-js";
    ${BROWSER_SSE_PRELUDE}
    const { KabiroReadProvider, observeKabiroRead, useKabiroReadStatus } = await import(${JSON.stringify(readsPath)});
    const { registerSharedReads, sharedReadFetch } = await import(${JSON.stringify(sharedReadsPath)});

    registerSharedReads({ serverFnMeta: { id: "dedupRead" } });
    let fetchCount = 0;
    globalThis.fetch = async () => {
      fetchCount++;
      await new Promise((r) => setTimeout(r, 10));
      return new Response(JSON.stringify({ ok: true }));
    };

    let reads = 0;
    let status;
    const dispose = createRoot((end) => {
      const provided = KabiroReadProvider({
        get children() {
          status = useKabiroReadStatus();
          observeKabiroRead(
            () => ({ projectId: "proj-1", scope: "ticket", resourceId: "ticket-1" }),
            async (signal) => {
              reads++;
              await sharedReadFetch("/_server/data/dedupRead", { method: "POST", body: "[]", signal });
            },
          );
          observeKabiroRead(
            () => ({ projectId: "proj-1", scope: "ticket", resourceId: "ticket-2" }),
            async (signal) => {
              reads++;
              await sharedReadFetch("/_server/data/dedupRead", { method: "POST", body: "[]", signal });
            },
          );
          return null;
        },
      });
      createRenderEffect(() => (typeof provided === "function" ? provided() : provided), () => {});
      return end;
    });
    flush(); await Bun.sleep(25);
    try {
      // Initial mount triggers both observers sharing one HTTP request.
      assert.equal(reads, 2);
      assert.equal(fetchCount, 1);

      // Initial ready does not trigger a resync.
      instances[0].readyState = FakeEventSource.OPEN;
      instances[0].emit("ready");
      await Bun.sleep(25);
      assert.equal(reads, 2);
      assert.equal(fetchCount, 1);

      // Reconnect ready followed immediately by connect resync coalesces to ONE resync wave.
      instances[0].emit("ready");
      instances[0].emit("resync", { data: JSON.stringify({ reason: "connect" }) });
      await Bun.sleep(25);
      assert.equal(reads, 4);
      assert.equal(fetchCount, 2);

      // Reconnect ready followed immediately by PG LISTEN resync NEVER drops the listen resync.
      instances[0].emit("ready");
      await Bun.sleep(25);
      assert.equal(reads, 6);
      assert.equal(fetchCount, 3);
      instances[0].emit("resync", { data: JSON.stringify({ reason: "listen" }) });
      await Bun.sleep(25);
      assert.equal(reads, 8);
      assert.equal(fetchCount, 4);

      // A subsequent standalone resync still triggers normally.
      instances[0].emit("resync", { data: JSON.stringify({ reason: "connect" }) });
      await Bun.sleep(25);
      assert.equal(reads, 10);
      assert.equal(fetchCount, 5);

      // retry() invalidates shared reads once before looping observers so both share 1 fetch.
      status.retry();
      await Bun.sleep(25);
      assert.equal(reads, 12);
      assert.equal(fetchCount, 6);
    } finally {
      dispose();
    }
  `);
});
