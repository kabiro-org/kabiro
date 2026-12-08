import { expect, spyOn, test } from "bun:test";
import { CommandError } from "../../shared/command-error";
import { agentActivityStream } from "./activity-stream";
import { type ActivityEvent, type AgentView, agentViewSchema } from "./contracts";
import { observeAgentStream } from "./observe-stream";
import { createAgentService } from "./service";

function mkStream(coalesceMS = 0) {
  let notify = () => {};
  let reads = 0;
  let version = 0;
  let detached = false;
  const reader = agentActivityStream({
    signal: new AbortController().signal,
    authorize: async () => {},
    read: async () => {
      reads++;
      return { version };
    },
    subscribe: async (fn) => {
      notify = fn;
      return () => {
        detached = true;
      };
    },
    reconcileMS: 60_000,
    coalesceMS,
  }).getReader();
  return {
    reader,
    setVersion: (v: number) => {
      version = v;
    },
    notify: () => notify(),
    reads: () => reads,
    detached: () => detached,
  };
}

test("initial snapshot, event replacement, cancellation, and post-read auth recheck", async () => {
  const s = mkStream(0);
  s.setVersion(1);
  expect((await s.reader.read()).value).toEqual({ type: "snapshot", view: { version: 1 } });
  await Bun.sleep(50);
  expect(s.reads()).toBe(1);
  s.setVersion(2);
  s.notify();
  expect((await s.reader.read()).value).toEqual({ type: "snapshot", view: { version: 2 } });
  await s.reader.cancel();
  for (let i = 0; i < 20 && !s.detached(); i++) await Bun.sleep(5);
  expect(s.detached()).toBe(true);

  let authorized = true;
  const blocked = Promise.withResolvers<void>();
  const reading = Promise.withResolvers<void>();
  const reader = agentActivityStream({
    signal: new AbortController().signal,
    authorize: async () => {
      if (!authorized) throw new Error("revoked");
    },
    read: async () => {
      reading.resolve();
      await blocked.promise;
      return { source: "must-not-leak" };
    },
    subscribe: async () => () => {},
  }).getReader();
  const res = reader.read();
  await reading.promise;
  authorized = false;
  blocked.resolve();
  await expect(res).rejects.toThrow("Build activity disconnected");
});

test.each([0, 20])("slow reader keeps only newest snapshot (%dms coalescing)", async (ms) => {
  const s = mkStream(ms);
  try {
    while (s.reads() < 1) await Bun.sleep(1);
    for (let i = 1; i <= 5; i++) {
      s.setVersion(i);
      s.notify();
      while (s.reads() < i + 1) await Bun.sleep(1);
    }
    expect((await s.reader.read()).value).toEqual({ type: "snapshot", view: { version: 0 } });
    expect((await s.reader.read()).value).toEqual({ type: "snapshot", view: { version: 5 } });
  } finally {
    await s.reader.cancel();
  }
});

