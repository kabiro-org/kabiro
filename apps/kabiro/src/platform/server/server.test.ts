import { describe, expect, spyOn, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createWorkspaceSSHGateway } from "../../coding/workspace/ssh-gateway";
import { CommandError } from "../../shared/command-error";
import { readServerConfig } from "./config";
import { createStartupDispatchGate, startKabiroLifecycle } from "./lifecycle";
import { createPageHint, createStaticAssets } from "./static-assets";
import { startKabiroTransport, stopKabiroServers } from "./transport";
import { createWiringRefs } from "./wiring-runtime";

const preconnect = globalThis.fetch.preconnect;
const asFetch = (fn: (...args: Parameters<typeof fetch>) => ReturnType<typeof fetch>) =>
  Object.assign(fn, { preconnect });

async function withTempDir<T>(prefix: string, fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const SERVICE_NAMES = [
  "agentController",
  "attachmentStore",
  "buildBrowserController",
  "developerIDEEdge",
  "deliveryController",
  "environmentController",
  "environmentSecrets",
  "executionReserve",
  "idleCompute",
  "knowledgeController",
  "learningWorker",
  "mcpConnections",
  "monitoringWorker",
  "projectAgentController",
  "projectSetup",
  "setupReadiness",
  "releaseController",
  "reviewMedia",
  "runtimeAccess",
  "runtimeController",
  "wikiSourceUpdates",
  "accessRevocation",
  "workspaceCommands",
  "workspaceFiles",
  "workspaceSubmission",
] as const;

function makeLifecycleApp(overrides: Record<string, unknown> = {}, recordWork = false) {
  const calls: string[] = [];
  const idle = async () => false;
  const work = recordWork ? async () => void calls.push("work") : idle;
  const observer = {
    start: work,
    close: idle,
    recover: work,
    sweep: work,
    drain: work,
    repair: work,
    reconcile: work,
    reclaimStorage: idle,
    drainComputeWaits: idle,
    dispatchReadyPending: work,
    recoverRetainedStops: work,
    reconcileCleanup: work,
    shutdown: idle,
    renew: work,
    pruneRetention: idle,
  };
  return {
    calls,
    observer,
    application: {
      ...Object.fromEntries(SERVICE_NAMES.map((name) => [name, observer])),
      observeRecoveredRuntimes: () => void calls.push("runtime-recovery"),
      ...overrides,
    } as unknown as Parameters<typeof startKabiroLifecycle>[0],
  };
}

function stubTimers() {
  type Scheduled = { fn: () => void; delay: number; cancelled: boolean };
  const scheduled: Scheduled[] = [];
  const setSpy = spyOn(globalThis, "setTimeout").mockImplementation(((
    fn: (...a: unknown[]) => void,
    delay?: number,
  ) => {
    const entry: Scheduled = { fn: () => fn(), delay: delay ?? 0, cancelled: false };
    scheduled.push(entry);
    return {
      entry,
      unref() {
        return this;
      },
    } as unknown as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout);
  const clearSpy = spyOn(globalThis, "clearTimeout").mockImplementation(((
    h: { entry?: Scheduled } | undefined,
  ) => {
    if (h?.entry) h.entry.cancelled = true;
  }) as typeof clearTimeout);
  return {
    pending: () => scheduled.filter((item) => !item.cancelled),
    async flushMicrotasks() {
      for (let i = 0; i < 60; i++) await Promise.resolve();
    },
    restore: () => {
      setSpy.mockRestore();
      clearSpy.mockRestore();
    },
  };
}

describe("readServerConfig & createWiringRefs", () => {
  const baseEnv: NodeJS.ProcessEnv = {
    KABIRO_FORGEJO_API_URL: "http://127.0.0.1:3001/api/v1",
    KABIRO_FORGEJO_OWNER: "kabiro-bot",
    KABIRO_FORGEJO_TOKEN: "tok-123",
  };

  test("parses defaults, required env checks, non-loopback secrets, and overrides", () => {
    const def = readServerConfig({ ...baseEnv });
    expect(def).toMatchObject({
      kabiroHost: "127.0.0.1",
      kabiroPort: "3000",
      kabiroOrigin: "http://127.0.0.1:3000",
      forge: {
        transportOrigin: "http://127.0.0.1:3001",
        publicOrigin: "http://127.0.0.1:3001",
        discoveryURL: "http://127.0.0.1:3000/api/auth/.well-known/openid-configuration",
      },
      identityAllowedOrigins: ["https://login.microsoftonline.com"],
      modelAllowedOrigins: [],
      wiki: { receiverURL: "http://127.0.0.1:3000" },
      fallbackModelConfigured: false,
    });
    expect(def.startupID.length).toBeGreaterThan(0);

    for (const [env, err] of [
      [{}, "Configure Kabiro Forgejo API"],
      [
        { KABIRO_FORGEJO_API_URL: "http://127.0.0.1:3001" },
        "Configure Kabiro Forgejo owner and token",
      ],
      [
        { ...baseEnv, KABIRO_HOST: "0.0.0.0" },
        "KABIRO_AUTH_SECRET and KABIRO_ADMIN_PASSWORD are required outside a loopback listener",
      ],
    ] as const)
      expect(() => readServerConfig(env)).toThrow(err);

    expect(
      readServerConfig({
        ...baseEnv,
        KABIRO_HOST: "0.0.0.0",
        KABIRO_AUTH_SECRET: "s",
        KABIRO_ADMIN_PASSWORD: "p",
      }).kabiroHost,
    ).toBe("0.0.0.0");

    expect(
      readServerConfig({
        ...baseEnv,
        KABIRO_BASE_URL: "https://kabiro.example.com/subpath",
        KABIRO_FORGEJO_PUBLIC_URL: "https://git.example.com/org",
        KABIRO_FORGEJO_ADMIN_TOKEN: "admin-tok",
        KABIRO_IDENTITY_ALLOWED_ORIGINS: " https://idp.a.test , , https://idp.b.test ",
        KABIRO_MODEL_ALLOWED_ORIGINS: "https://models.local",
        KABIRO_WIKI_WEBHOOK_URL: "https://hooks.example.com",
        KABIRO_WIKI_WEBHOOK_SECRET: "hook-secret",
        KABIRO_MODEL_BASE_URL: "https://api.example.com",
        KABIRO_MODEL_API_KEY: "key-1",
        KABIRO_HELM_RELEASE: "kabiro-prod",
        KABIRO_STARTUP_ID: "startup-1",
      }),
    ).toMatchObject({
      kabiroOrigin: "https://kabiro.example.com",
      forge: { publicOrigin: "https://git.example.com", adminToken: "admin-tok" },
      identityAllowedOrigins: [
        "https://login.microsoftonline.com",
        "https://idp.a.test",
        "https://idp.b.test",
      ],
      modelAllowedOrigins: ["https://models.local"],
      wiki: { receiverURL: "https://hooks.example.com", webhookSecret: "hook-secret" },
      fallbackModelConfigured: true,
      helmRelease: "kabiro-prod",
      startupID: "startup-1",
    });
  });

  test("createWiringRefs blocks duplicates and preserves stopCoding optional/required semantics", async () => {
    const refs = createWiringRefs();
    await expect(refs.stopCoding("chg-1")).rejects.toMatchObject({
      code: "unavailable",
      message: "Coding Stop is not ready; compute was retained",
    });
    expect(await refs.stopCoding("chg-early", true)).toBeUndefined();
    refs.onRuntimeActivity();
    await refs.onRuntimeReady("att-early");

    const order: string[] = [];
    refs.bindAgent({
      stopCoding: async (id) => void order.push(`stop:${id}`),
      onRuntimeActivity: () => void order.push("activity"),
      onRuntimeReady: async (id) => void order.push(`agent:${id}`),
    });
    expect(() =>
      refs.bindAgent({
        stopCoding: async () => {},
        onRuntimeActivity: () => {},
        onRuntimeReady: async () => {},
      }),
    ).toThrow('Kabiro wiring hook "agent" is already registered');

    refs.onRuntimeActivity();
    await refs.onRuntimeReady("att-1");
    await refs.stopCoding("chg-1");
    expect(order).toEqual(["activity", "agent:att-1", "stop:chg-1"]);
  });
});

describe("startKabiroLifecycle scheduling, backoff, gating, and drain", () => {
  test("drains in-flight work on idempotent close, logs redacted failures, and enforces per-task cadence", async () => {
    const entered = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    let calls = 0;
    const timers = stubTimers();
    try {
      const close = startKabiroLifecycle(
        makeLifecycleApp({
          deliveryController: {
            sweep: async () => {
              calls++;
              entered.resolve();
              await finish.promise;
            },
            close: async () => {},
          },
        }).application,
      );
      await entered.promise;
      await timers.flushMicrotasks();
      let closed = false;
      const closing = close().then(() => {
        closed = true;
      });
      expect(close()).toBe(close());
      await timers.flushMicrotasks();
      expect(closed).toBe(false);
      finish.resolve();
      await closing;
      expect({ closed, calls }).toEqual({ closed: true, calls: 1 });
    } finally {
      timers.restore();
    }

    const log = spyOn(console, "error").mockImplementation(() => {});
    const timers2 = stubTimers();
    const laneOrder: string[] = [];
    let errCalls = 0,
      slowRuns = 0,
      fastRuns = 0;
    const close2 = startKabiroLifecycle(
      makeLifecycleApp({
        monitoringWorker: {
          sweep: async () => {
            laneOrder.push("fast");
            fastRuns++;
            if (++errCalls === 1) throw new Error("provider refused token=sk-secret-value");
            return true;
          },
          close: async () => {},
          pruneRetention: async () => false,
        },
        releaseController: {
          recover: async () => {
            slowRuns++;
            laneOrder.push("slow");
          },
        },
      }).application,
    );
    try {
      await timers2.flushMicrotasks();
      for (let i = 0; i < 2; i++) {
        const next = timers2.pending().find((e) => e.delay === 10_000);
        expect(next).toBeDefined();
        if (next) {
          next.cancelled = true;
          next.fn();
        }
        await timers2.flushMicrotasks();
      }
      const logged = log.mock.calls.flat().join(" ");
      expect(logged).toContain("Input observation failed");
      expect(logged).toContain("provider refused");
      expect(logged).not.toContain("sk-secret-value");
      expect({ slowRuns, fastRuns, head: laneOrder.slice(0, 2) }).toEqual({
        slowRuns: 1,
        fastRuns: 3,
        head: ["fast", "slow"],
      });
    } finally {
      await close2();
      timers2.restore();
      log.mockRestore();
    }
  });

  test("backs off cleanly on idle sweeps up to maxIdleDelayMs and snaps back on active work", async () => {
    const timers = stubTimers();
    let isActive = false;
    const close = startKabiroLifecycle(
      makeLifecycleApp({
        deliveryController: {
          sweep: async () => (isActive ? { processed: 1 } : false),
          close: async () => {},
        },
      }).application,
    );
    try {
      await timers.flushMicrotasks();
      for (const e of timers.pending()) if (e.delay !== 5_000) e.cancelled = true;
      const delays: number[] = [];
      for (let i = 0; i < 5; i++) {
        if (i === 4) isActive = true;
        const next = timers.pending()[0];
        if (next) {
          delays.push(next.delay);
          next.cancelled = true;
          next.fn();
        }
        await timers.flushMicrotasks();
      }
      expect(delays).toEqual([5_000, 10_000, 20_000, 30_000, 30_000]);
      expect(timers.pending()[0]?.delay).toBe(5_000);
    } finally {
      await close();
      timers.restore();
    }
  });

  test.each([
    ["all false -> backoff", [false, false, false] as const, 20_000],
    ["one true -> fast cadence", [false, true, false] as const, 5_000],
    ["undefined -> fail-idle backoff", [false, undefined, false] as const, 20_000],
  ])("lane backoff respects task outcomes (%s)", async (_label, outcomes, expectedDelay) => {
    const timers = stubTimers();
    const close = startKabiroLifecycle(
      makeLifecycleApp({
        deliveryController: { sweep: async () => outcomes[0], close: async () => {} },
        agentController: {
          dispatchReadyPending: async () => outcomes[1],
          recoverRetainedStops: async () => outcomes[2],
          shutdown: async () => {},
        },
      }).application,
    );
    try {
      await timers.flushMicrotasks();
      for (const e of timers.pending()) if (e.delay !== 5_000) e.cancelled = true;
      for (let i = 0; i < 2; i++) {
        const next = timers.pending()[0];
        if (next) {
          next.cancelled = true;
          next.fn();
        }
        await timers.flushMicrotasks();
      }
      expect(timers.pending()[0]?.delay).toBe(expectedDelay);
    } finally {
      await close();
      timers.restore();
    }
  });

  test("gates startup recovery on readiness, aborts if closed early, and drains all subsystems on shutdown", async () => {
    const f1 = makeLifecycleApp({}, true);
    let ready = false;
    const close1 = startKabiroLifecycle(f1.application, async () => ready);
    try {
      await Bun.sleep(20);
      expect(f1.calls).toEqual([]);
      ready = true;
      const deadline = Date.now() + 2_500;
      while (!f1.calls.length && Date.now() < deadline) await Bun.sleep(10);
      expect(f1.calls.filter((v) => v === "runtime-recovery")).toHaveLength(1);
    } finally {
      await close1();
    }

    const f2 = makeLifecycleApp({}, true);
    const pendingReady = Promise.withResolvers<boolean>();
    const close2 = startKabiroLifecycle(f2.application, () => pendingReady.promise);
    await Bun.sleep(10);
    const closing2 = close2();
    pendingReady.resolve(true);
    await closing2;
    expect(f2.calls).toEqual([]);

    const finish = Promise.withResolvers<void>();
    const finishSetup = Promise.withResolvers<void>();
    const closed: string[] = [];
    const base = makeLifecycleApp();
    const close3 = startKabiroLifecycle({
      ...base.application,
      deliveryController: {
        sweep: async () => finish.promise,
        close: async () => void closed.push("delivery"),
      },
      buildBrowserController: { reconcileCleanup: async () => finish.promise },
      monitoringWorker: {
        sweep: async () => false,
        close: async () => {
          closed.push("monitoring");
          await finish.promise;
        },
      },
      knowledgeController: { ...base.observer, close: async () => void closed.push("wiki") },
      setupReadiness: {
        close: async () => {
          closed.push("setup");
          await finishSetup.promise;
        },
      },
      workspaceCommands: {
        close: async () => {
          closed.push("commands");
          await finish.promise;
        },
      },
    } as unknown as Parameters<typeof startKabiroLifecycle>[0]);
    try {
      await Bun.sleep(10);
      let drained = false;
      const pending = close3().then(() => {
        drained = true;
      });
      expect(close3()).toBe(close3());
      await Bun.sleep(10);
      expect(drained).toBe(false);
      finish.resolve();
      await Bun.sleep(10);
      expect(drained).toBe(false);
      finishSetup.resolve();
      await pending;
      expect(closed.sort()).toEqual(["commands", "delivery", "monitoring", "setup", "wiki"]);
    } finally {
      finish.resolve();
      finishSetup.resolve();
      await close3();
    }
  });
});

describe("createStartupDispatchGate, bootstrap, page hints, and transport", () => {
  test("startup gate enforces TLS, startup identity, coalescing, and origin validation", async () => {
    const blocked = spyOn(globalThis, "fetch").mockRejectedValue(new Error("No request admitted"));
    try {
      expect(
        await createStartupDispatchGate({
          required: false,
          origin: "http://127.0.0.1:3000",
          startupID: "s",
        })(),
      ).toBe(true);
      expect(blocked).not.toHaveBeenCalled();
    } finally {
      blocked.mockRestore();
    }

    await withTempDir("kabiro-startup-dispatch-", async (dir) => {
      const caFile = join(dir, "public-ca.pem");
      await writeFile(caFile, "Owned public CA");

      let state = "unrouted";
      let calls = 0;
      const spy = spyOn(globalThis, "fetch").mockImplementation(
        asFetch(async (url, opts) => {
          calls++;
          expect(opts).toMatchObject({ tls: { ca: "Owned public CA" }, redirect: "error" });
          if (String(url).startsWith("https://native.example.test/"))
            return new Response("ready", {
              headers: { "x-open-kabiro": "ready", "x-open-kabiro-startup": "current" },
            });
          if (state === "network") throw new Error("network");
          if (state === "unrouted") return new Response("Not found", { status: 404 });
          if (state === "bootstrap") return new Response("Not ready", { status: 503 });
          if (state === "redirect") return new Response(null, { status: 302 });
          return new Response("ready", {
            headers: {
              "x-open-kabiro": state === "missing-identity" ? "other" : "ready",
              "x-open-kabiro-startup": state === "old-startup" ? "previous" : "current",
            },
          });
        }),
      );
      try {
        expect(
          await createStartupDispatchGate({
            required: true,
            origin: "http://127.0.0.1:58000",
            nativeBinding: { connectorURL: "wss://native.example.test/internal/runtime-connect" },
            startupID: "current",
            caFile,
          })(),
        ).toBe(true);

        const ready = createStartupDispatchGate({
          required: true,
          origin: "https://kabiro.example.test",
          startupID: "current",
          caFile,
        });
        for (state of [
          "unrouted",
          "network",
          "bootstrap",
          "redirect",
          "old-startup",
          "missing-identity",
        ])
          expect(await ready()).toBe(false);
        state = "current";
        const [one, two] = [ready(), ready()];
        expect(one).toBe(two);
        expect(await one).toBe(true);
        const observed = calls;
        expect(await ready()).toBe(true);
        expect(calls).toBe(observed);
      } finally {
        spy.mockRestore();
      }

      for (const badOrigin of [
        "http://kabiro.example.test",
        "https://kabiro.example.test/path",
        "https://other@kabiro.example.test",
      ])
        expect(() =>
          createStartupDispatchGate({
            required: true,
            origin: badOrigin,
            startupID: "current",
            caFile,
          }),
        ).toThrow();
      expect(() =>
        createStartupDispatchGate({
          required: true,
          origin: "https://kabiro.example.test",
          startupID: "current",
        }),
      ).not.toThrow();
      await writeFile(caFile, "");
      expect(() =>
        createStartupDispatchGate({
          required: true,
          origin: "https://kabiro.example.test",
          startupID: "current",
          caFile,
        }),
      ).toThrow("nonempty public CA");
    });
  });

  test("invalid native installation fails before DB bootstrap; page hints & shell security headers match", async () => {
    let connections = 0;
    const listener = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        open(s) {
          connections++;
          s.end();
        },
        data(s) {
          s.end();
        },
      },
    });
    const child = Bun.spawn(
      [
        process.execPath,
        "--no-env-file",
        "-e",
        `let network=0;globalThis.fetch=async()=>{network++;throw Error("Unexpected network");};
const {createKabiroApplication}=await import(${JSON.stringify(resolve(import.meta.dir, "application.ts"))});
try{await createKabiroApplication();process.exitCode=1;}catch(e){console.log(JSON.stringify({message:e.message,network}));}`,
      ],
      {
        env: {
          PATH: process.env["PATH"],
          NODE_ENV: "test",
          DATABASE_URL: `postgres://owned:owned@127.0.0.1:${listener.port}/owned`,
          KABIRO_AUTH_SECRET: "owned-test-signing-secret-not-a-real-credential",
          KABIRO_FORGEJO_API_URL: "https://forge.example.invalid",
          KABIRO_FORGEJO_OWNER: "owned",
          KABIRO_FORGEJO_TOKEN: "owned",
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    try {
      const [stdout, stderr, status] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      expect(status, stderr).toBe(0);
      expect(JSON.parse(stdout.trim())).toEqual({
        message: "Kabiro requires its Substrate installation configuration",
        network: 0,
      });
      expect(connections).toBe(0);
    } finally {
      if (child.exitCode === null) child.kill("SIGKILL");
      listener.stop(true);
    }

    await withTempDir("kabiro-hints-", async (root) => {
      await mkdir(`${root}/assets`);
      for (const name of [
        "inter-latin-wght-normal-Q1w2E3r4.woff2",
        "inter-latin-ext-wght-normal-Q1w2E3r4.woff2",
        "kabiro-AbCd1234.js",
      ])
        await writeFile(`${root}/assets/${name}`, "x");
      expect(createPageHint(root)).toBe(
        '</assets/inter-latin-wght-normal-Q1w2E3r4.woff2>; rel=preload; as=font; type="font/woff2"; crossorigin',
      );
      expect(createPageHint(resolve(root, "missing"))).toBeUndefined();

      for (const [origin, expectedHsts] of [
        ["https://kabiro.example.com", "max-age=31536000; includeSubDomains"],
        ["http://127.0.0.1:3000", null],
      ] as const) {
        const assets = createStaticAssets(
          root,
          async () =>
            new Response("<!doctype html><html><body>Kabiro</body></html>", {
              headers: { "content-type": "text/html; charset=utf-8" },
            }),
          { kabiroOrigin: origin },
        );
        const res = await assets(new Request(`${origin}/`, { headers: { accept: "text/html" } }));
        expect(res.headers.get("cache-control")).toBe("no-store, no-transform");
        expect(res.headers.get("x-frame-options")).toBe("DENY");
        expect(res.headers.get("content-security-policy")).toBe(
          "frame-ancestors 'none'; base-uri 'self'; object-src 'none'",
        );
        expect(res.headers.get("strict-transport-security")).toBe(expectedHsts);
      }
    });
  });

  test.each([
    [
      "EADDRNOTAVAIL",
      Object.assign(new Error("listen EADDRNOTAVAIL ::1"), { code: "EADDRNOTAVAIL" }),
      true,
    ],
    [
      "EAFNOSUPPORT",
      Object.assign(new Error("listen EAFNOSUPPORT ::1"), { code: "EAFNOSUPPORT" }),
      true,
    ],
    [
      "EPROTONOSUPPORT",
      Object.assign(new Error("listen EPROTONOSUPPORT ::1"), { code: "EPROTONOSUPPORT" }),
      true,
    ],
    ["Failed to start server", new Error("Failed to start server"), true],
    [
      "EADDRINUSE",
      Object.assign(new Error("Failed to start server. Is port 3000 in use?"), {
        code: "EADDRINUSE",
      }),
      false,
    ],
  ] as const)(
    "startKabiroTransport(0.0.0.0) handles ::1 bind error (%s)",
    (_name, error, shouldContinue) => {
      let stoppedPrimary = false;
      const fakePrimary = {
        port: 4321,
        hostname: "0.0.0.0",
        stop: async (closeActive?: boolean) => {
          if (closeActive) stoppedPrimary = true;
        },
      } as unknown as ReturnType<typeof Bun.serve>;
      let calls = 0;
      const serveSpy = spyOn(Bun, "serve").mockImplementation(() =>
        ++calls === 1
          ? fakePrimary
          : (() => {
              throw error;
            })(),
      );
      const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
      const app = {
        kabiroHost: "0.0.0.0",
        kabiroPort: "0",
        kabiroOrigin: "http://127.0.0.1:0",
        staticAssets: async () => new Response("ok"),
      } as never;
      try {
        if (shouldContinue) {
          expect(startKabiroTransport(app)).toEqual([fakePrimary]);
          expect(stoppedPrimary).toBe(false);
        } else {
          expect(() => startKabiroTransport(app)).toThrow();
          expect(stoppedPrimary).toBe(true);
        }
      } finally {
        serveSpy.mockRestore();
        warnSpy.mockRestore();
      }
    },
  );

  test("stopKabiroServers force-closes after timeout and WS upgrade CommandError returns JSON status", async () => {
    const fast: boolean[] = [];
    await stopKabiroServers([{ stop: async (c?: boolean) => void fast.push(Boolean(c)) }], 500);
    expect(fast).toEqual([false]);

    const hanging: boolean[] = [];
    const rel = Promise.withResolvers<void>();
    await stopKabiroServers(
      [
        {
          stop: (c?: boolean) => {
            hanging.push(Boolean(c));
            if (c) {
              rel.resolve();
              return Promise.resolve();
            }
            return rel.promise;
          },
        },
      ],
      25,
    );
    expect(hanging).toEqual([false, true]);

    const servers = startKabiroTransport({
      kabiroHost: "127.0.0.1",
      kabiroPort: "0",
      kabiroOrigin: "http://127.0.0.1:0",
      database: {} as never,
      kabiroAuth: {} as never,
      requireSession: async () => null,
      accessController: {} as never,
      developerIDEEdge: {
        matches: () => false,
        open: () => {},
        message: () => {},
        close: () => {},
      } as never,
      runtimeAccess: {
        authorize: async () => {
          throw new CommandError("forbidden", "Runtime access denied");
        },
      } as never,
      runtimeController: {} as never,
      runtimeHub: {} as never,
      runtimeReady: async () => true,
      startFetch: async () => new Response("ok"),
      staticAssets: async () => new Response("ok"),
      serverFunctionEndpoint: async () => new Response("ok"),
    } as never);
    try {
      const res = await fetch(
        `http://127.0.0.1:${servers[0]?.port}/runtime/11111111-1111-4111-8111-111111111111/app`,
        {
          headers: {
            upgrade: "websocket",
            connection: "Upgrade",
            "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
            "sec-websocket-version": "13",
          },
        },
      );
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "Runtime access denied" });
    } finally {
      await stopKabiroServers(servers, 500);
    }
  });

  test("workspace SSH gateway drains stdout/stderr and restarts on unexpected exit", async () => {
    await withTempDir("kabiro-ssh-gw-sup-", async (dir) => {
      const countFile = join(dir, "launches.txt");
      const scriptPath = join(dir, "fake-connector.sh");
      await writeFile(
        scriptPath,
        `#!/usr/bin/env bash
set -euo pipefail
cat >/dev/null
COUNT=0; [ -f ${JSON.stringify(countFile)} ] && COUNT=$(cat ${JSON.stringify(countFile)})
COUNT=$((COUNT + 1)); echo "$COUNT" > ${JSON.stringify(countFile)}
printf '{"listenAddr":"127.0.0.1:2222","hostKeyFingerprint":"SHA256:fake-%s"}\\n' "$COUNT"
head -c 131072 /dev/zero | tr '\\0' 'o'
head -c 131072 /dev/zero | tr '\\0' 'e' >&2
[ "$COUNT" -eq 1 ] && { echo "simulated crash" >&2; exit 1; }
trap 'exit 0' TERM INT
while true; do sleep 0.05; done
`,
      );
      await chmod(scriptPath, 0o755);
      const errSpy = spyOn(console, "error").mockImplementation(() => {});
      const infoSpy = spyOn(console, "info").mockImplementation(() => {});
      const gateway = createWorkspaceSSHGateway({
        database: {} as never,
        sshKeys: { resolveUserByFingerprint: async () => null },
        runtimeHub: { ready: () => false, sourceConnected: () => false },
        runtimeController: {} as never,
        runtimeAccess: { issue: async () => "tok" },
        kabiroOrigin: "http://127.0.0.1:3000",
      });
      try {
        const handle = await gateway.startProcess({
          httpPort: 3000,
          listenPort: 2222,
          binaryPath: scriptPath,
          restartBackoffBaseMs: 25,
          restartBackoffMaxMs: 100,
        });
        expect(handle.hostKeyFingerprint).toBe("SHA256:fake-1");
        const deadline = Date.now() + 5_000;
        while (Date.now() < deadline && handle.hostKeyFingerprint !== "SHA256:fake-2")
          await Bun.sleep(20);
        expect(Number((await readFile(countFile, "utf8")).trim())).toBe(2);
        expect(handle.hostKeyFingerprint).toBe("SHA256:fake-2");
        expect(errSpy.mock.calls.flat().join(" ")).toContain("exited unexpectedly");
        await handle.stop();
      } finally {
        await gateway.close();
        errSpy.mockRestore();
        infoSpy.mockRestore();
      }
    });
  });
});
