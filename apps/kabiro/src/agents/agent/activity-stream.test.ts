import { describe, expect, spyOn, test } from "bun:test";
import { buildBrowserResultInput } from "#domain/agent-execution";
import { RuntimeParentOperationError } from "#domain/runtime";
import { SubstrateRPCError } from "../../coding/runtime/substrate-control";
import { ComputeCapacityError } from "../../platform/usage/api";
import { CommandError } from "../../shared/command-error";
import { classifyBrowserFailure } from "./browser-controller";
import { browserMcpResult } from "./browser-endpoint";
import {
  type ActivityEvent,
  type AgentView,
  applyAgentViewPatch,
  diffAgentView,
} from "./contracts";
import { observeAgentStream } from "./observe-stream";
import { agentActivityStream } from "./service";

function mkStream(
  opts: {
    coalesceMS?: number;
    authorize?: () => Promise<unknown>;
    read?: (auth: unknown) => Promise<unknown>;
  } = {},
) {
  let [notify, reads, version, detached] = [() => {}, 0, 0, false];
  const reader = agentActivityStream({
    signal: new AbortController().signal,
    authorize: opts.authorize ?? (async () => {}),
    read: async (auth) => {
      reads++;
      return opts.read ? opts.read(auth) : { version };
    },
    subscribe: async (fn) => {
      notify = fn;
      return () => {
        detached = true;
      };
    },
    reconcileMS: 60_000,
    coalesceMS: opts.coalesceMS ?? 0,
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

test("agentActivityStream delivers snapshots, heartbeats, cancellation, single-pass auth, and coalescing", async () => {
  const s = mkStream();
  s.setVersion(1);
  expect((await s.reader.read()).value).toEqual({ type: "snapshot", view: { version: 1 } });
  s.notify();
  expect((await s.reader.read()).value).toEqual({ type: "heartbeat" });
  s.setVersion(2);
  s.notify();
  expect((await s.reader.read()).value).toEqual({ type: "snapshot", view: { version: 2 } });
  await s.reader.cancel();
  for (let i = 0; i < 20 && !s.detached(); i++) await Bun.sleep(5);
  expect(s.detached()).toBe(true);

  let authCalls = 0;
  const rejected = mkStream({
    authorize: async () => {
      authCalls++;
      throw new CommandError("forbidden", "Revoked");
    },
  });
  await expect(rejected.reader.read()).rejects.toThrow("Revoked");
  expect([authCalls, rejected.reads(), rejected.detached()]).toEqual([1, 0, false]);

  const slow = mkStream({ coalesceMS: 20 });
  try {
    while (slow.reads() < 1) await Bun.sleep(1);
    for (let i = 1; i <= 5; i++) {
      slow.setVersion(i);
      slow.notify();
      while (slow.reads() < i + 1) await Bun.sleep(1);
    }
    expect([(await slow.reader.read()).value, (await slow.reader.read()).value]).toEqual([
      { type: "snapshot", view: { version: 0 } },
      { type: "snapshot", view: { version: 5 } },
    ]);
  } finally {
    await slow.reader.cancel();
  }
});

test("diffAgentView/applyAgentViewPatch stream compact deltas through observeAgentStream", async () => {
  const firstMsg = { id: "m1", role: "user" as const, text: "build feature", at: 1 };
  const base: AgentView = {
    state: "working",
    runtimeState: "ready",
    lastError: "temp",
    messages: [firstMsg, { id: "m2", role: "assistant", text: "step 1", at: 2 }],
    messagesAvailable: true,
    sessionAvailable: true,
    runtimeConnected: true,
  };
  const next: AgentView = {
    ...base,
    state: "idle",
    lastError: undefined,
    commitSHA: "a".repeat(40),
    messages: [
      firstMsg,
      { id: "m2", role: "assistant", text: "step 1 + step 2", at: 2 },
      { id: "m3", role: "assistant", text: "done", at: 3 },
    ],
  };
  expect(diffAgentView(base, base)).toBeNull();
  const patch = diffAgentView(base, next);
  expect(patch).toEqual({
    state: "idle",
    lastError: null,
    commitSHA: "a".repeat(40),
    messagesFrom: 1,
    messages: next.messages.slice(1),
  });
  expect(patch && applyAgentViewPatch(base, patch)).toEqual(next);

  const views: AgentView[] = [];
  const abort = new AbortController();
  const done = Promise.withResolvers<void>();
  let [cur, notify] = [base, () => {}];
  const stop = observeAgentStream(
    {
      signal: abort.signal,
      snapshot(v) {
        views.push(v);
        if (views.length === 1) {
          cur = next;
          notify();
        } else if (views.length === 2) {
          abort.abort();
          done.resolve();
        }
      },
      disconnected() {},
    },
    async (signal) =>
      agentActivityStream({
        signal,
        read: async () => cur,
        subscribe: async (fn) => {
          notify = fn;
          return () => {};
        },
        diff: diffAgentView,
        reconcileMS: 60_000,
        coalesceMS: 0,
      }),
  );
  try {
    await done.promise;
    expect(views).toEqual([base, next]);
  } finally {
    stop();
  }
});

test("observeAgentStream handles exponential backoff and resets on valid frame", async () => {
  const original = globalThis.setTimeout;
  const delays: number[] = [];
  const spy = spyOn(globalThis, "setTimeout").mockImplementation(((cb: () => void, ms?: number) => {
    delays.push(ms ?? 0);
    return original(cb, 0);
  }) as unknown as typeof setTimeout);
  try {
    const [done, abort] = [Promise.withResolvers<void>(), new AbortController()];
    let attempts = 0;
    const close = observeAgentStream(
      { signal: abort.signal, snapshot() {}, disconnected() {}, random: () => 1 },
      async () => {
        attempts++;
        if (attempts === 3)
          return new ReadableStream<ActivityEvent<AgentView>>({
            start(c) {
              c.enqueue({ type: "heartbeat" });
              c.close();
            },
          });
        if (attempts === 5) {
          abort.abort();
          done.resolve();
        }
        throw new Error("offline");
      },
    );
    try {
      await done.promise;
      expect(delays.slice(0, 4)).toEqual([500, 1_000, 500, 1_000]);
    } finally {
      close();
    }
  } finally {
    spy.mockRestore();
  }
});

describe("browser MCP result bounding & failure classification", () => {
  test("browserMcpResult bounds provenance and preserves error payloads", () => {
    const ctx = {
      sessionId: crypto.randomUUID(),
      turnId: crypto.randomUUID(),
      runtimeAttemptId: crypto.randomUUID(),
      generation: 1,
      app: "app",
      headCommit: "a".repeat(40),
      workingTreeModified: true,
      observedAt: "2020-01-01T00:00:00.000Z",
      recordingTimeMs: 0,
    };
    const img = { type: "image" as const, mimeType: "image/jpeg" as const, data: "img" };
    const res = browserMcpResult({
      structuredContent: ctx,
      content: [{ type: "text", text: "x".repeat(32_768) }, img],
    });
    expect([
      buildBrowserResultInput.safeParse(res).success,
      res.content[0]?.type === "text" && res.content[0].text.length === 32_768,
      res.content[1],
    ]).toEqual([true, true, img]);
    const err = { isError: true, content: [{ type: "text" as const, text: "err" }] };
    expect(browserMcpResult(err)).toBe(err);
  });

  test.each([
    [
      new Error("Native Browser identity was not confirmed"),
      "Native Browser identity was not confirmed",
    ],
    [
      new SubstrateRPCError("Unavailable", "internal"),
      "Native Browser compute operation was not confirmed",
    ],
    [
      new ComputeCapacityError(),
      "Compute allowance is occupied. Existing work and source editing remain available.",
    ],
    [new RuntimeParentOperationError("browser-call", "Native Browser secret"), null],
  ] as const)("classifyBrowserFailure(%#)", (cause, expected) => {
    expect(classifyBrowserFailure(cause)).toBe(expected);
  });
});