test.each([
  { label: "fast unchanged skips recheck", change: false, delayMS: 0, revokeMidRead: false },
  { label: "changed runs recheck", change: true, delayMS: 0, revokeMidRead: false },
  {
    label: "slow unchanged rechecks and blocks revocation",
    change: false,
    delayMS: 25,
    revokeMidRead: true,
  },
])("agentActivityStream post-read recheck: $label", async ({ change, delayMS, revokeMidRead }) => {
  let notify = () => {};
  let version = 1;
  let preChecks = 0;
  let postChecks = 0;
  let revoked = false;
  let reads = 0;
  const reader = agentActivityStream({
    signal: new AbortController().signal,
    authorize: async () => {
      preChecks++;
      if (revoked) throw new CommandError("forbidden", "Revoked");
    },
    reauthorize: async () => {
      postChecks++;
      if (revoked) throw new CommandError("forbidden", "Revoked");
    },
    read: async () => {
      reads++;
      if (reads === 2 && delayMS > 0) await Bun.sleep(delayMS);
      if (reads === 2 && revokeMidRead) revoked = true;
      return { version };
    },
    subscribe: async (fn) => {
      notify = fn;
      return () => {};
    },
    reconcileMS: 60_000,
    coalesceMS: 0,
    recheckAfterMS: 10,
  }).getReader();
  try {
    expect((await reader.read()).value).toEqual({ type: "snapshot", view: { version: 1 } });
    expect([preChecks, postChecks]).toEqual([1, 1]);
    if (change) version = 2;
    notify();
    if (revokeMidRead) {
      await expect(reader.read()).rejects.toThrow("Revoked");
      expect([preChecks, postChecks]).toEqual([2, 2]);
    } else if (change) {
      expect((await reader.read()).value).toEqual({ type: "snapshot", view: { version: 2 } });
      expect([preChecks, postChecks]).toEqual([2, 2]);
    } else {
      expect((await reader.read()).value).toEqual({ type: "heartbeat" });
      expect([preChecks, postChecks]).toEqual([2, 1]);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
});

const sampleView = (): AgentView =>
  agentViewSchema.parse({
    state: "working",
    messagesAvailable: true,
    sessionAvailable: true,
    runtimeConnected: true,
    stopPending: false,
    stopId: null,
    messages: [
      {
        id: "tool-1",
        role: "tool",
        text: "Read source",
        at: 1,
        activity: {
          name: "read",
          status: "completed",
          navigation: { path: "src/secret.ts" },
        },
      },
    ],
  });

test.each([true, false])(
  "createAgentService get and activity use single-pass auth/navigation (developer=%s)",
  async (developer) => {
    const counts = { session: 0, requireChange: 0, canDevelop: 0, reads: 0 };
    let authenticated = true;
    let notify = () => {};
    const unused = async () => {
      throw new Error("unexpected mutation");
    };
    const service = createAgentService({
      access: {
        async requireChange() {
          counts.requireChange++;
          return "project-1";
        },
        async canDevelop() {
          counts.canDevelop++;
          return developer;
        },
        requireDevelopment: unused,
      },
      controller: {
        get: async () => {
          counts.reads++;
          return sampleView() as never;
        },
        start: unused,
        stop: unused,
        recheckStop: unused,
        newConversation: unused,
        prompt: unused,
        subscribeActivity(_id, wake) {
          notify = wake;
          return () => {};
        },
      },
    });

    const single = await service.get("user-1", "change-1");
    expect(counts).toEqual({ session: 0, requireChange: 1, canDevelop: 1, reads: 1 });
    expect(single.messages[0]?.activity?.navigation?.path).toBe(
      developer ? "src/secret.ts" : undefined,
    );

    counts.requireChange = 0;
    counts.canDevelop = 0;
    counts.reads = 0;
    const abort = new AbortController();
    const reader = (
      await service.activity("user-1", "change-1", abort.signal, async () => {
        counts.session++;
        if (!authenticated) throw new CommandError("forbidden", "Session revoked");
      })
    ).getReader();
    try {
      const first = (await reader.read()).value;
      expect(first?.type).toBe("snapshot");
      if (first?.type === "snapshot") {
        expect(first.view.messages[0]?.activity?.navigation?.path).toBe(
          developer ? "src/secret.ts" : undefined,
        );
      }
      // Initial connect check reused for tick 1 + post-read verifyAccess for new snapshot (no extra canDevelop).
      expect(counts).toEqual({ session: 2, requireChange: 2, canDevelop: 1, reads: 1 });

      // Unchanged fast wake: single pre-read pass, zero post-read recheck.
      notify();
      expect((await reader.read()).value).toEqual({ type: "heartbeat" });
      expect(counts).toEqual({ session: 3, requireChange: 3, canDevelop: 2, reads: 2 });

      // Mid-stream revocation fails immediately on pre-read check without calling controller.get.
      authenticated = false;
      notify();
      await expect(reader.read()).rejects.toThrow("Session revoked");
      expect(counts.reads).toBe(2);
    } finally {
      abort.abort();
      await reader.cancel().catch(() => {});
    }
  },
);

test.each([
  { randomValue: 1, expected: [500, 1_000, 2_000, 4_000, 8_000, 10_000, 10_000] },
  { randomValue: 0, expected: [250, 500, 1_000, 2_000, 4_000, 5_000, 5_000] },
])(
  "observeAgentStream uses exponential backoff with jitter capped at 10s (random=$randomValue)",
  async ({ randomValue, expected }) => {
    const originalSetTimeout = globalThis.setTimeout;
    const delays: number[] = [];
    const done = Promise.withResolvers<void>();
    let attempts = 0;
    const abort = new AbortController();
    const timeoutSpy = spyOn(globalThis, "setTimeout").mockImplementation(((
      callback: () => void,
      ms?: number,
    ) => {
      delays.push(ms ?? 0);
      return originalSetTimeout(callback, 0);
    }) as unknown as typeof setTimeout);
    const close = observeAgentStream(
      {
        signal: abort.signal,
        snapshot() {},
        disconnected() {},
        random: () => randomValue,
      },
      async () => {
        attempts++;
        if (attempts > expected.length) {
          abort.abort();
          done.resolve();
        }
        throw new Error("offline");
      },
    );
    try {
      await done.promise;
      expect(delays.slice(0, expected.length)).toEqual([...expected]);
    } finally {
      close();
      timeoutSpy.mockRestore();
    }
  },
);

test.each(["snapshot", "heartbeat"] as const)(
  "observeAgentStream resets backoff delay after receiving a valid %s event",
  async (eventType) => {
    const originalSetTimeout = globalThis.setTimeout;
    const delays: number[] = [];
    const done = Promise.withResolvers<void>();
    let attempts = 0;
    const abort = new AbortController();
    const timeoutSpy = spyOn(globalThis, "setTimeout").mockImplementation(((
      callback: () => void,
      ms?: number,
    ) => {
      delays.push(ms ?? 0);
      return originalSetTimeout(callback, 0);
    }) as unknown as typeof setTimeout);
    const close = observeAgentStream(
      {
        signal: abort.signal,
        snapshot() {},
        disconnected() {},
        random: () => 1,
      },
      async () => {
        attempts++;
        if (attempts <= 2) throw new Error("transient");
        if (attempts === 3) {
          return new ReadableStream<ActivityEvent<AgentView>>({
            start(controller) {
              controller.enqueue(
                eventType === "snapshot"
                  ? { type: "snapshot", view: sampleView() }
                  : { type: "heartbeat" },
              );
              controller.close();
            },
          });
        }
        if (attempts === 5) {
          abort.abort();
          done.resolve();
        }
        throw new Error("after-reset");
      },
    );
    try {
      await done.promise;
      // Fail 1 -> 500, Fail 2 -> 1000, Event on #3 resets to 500, Fail 4 -> 1000.
      expect(delays.slice(0, 4)).toEqual([500, 1_000, 500, 1_000]);
    } finally {
      close();
      timeoutSpy.mockRestore();
    }
  },
);

test("observeAgentStream wakes immediately from reconnect backoff on window online event", async () => {
  const hadWindow = "window" in globalThis;
  const previousWindow = globalThis.window;
  const target = new EventTarget();
  Object.defineProperty(globalThis, "window", {
    value: target,
    configurable: true,
    writable: true,
  });
  const abort = new AbortController();
  const firstDisconnected = Promise.withResolvers<void>();
  const reconnected = Promise.withResolvers<void>();
  let attempts = 0;
  const close = observeAgentStream(
    {
      signal: abort.signal,
      snapshot() {},
      disconnected() {
        if (attempts === 1) firstDisconnected.resolve();
      },
      reconnectDelayMs: 60_000,
      random: () => 1,
    },
    async () => {
      attempts++;
      if (attempts === 2) {
        abort.abort();
        reconnected.resolve();
      }
      throw new Error("offline");
    },
  );
  try {
    await firstDisconnected.promise;
    // Allow consumeStreamOnce finally block to enter waitReconnectDelay.
    await Bun.sleep(10);
    const started = performance.now();
    target.dispatchEvent(new Event("online"));
    await reconnected.promise;
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(attempts).toBe(2);
  } finally {
    close();
    if (hadWindow) {
      Object.defineProperty(globalThis, "window", {
        value: previousWindow,
        configurable: true,
        writable: true,
      });
    } else {
      Reflect.deleteProperty(globalThis, "window");
    }
  }
});
