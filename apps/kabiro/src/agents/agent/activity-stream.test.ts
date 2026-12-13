import { describe, expect, spyOn, test } from "bun:test";
import { buildBrowserResultInput, verificationToolCatalogue } from "#domain/agent-execution";
import { RuntimeParentOperationError } from "#domain/runtime";
import { SubstrateRPCError } from "#runtime-kubernetes/substrate-control";
import { ComputeCapacityError } from "../../platform/usage/api";
import { CommandError } from "../../shared/command-error";
import { agentActivityStream } from "./activity-stream";
import {
  isTransientRenewalFailure,
  reopenableBrowserFailure,
  safeBrowserFailureMessage,
} from "./browser-controller-session";
import {
  browserMcpResult,
  createBuildBrowserEndpoint,
  decodeBuildBrowserCall,
} from "./browser-endpoint";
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

describe("build browser MCP endpoint & failure classification", () => {
  type Ep = ReturnType<typeof createBuildBrowserEndpoint>;
  const rpc = async (ep: Ep, method: string, params: unknown, bearer = "Bearer owned") =>
    ep(
      new Request("https://kabiro.invalid/internal/build-browser/owned", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: bearer },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      }),
      "owned",
    );

  test("MCP facade routes Verification reads and desktop QA tools with server-owned authority", async () => {
    const turnID = crypto.randomUUID();
    const verificationID = crypto.randomUUID();
    const calls: unknown[] = [];
    const authorize = async (_id: string, b: string | null) =>
      b === "Bearer owned" ? { session: { turnID }, ownerToken: "owned-lease" } : null;

    const ep = createBuildBrowserEndpoint(
      { authorize } as unknown as Parameters<typeof createBuildBrowserEndpoint>[0],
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
      "owned-lease",
      { name: "verification_read", arguments: { ...args, offset: 0 } },
    ]);

    const dispatched: unknown[] = [];
    const deskEp = createBuildBrowserEndpoint(
      {
        authorize,
        callDesktop: async (_s: unknown, _t: unknown, call: { name: string }) => {
          dispatched.push(call);
          return { content: [{ type: "text", text: `ok:${call.name}` }] };
        },
      } as unknown as Parameters<typeof createBuildBrowserEndpoint>[0],
      {
        tools: async () => [],
        call: async () => ({ content: [] }),
        observeBrowser: async () => {},
      } as unknown as NonNullable<Parameters<typeof createBuildBrowserEndpoint>[1]>,
    );
    const dList = (await (await rpc(deskEp, "tools/list", {})).json()) as {
      result: { tools: { name: string }[] };
    };
    const dNames = dList.result.tools.map((t) => t.name);
    const dRes = (await (
      await rpc(deskEp, "tools/call", {
        name: "desktop_shell",
        arguments: { command: "curl /health" },
      })
    ).json()) as { result: { content: { text: string }[] } };
    expect([
      dNames.includes("desktop_snapshot"),
      dNames.includes("desktop_shell"),
      dRes.result.content[0]?.text,
    ]).toEqual([true, true, "ok:desktop_shell"]);
    expect(dispatched).toEqual([
      { name: "desktop_shell", arguments: { command: "curl /health", timeoutMs: 30_000 } },
    ]);
  });

  test("decodeBuildBrowserCall strips _meta and rejects invalid arguments; browserMcpResult bounds provenance", () => {
    const call = { name: "browser_screenshot" as const, arguments: {} };
    expect(
      decodeBuildBrowserCall({
        ...call,
        _meta: { "ai.opencode/sessionID": "ses_foreign", progressToken: "p" },
      }),
    ).toEqual(call);
    for (const bad of [
      { ...call, sessionID: "ses_other" },
      { ...call, arbitrary: true },
      { ...call, arguments: { url: "https://example.invalid" } },
      { ...call, arguments: { script: "return 1" } },
      { ...call, _meta: "not-an-object" },
      { name: "evaluate_script", arguments: {} },
    ])
      expect(decodeBuildBrowserCall(bad)).toBeNull();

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
      true,
      true,
      "Native Browser Resume is unconfirmed; its RPC was not repeated",
    ],
    [
      "identity unconfirmed",
      new Error("Native Browser identity was not confirmed"),
      true,
      true,
      "Native Browser identity was not confirmed",
    ],
    [
      "TLS unconfirmed",
      new Error("Native Browser TLS connection was not confirmed"),
      true,
      true,
      "Native Browser TLS connection was not confirmed",
    ],
    [
      "operation timed out",
      new Error("Native Browser operation timed out; do not replay it"),
      true,
      true,
      "Native Browser operation timed out; do not replay it",
    ],
    [
      "connection ended",
      new Error("Native Browser connection ended; do not replay unknown operations"),
      true,
      true,
      "Native Browser connection ended; do not replay unknown operations",
    ],
    [
      "SubstrateRPCError Unavailable",
      new SubstrateRPCError("Unavailable", "internal router detail"),
      true,
      true,
      "Native Browser compute operation was not confirmed",
    ],
    [
      "SubstrateRPCError ResourceExhausted",
      new SubstrateRPCError("ResourceExhausted", "no worker capacity"),
      true,
      false,
      "Native Browser compute operation was not confirmed",
    ],
    [
      "ComputeCapacityError",
      new ComputeCapacityError(),
      true,
      true,
      "Compute allowance is occupied. Existing work and source editing remain available.",
    ],
    [
      "Untrusted secret refused",
      new RuntimeParentOperationError("browser-call", "Native Browser secret-token"),
      false,
      false,
      null,
    ],
    [
      "Channel disconnected not reopenable",
      new RuntimeParentOperationError("browser-call", "Runtime channel disconnected"),
      false,
      false,
      null,
    ],
  ] as const)(
    "classifies browser failure cleanly: %s",
    (_l, cause, reopenable, transient, safe) => {
      expect([
        reopenableBrowserFailure(cause),
        isTransientRenewalFailure(cause),
        safeBrowserFailureMessage(cause),
      ]).toEqual([reopenable, transient, safe]);
    },
  );
});
