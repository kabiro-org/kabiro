import { describe, expect, spyOn, test } from "bun:test";
import { buildBrowserResultInput, verificationToolCatalogue } from "#domain/agent-execution";
import { RuntimeParentOperationError } from "#domain/runtime";
import { SubstrateRPCError } from "#runtime-kubernetes/substrate-control";
import { ComputeCapacityError } from "../../platform/usage/api";
import { CommandError } from "../../shared/command-error";
import { classifyBrowserFailure } from "./browser-controller";
import { browserMcpResult, createBuildBrowserEndpoint } from "./browser-endpoint";
import {
  type ActivityEvent,
  type AgentView,
  applyAgentViewPatch,
  diffAgentView,
} from "./contracts";
import { observeAgentStream } from "./observe-stream";
import { agentActivityStream, createAgentService } from "./service";

function mkStream(
  opts: {
    coalesceMS?: number;
    authorize?: () => Promise<unknown>;
    read?: (auth: unknown) => Promise<unknown>;
  } = {},
) {
  let notify = () => {};
  let reads = 0;
  let version = 0;
  let detached = false;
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

test("initial snapshot, event replacement, heartbeat, cancellation, and open-time authorization", async () => {
  const s = mkStream();
  s.setVersion(1);
  expect((await s.reader.read()).value).toEqual({ type: "snapshot", view: { version: 1 } });
  await Bun.sleep(50);
  expect(s.reads()).toBe(1);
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

  let singleAuthCalls = 0;
  let version = 1;
  const once = mkStream({
    authorize: async () => {
      singleAuthCalls++;
      return "token-1";
    },
    read: async (auth) => ({ auth, version }),
  });
  try {
    expect((await once.reader.read()).value).toEqual({
      type: "snapshot",
      view: { auth: "token-1", version: 1 },
    });
    version = 2;
    once.notify();
    expect((await once.reader.read()).value).toEqual({
      type: "snapshot",
      view: { auth: "token-1", version: 2 },
    });
    expect(singleAuthCalls).toBe(1);
  } finally {
    await once.reader.cancel().catch(() => {});
  }
});

test.each([0, 20])("slow reader keeps only newest snapshot (%dms coalescing)", async (ms) => {
  const s = mkStream({ coalesceMS: ms });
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

const sampleView = (): AgentView => ({
  state: "working",
  messagesAvailable: true,
  sessionAvailable: true,
  runtimeConnected: true,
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
    const fakeDb = {
      db: {
        select(fields: Record<string, unknown>) {
          const isChange = "projectID" in fields;
          if (isChange) counts.requireChange++;
          else counts.canDevelop++;
          const result = isChange
            ? [{ projectID: "project-1" }]
            : [
                {
                  disabledAt: null,
                  administratorSince: null,
                  projectId: "project-1",
                  role: developer ? "developer" : "product-contributor",
                  manageProject: false,
                },
              ];
          const chain = {
            from: () => chain,
            leftJoin: () => chain,
            where: async () => result,
          };
          return chain;
        },
      },
    };
    const service = createAgentService({
      database: fakeDb as never,
      controller: {
        get: async () => {
          counts.reads++;
          return sampleView() as never;
        },
        start: unused,
        stop: unused,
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
      // Authorizes once when opening the stream; zero per-frame auth queries.
      expect(counts).toEqual({ session: 1, requireChange: 1, canDevelop: 1, reads: 1 });

      // Subsequent wake reads snapshot without re-running DB auth queries.
      notify();
      expect((await reader.read()).value).toEqual({ type: "heartbeat" });
      expect(counts).toEqual({ session: 1, requireChange: 1, canDevelop: 1, reads: 2 });

      // Aborting the signal closes the stream cleanly.
      abort.abort();
      expect((await reader.read()).done).toBe(true);

      // Opening with a revoked session fails immediately before reading or subscribing.
      authenticated = false;
      await expect(
        service.activity("user-1", "change-1", new AbortController().signal, async () => {
          counts.session++;
          if (!authenticated) throw new CommandError("forbidden", "Session revoked");
        }),
      ).rejects.toThrow("Session revoked");
      expect(counts.reads).toBe(2);
    } finally {
      abort.abort();
      await reader.cancel().catch(() => {});
    }
  },
);

async function withFastTimers(run: (delays: number[]) => Promise<void>) {
  const original = globalThis.setTimeout;
  const delays: number[] = [];
  const spy = spyOn(globalThis, "setTimeout").mockImplementation(((
    callback: () => void,
    ms?: number,
  ) => {
    delays.push(ms ?? 0);
    return original(callback, 0);
  }) as unknown as typeof setTimeout);
  try {
    await run(delays);
  } finally {
    spy.mockRestore();
  }
}

test.each([
  { randomValue: 1, expected: [500, 1_000, 2_000, 4_000, 8_000, 10_000, 10_000] },
  { randomValue: 0, expected: [250, 500, 1_000, 2_000, 4_000, 5_000, 5_000] },
])(
  "observeAgentStream uses exponential backoff with jitter capped at 10s (random=$randomValue)",
  async ({ randomValue, expected }) => {
    await withFastTimers(async (delays) => {
      const done = Promise.withResolvers<void>();
      let attempts = 0;
      const abort = new AbortController();
      const close = observeAgentStream(
        { signal: abort.signal, snapshot() {}, disconnected() {}, random: () => randomValue },
        async () => {
          if (++attempts > expected.length) {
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
      }
    });
  },
);

test.each(["snapshot", "heartbeat"] as const)(
  "observeAgentStream resets backoff delay after receiving a valid %s event",
  async (eventType) => {
    await withFastTimers(async (delays) => {
      const done = Promise.withResolvers<void>();
      let attempts = 0;
      const abort = new AbortController();
      const close = observeAgentStream(
        { signal: abort.signal, snapshot() {}, disconnected() {}, random: () => 1 },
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
        expect(delays.slice(0, 4)).toEqual([500, 1_000, 500, 1_000]);
      } finally {
        close();
      }
    });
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

test("diffAgentView and observeAgentStream transfer incremental patches and reconstruct identical views", async () => {
  const base: AgentView = {
    state: "working",
    runtimeState: "ready",
    messagesAvailable: true,
    sessionAvailable: true,
    runtimeConnected: true,
    messages: Array.from({ length: 20 }, (_, i) => ({
      id: `m-${i}`,
      role: i % 2 === 0 ? ("user" as const) : ("assistant" as const),
      text: `Message body ${i} ${"x".repeat(200)}`,
      at: i + 1,
    })),
  };

  // 1. Streaming token append on the last message only sends the appended text slice.
  const lastBase = base.messages[19];
  if (!lastBase) throw new Error("Missing base message");
  const streamed: AgentView = {
    ...base,
    messages: [
      ...base.messages.slice(0, -1),
      { ...lastBase, text: `${lastBase.text} more tokens` },
    ],
  };
  const tokenPatch = diffAgentView(base, streamed);
  if (!tokenPatch) throw new Error("Expected token patch");
  expect(tokenPatch).toEqual({ lastMessageTextAppend: " more tokens" });
  expect(JSON.stringify(tokenPatch).length).toBeLessThan(JSON.stringify(streamed).length * 0.05);
  expect(applyAgentViewPatch(base, tokenPatch)).toEqual(streamed);

  // 2. Appending a new message + changing state only sends the new tail message + state.
  const appended: AgentView = {
    ...streamed,
    state: "waiting",
    commitSHA: "a".repeat(40),
    messages: [...streamed.messages, { id: "m-20", role: "assistant", text: "Done.", at: 21 }],
  };
  const appendPatch = diffAgentView(streamed, appended);
  if (!appendPatch) throw new Error("Expected append patch");
  expect(appendPatch).toEqual({
    state: "waiting",
    commitSHA: "a".repeat(40),
    messagesPrefix: 20,
    messagesTail: [{ id: "m-20", role: "assistant", text: "Done.", at: 21 }],
  });
  expect(applyAgentViewPatch(streamed, appendPatch)).toEqual(appended);

  // 3. Clearing an optional field emits null and removes it cleanly.
  const cleared: AgentView = { ...appended, commitSHA: undefined };
  const clearPatch = diffAgentView(appended, cleared);
  if (!clearPatch) throw new Error("Expected clear patch");
  expect(clearPatch).toEqual({ commitSHA: null });
  expect(applyAgentViewPatch(appended, clearPatch)).toEqual(cleared);
  expect(diffAgentView(cleared, cleared)).toBeNull();

  // 4. End-to-end observeAgentStream reconstructs snapshots from snapshot + patch frames.
  const observed: AgentView[] = [];
  const abort = new AbortController();
  const done = Promise.withResolvers<void>();
  const close = observeAgentStream(
    {
      signal: abort.signal,
      snapshot(view) {
        observed.push(view);
        if (observed.length === 3) {
          abort.abort();
          done.resolve();
        }
      },
      disconnected() {},
    },
    async () =>
      new ReadableStream<ActivityEvent<AgentView>>({
        start(controller) {
          controller.enqueue({ type: "snapshot", view: base });
          controller.enqueue({ type: "patch", patch: tokenPatch });
          controller.enqueue({ type: "patch", patch: appendPatch });
        },
      }),
  );
  try {
    await done.promise;
    expect(observed).toEqual([base, streamed, appended]);
  } finally {
    close();
  }
});

describe("build browser MCP endpoint & failure classification", () => {
  type Ep = ReturnType<typeof createBuildBrowserEndpoint>;
  const rpc = async (ep: Ep, method: string, params: unknown, bearer = "Bearer owned") =>
    ep(
      new Request("https://kabiro.invalid/internal/build-browser/owned/turn", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: bearer },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      }),
      { attemptID: "owned", turnID: "turn" },
    );

  test("MCP facade routes Verification reads and desktop QA tools with server-owned authority", async () => {
    const turnID = crypto.randomUUID();
    const verificationID = crypto.randomUUID();
    const calls: unknown[] = [];
    const authorizeRuntime = async (_a: string, _t: string, b: string | null) =>
      b === "Bearer owned" ? { session: { turnID } } : null;

    const ep = createBuildBrowserEndpoint(
      { authorizeRuntime } as unknown as Parameters<typeof createBuildBrowserEndpoint>[0],
      undefined,
      undefined,
      undefined,
      {
        tools: async (id) => {
          expect(id).toBe(turnID);
          return verificationToolCatalogue;
        },
        call: async (...a) => {
          calls.push(a);
          return { content: [{ type: "text", text: "bounded failed-step output" }] };
        },
      },
    );
    const args = { verificationId: verificationID, jobId: 1, attempt: 2, step: 1 };
    const listed = await (await rpc(ep, "tools/list", {})).json();
    const okRes = await (
      await rpc(ep, "tools/call", { name: "verification_read", arguments: args })
    ).json();
    const badRes = await (
      await rpc(ep, "tools/call", {
        name: "verification_read",
        arguments: { ...args, url: "https://foreign.invalid" },
      })
    ).json();
    const unauth = await rpc(
      ep,
      "tools/call",
      { name: "verification_read", arguments: args },
      "Bearer foreign",
    );
    expect([
      listed.result.tools.some((t: { name: string }) => t.name === "verification_read"),
      okRes.result.content[0].text,
      badRes.error.code,
      unauth.status,
      calls.length,
    ]).toEqual([true, "bounded failed-step output", -32602, 403, 1]);
    expect(calls[0]).toEqual([
      turnID,
      { name: "verification_read", arguments: { ...args, offset: 0 } },
    ]);
  });

  test("browserMcpResult bounds provenance", () => {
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
    const img = { type: "image" as const, mimeType: "image/jpeg" as const, data: "owned-image" };
    const res = browserMcpResult({
      structuredContent: ctx,
      content: [{ type: "text", text: "x".repeat(32_768) }, img],
    });
    const t0 = res.content[0];
    if (t0?.type !== "text") throw new Error("Missing context");
    expect([
      buildBrowserResultInput.safeParse(res).success,
      t0.text.includes(JSON.stringify(ctx)),
      t0.text.length,
      t0.text.endsWith("[Kabiro truncated this App observation]"),
    ]).toEqual([true, true, 32_768, true]);
    expect([res.structuredContent, res.content[1]]).toEqual([ctx, img]);

    const laterCtx = { ...ctx, observedAt: "2026-01-01T00:00:00.000Z", recordingTimeMs: 750 };
    const later = browserMcpResult({ structuredContent: laterCtx, content: [img] });
    expect(buildBrowserResultInput.parse(later).structuredContent).toEqual(laterCtx);
    expect(later.content).toEqual([
      { type: "text", text: `Kabiro observation: ${JSON.stringify(laterCtx)}` },
      img,
    ]);

    const multi = browserMcpResult({
      structuredContent: ctx,
      content: [{ type: "text", text: "界".repeat(12_000) }],
    }).content[0];
    if (multi?.type !== "text") throw new Error("Missing multilingual");
    expect(Buffer.byteLength(multi.text)).toBeLessThanOrEqual(32_768);
    expect(multi.text).not.toContain("\ufffd");

    const err = { isError: true, content: [{ type: "text" as const, text: "No App action ran" }] };
    expect(browserMcpResult(err)).toBe(err);
  });

  test.each([
    [
      "Resume unconfirmed",
      new Error("Native Browser Resume is unconfirmed; its RPC was not repeated"),
      "Native Browser Resume is unconfirmed; its RPC was not repeated",
    ],
    [
      "identity unconfirmed",
      new Error("Native Browser identity was not confirmed"),
      "Native Browser identity was not confirmed",
    ],
    [
      "TLS unconfirmed",
      new Error("Native Browser TLS connection was not confirmed"),
      "Native Browser TLS connection was not confirmed",
    ],
    [
      "operation timed out",
      new Error("Native Browser operation timed out; do not replay it"),
      "Native Browser operation timed out; do not replay it",
    ],
    [
      "connection ended",
      new Error("Native Browser connection ended; do not replay unknown operations"),
      "Native Browser connection ended; do not replay unknown operations",
    ],
    [
      "SubstrateRPCError Unavailable",
      new SubstrateRPCError("Unavailable", "internal router detail"),
      "Native Browser compute operation was not confirmed",
    ],
    [
      "SubstrateRPCError ResourceExhausted",
      new SubstrateRPCError("ResourceExhausted", "no worker capacity"),
      "Native Browser compute operation was not confirmed",
    ],
    [
      "ComputeCapacityError",
      new ComputeCapacityError(),
      "Compute allowance is occupied. Existing work and source editing remain available.",
    ],
    [
      "Untrusted secret refused",
      new RuntimeParentOperationError("browser-call", "Native Browser secret-token"),
      null,
    ],
    [
      "Channel disconnected not reopenable",
      new RuntimeParentOperationError("browser-call", "Runtime channel disconnected"),
      null,
    ],
  ] as const)("classifies browser failure cleanly: %s", (_l, cause, safe) => {
    expect(classifyBrowserFailure(cause)).toBe(safe);
  });
});
