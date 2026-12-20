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
      activity: { name: "read", status: "completed", navigation: { path: "src/secret.ts" } },
    },
  ],
});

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

test.each([true, false])(
  "createAgentService enforces single-pass auth and navigation gating (developer=%s)",
  async (developer) => {
    const counts = { session: 0, requireChange: 0, canDevelop: 0, reads: 0 };
    let [authenticated, notify] = [true, () => {}];
    const unused = async () => {
      throw new Error("unexpected");
    };
    const fakeDb = {
      db: {
        select(fields: Record<string, unknown>) {
          const isChange = "projectID" in fields;
          if (isChange) counts.requireChange++;
          else counts.canDevelop++;
          const res = isChange
            ? [{ projectID: "p1" }]
            : [
                {
                  disabledAt: null,
                  administratorSince: null,
                  projectId: "p1",
                  role: developer ? "developer" : "product-contributor",
                  manageProject: false,
                },
              ];
          const chain = { from: () => chain, leftJoin: () => chain, where: async () => res };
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
        prompt: unused,
        subscribeActivity: (_id, wake) => {
          notify = wake;
          return () => {};
        },
      },
    });
    expect((await service.get("u1", "c1")).messages[0]?.activity?.navigation?.path).toBe(
      developer ? "src/secret.ts" : undefined,
    );
    expect(counts).toEqual({ session: 0, requireChange: 1, canDevelop: 1, reads: 1 });

    const abort = new AbortController();
    const reader = (
      await service.activity("u1", "c1", abort.signal, async () => {
        counts.session++;
        if (!authenticated) throw new CommandError("forbidden", "Revoked");
      })
    ).getReader();
    try {
      expect((await reader.read()).value?.type).toBe("snapshot");
      notify();
      expect((await reader.read()).value).toEqual({ type: "heartbeat" });
      abort.abort();
      expect((await reader.read()).done).toBe(true);
      authenticated = false;
      await expect(
        service.activity("u1", "c1", new AbortController().signal, async () => {
          throw new CommandError("forbidden", "Revoked");
        }),
      ).rejects.toThrow("Revoked");
    } finally {
      abort.abort();
      await reader.cancel().catch(() => {});
    }
  },
);

test("observeAgentStream handles exponential backoff, reset on valid frame, and incremental patches", async () => {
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

  const base: AgentView = {
    state: "working",
    runtimeState: "ready",
    messagesAvailable: true,
    sessionAvailable: true,
    runtimeConnected: true,
    messages: Array.from({ length: 20 }, (_, i) => ({
      id: `m-${i}`,
      role: i % 2 === 0 ? ("user" as const) : ("assistant" as const),
      text: `Msg ${i} ${"x".repeat(200)}`,
      at: i + 1,
    })),
  };
  const last = base.messages[19] as AgentView["messages"][number];
  const streamed: AgentView = {
    ...base,
    messages: [...base.messages.slice(0, -1), { ...last, text: `${last.text} more` }],
  };
  const tokenPatch = diffAgentView(base, streamed);
  expect(tokenPatch).toEqual({ lastMessageTextAppend: " more" });
  expect(applyAgentViewPatch(base, tokenPatch as NonNullable<typeof tokenPatch>)).toEqual(streamed);

  const appended: AgentView = {
    ...streamed,
    state: "waiting",
    commitSHA: "a".repeat(40),
    messages: [...streamed.messages, { id: "m-20", role: "assistant", text: "Done.", at: 21 }],
  };
  const appendPatch = diffAgentView(streamed, appended);
  expect(applyAgentViewPatch(streamed, appendPatch as NonNullable<typeof appendPatch>)).toEqual(
    appended,
  );
  expect(diffAgentView(appended, appended)).toBeNull();

  const observed: AgentView[] = [];
  const [abort, done] = [new AbortController(), Promise.withResolvers<void>()];
  const close = observeAgentStream(
    {
      signal: abort.signal,
      snapshot(v) {
        observed.push(v);
        if (observed.length === 3) {
          abort.abort();
          done.resolve();
        }
      },
      disconnected() {},
    },
    async () =>
      new ReadableStream<ActivityEvent<AgentView>>({
        start(c) {
          c.enqueue({ type: "snapshot", view: base });
          c.enqueue({ type: "patch", patch: tokenPatch as NonNullable<typeof tokenPatch> });
          c.enqueue({ type: "patch", patch: appendPatch as NonNullable<typeof appendPatch> });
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
  test("MCP facade routes Verification reads and browserMcpResult bounds provenance", async () => {
    const [turnID, verificationID] = [crypto.randomUUID(), crypto.randomUUID()];
    const calls: unknown[] = [];
    const ep = createBuildBrowserEndpoint(
      {
        authorizeRuntime: async (_a: string, _t: string, b: string | null) =>
          b === "Bearer owned" ? { session: { turnID } } : null,
      } as unknown as Parameters<typeof createBuildBrowserEndpoint>[0],
      undefined,
      undefined,
      undefined,
      {
        tools: async () => verificationToolCatalogue,
        call: async (...a) => {
          calls.push(a);
          return { content: [{ type: "text", text: "ok" }] };
        },
      },
    );
    const rpc = (method: string, params: unknown, bearer = "Bearer owned") =>
      ep(
        new Request("https://kabiro.invalid/internal/build-browser/owned/turn", {
          method: "POST",
          headers: { "content-type": "application/json", authorization: bearer },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        }),
        { attemptID: "owned", turnID: "turn" },
      );
    const args = { verificationId: verificationID, jobId: 1, attempt: 2, step: 1 };
    expect(
      (await (await rpc("tools/list", {})).json()).result.tools.some(
        (t: { name: string }) => t.name === "verification_read",
      ),
    ).toBe(true);
    expect(
      (await (await rpc("tools/call", { name: "verification_read", arguments: args })).json())
        .result.content[0].text,
    ).toBe("ok");
    expect(
      (
        await (
          await rpc("tools/call", {
            name: "verification_read",
            arguments: { ...args, url: "https://x.invalid" },
          })
        ).json()
      ).error.code,
    ).toBe(-32602);
    expect(
      (await rpc("tools/call", { name: "verification_read", arguments: args }, "Bearer bad"))
        .status,
    ).toBe(403);
    expect(calls).toHaveLength(1);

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
