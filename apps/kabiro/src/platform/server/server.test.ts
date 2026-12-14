import { describe, expect, spyOn, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { DatabaseTransaction } from "#db/client";
import { createWorkspaceSSHGateway } from "../../coding/workspace/ssh-gateway";
import { CommandError } from "../../shared/command-error";
import { readServerConfig } from "./config";
import { createStartupDispatchGate, startKabiroLifecycle } from "./lifecycle";
import { createPageHint, createStaticAssets } from "./static-assets";
import { startKabiroTransport, stopKabiroServers } from "./transport";
import { createWiringHooks } from "./wiring-hooks";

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

describe("readServerConfig", () => {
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

    expect(() => readServerConfig({})).toThrow("Configure Kabiro Forgejo API");
    expect(() => readServerConfig({ KABIRO_FORGEJO_API_URL: "http://127.0.0.1:3001" })).toThrow(
      "Configure Kabiro Forgejo owner and token",
    );
    expect(() => readServerConfig({ ...baseEnv, KABIRO_HOST: "0.0.0.0" })).toThrow(
      "KABIRO_AUTH_SECRET and KABIRO_ADMIN_PASSWORD are required outside a loopback listener",
    );
    expect(
      readServerConfig({
        ...baseEnv,
        KABIRO_HOST: "0.0.0.0",
        KABIRO_AUTH_SECRET: "secret",
        KABIRO_ADMIN_PASSWORD: "password",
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
});

describe("createWiringHooks", () => {
  test("fails explicitly before registration, blocks duplicates, and preserves stopCoding optional/required behavior", async () => {
    const hooks = createWiringHooks();
    const fakeSql = {} as DatabaseTransaction;
    expect(() =>
      hooks.admitTechnical(fakeSql, {
        commandID: "cmd-1",
        projectID: "proj-1",
        ticketID: "tkt-1",
        userID: "user-1",
        sourceCommit: "abc",
      }),
    ).toThrow('Kabiro wiring hook "admitTechnical" was invoked before registration');

    await expect(hooks.stopCoding("chg-1")).rejects.toMatchObject({
      code: "unavailable",
      message: "Coding Stop is not ready; compute was retained",
    });
    try {
      await hooks.stopCoding("chg-1");
    } catch (error) {
      expect(error).toBeInstanceOf(CommandError);
    }

    hooks.registerAdmitTechnical(async () => ({}));
    expect(() => hooks.registerAdmitTechnical(async () => ({}))).toThrow(
      'Kabiro wiring hook "admitTechnical" is already registered',
    );

    const order: string[] = [];
    hooks.onRuntimeActivity();
    await hooks.onRuntimeReady("att-early");
    await hooks.dispatchPendingCoding("chg-early");
    expect(await hooks.stopCoding("chg-early", true)).toBeUndefined();

    hooks.registerAgent({
      stopCoding: async (id) => void order.push(`stop:${id}`),
      onRuntimeActivity: () => void order.push("activity"),
      onRuntimeReady: async (id) => void order.push(`agent:${id}`),
      dispatchPendingCoding: async (id) => void order.push(`dispatch:${id}`),
    });
    hooks.onRuntimeActivity();
    await hooks.onRuntimeReady("att-1");
    await hooks.dispatchPendingCoding("chg-1");
    await hooks.stopCoding("chg-1");
    expect(order).toEqual(["activity", "agent:att-1", "dispatch:chg-1", "stop:chg-1"]);
  });
});

describe("background job scheduling via startKabiroLifecycle", () => {
  function stubTimers() {
    type Scheduled = { fn: () => void; delay: number; cancelled: boolean };
    const scheduled: Scheduled[] = [];
    const setSpy = spyOn(globalThis, "setTimeout").mockImplementation(((
      fn: (...args: unknown[]) => void,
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
      handle: { entry?: Scheduled } | undefined,
    ) => {
      if (handle?.entry) handle.entry.cancelled = true;
    }) as typeof clearTimeout);
    return {
      scheduled,
      async flushMicrotasks() {
        for (let i = 0; i < 60; i++) await Promise.resolve();
      },
      pending() {
        return scheduled.filter((item) => !item.cancelled);
      },
      restore() {
        setSpy.mockRestore();
        clearSpy.mockRestore();
      },
    };
  }

  function minimalLifecycleApp(overrides: Record<string, unknown> = {}) {
    const idle = async () => false;
    const noop = {
      start: idle,
      close: idle,
      recover: idle,
      sweep: idle,
      drain: idle,
      repair: idle,
      reconcile: idle,
      reclaimStorage: idle,
      drainComputeWaits: idle,
      dispatchReadyPending: idle,
      recoverRetainedStops: idle,
      reconcileCleanup: idle,
      shutdown: idle,
      renew: idle,
      pruneRetention: idle,
    };
    const names = [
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
    ];
    return {
      ...Object.fromEntries(names.map((name) => [name, noop])),
      observeRecoveredRuntimes() {},
      ...overrides,
    } as unknown as Parameters<typeof startKabiroLifecycle>[0];
  }

  test("drains in-flight work on idempotent close, logs redacted failures, and enforces per-task everyMs cadence", async () => {
    const entered = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    let calls = 0;
    const timers = stubTimers();
    try {
      const close = startKabiroLifecycle(
        minimalLifecycleApp({
          deliveryController: {
            sweep: async () => {
              calls++;
              entered.resolve();
              await finish.promise;
            },
            close: async () => {},
          },
        }),
      );
      await entered.promise;
      await timers.flushMicrotasks();
      expect(calls).toBe(1);
      let closed = false;
      const closing = close().then(() => {
        closed = true;
      });
      expect(close()).toBe(close());
      await timers.flushMicrotasks();
      expect(closed).toBe(false);
      finish.resolve();
      await closing;
      expect(closed).toBe(true);
      expect(calls).toBe(1);
    } finally {
      timers.restore();
    }

    const log = spyOn(console, "error").mockImplementation(() => {});
    const timers2 = stubTimers();
    const laneOrder: string[] = [];
    let errCalls = 0;
    let slowRuns = 0;
    let fastRuns = 0;
    const close2 = startKabiroLifecycle(
      minimalLifecycleApp({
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
      }),
    );
    try {
      await timers2.flushMicrotasks();
      // Trigger the 10s monitoring lane twice more without advancing 15s for releaseController.recover.
      for (let i = 0; i < 2; i++) {
        const next = timers2.pending().find((entry) => entry.delay === 10_000);
        expect(next).toBeDefined();
        if (next) {
          next.cancelled = true;
          next.fn();
        }
        await timers2.flushMicrotasks();
      }
      expect(errCalls).toBeGreaterThanOrEqual(2);
      const logged = log.mock.calls.flat().join(" ");
      expect(logged).toContain("Input observation failed");
      expect(logged).toContain("provider refused");
      expect(logged).not.toContain("sk-secret-value");
      expect(slowRuns).toBe(1);
      expect(fastRuns).toBe(3);
      expect(laneOrder.slice(0, 2)).toEqual(["fast", "slow"]);
    } finally {
      await close2();
      timers2.restore();
      log.mockRestore();
    }
  });

  test("backs off smoothly on clean idle sweeps up to maxIdleDelayMs and snaps back when active work appears", async () => {
    const timers = stubTimers();
    let isActive = false;
    const close = startKabiroLifecycle(
      minimalLifecycleApp({
        deliveryController: {
          sweep: async () => (isActive ? { processed: 1 } : false),
          close: async () => {},
        },
      }),
    );
    try {
      await timers.flushMicrotasks();
      const delays: number[] = [];
      // Track only lane 0 (5_000ms base delay, maxIdleDelayMs: 30_000).
      for (const entry of timers.pending()) {
        if (entry.delay !== 5_000) entry.cancelled = true;
      }
      const stepDeliveryLane = async () => {
        const next = timers.pending()[0];
        expect(next).toBeDefined();
        if (!next) return;
        delays.push(next.delay);
        next.cancelled = true;
        next.fn();
        await timers.flushMicrotasks();
      };
      await stepDeliveryLane(); // idle streak 1 -> 5_000
      await stepDeliveryLane(); // idle streak 2 -> 10_000
      await stepDeliveryLane(); // idle streak 3 -> 20_000
      await stepDeliveryLane(); // idle streak 4 -> 30_000 (capped)
      isActive = true;
      await stepDeliveryLane(); // active sweep -> snaps back to 5_000
      const snapped = timers.pending()[0]?.delay;
      expect(delays).toEqual([5_000, 10_000, 20_000, 30_000, 30_000]);
      expect(snapped).toBe(5_000);
    } finally {
      await close();
      timers.restore();
    }
  });

  test.each([
    {
      name: "all tasks return false (idle backoff engages)",
      outcomes: [false, false, false] as const,
      expectBackoff: true,
    },
    {
      name: "one task returns true (stays at fast cadence)",
      outcomes: [false, true, false] as const,
      expectBackoff: false,
    },
    {
      name: "one task returns undefined / void (fail-idle backoff engages)",
      outcomes: [false, undefined, false] as const,
      expectBackoff: true,
    },
  ])("lane backoff respects task outcomes: $name", async ({ outcomes, expectBackoff }) => {
    const timers = stubTimers();
    const close = startKabiroLifecycle(
      minimalLifecycleApp({
        deliveryController: {
          sweep: async () => outcomes[0],
          close: async () => {},
        },
        agentController: {
          dispatchReadyPending: async () => outcomes[1],
          recoverRetainedStops: async () => outcomes[2],
          shutdown: async () => {},
        },
      }),
    );
    try {
      await timers.flushMicrotasks();
      for (const entry of timers.pending()) {
        if (entry.delay !== 5_000) entry.cancelled = true;
      }
      // Advance 2 ticks on lane 0 so idleStreak reaches 2 (delay doubles from 5_000 to 10_000).
      for (let i = 0; i < 2; i++) {
        const next = timers.pending()[0];
        expect(next).toBeDefined();
        if (next) {
          next.cancelled = true;
          next.fn();
        }
        await timers.flushMicrotasks();
      }
      const nextDelay = timers.pending()[0]?.delay;
      expect(nextDelay).toBe(expectBackoff ? 20_000 : 5_000);
    } finally {
      await close();
      timers.restore();
    }
  });
});

describe("startKabiroLifecycle", () => {
  const serviceNames = [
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
  ];

  function makeApp(overrides: Record<string, unknown> = {}, recordWork = true) {
    const calls: string[] = [];
    const idle = async () => {};
    const work = recordWork
      ? async () => {
          calls.push("work");
        }
      : idle;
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
    };
    return {
      calls,
      observer,
      application: {
        ...Object.fromEntries(serviceNames.map((name) => [name, observer])),
        observeRecoveredRuntimes() {
          calls.push("runtime-recovery");
        },
        ...overrides,
      } as unknown as Parameters<typeof startKabiroLifecycle>[0],
    };
  }

  test("gates startup recovery on callback readiness, aborts cleanly if closed early, and ignores retired image producer", async () => {
    const f1 = makeApp();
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

    const f2 = makeApp();
    const pendingReady = Promise.withResolvers<boolean>();
    const close2 = startKabiroLifecycle(f2.application, () => pendingReady.promise);
    await Bun.sleep(10);
    const closing = close2();
    pendingReady.resolve(true);
    await closing;
    expect(f2.calls).toEqual([]);

    let producers = 0;
    const f3 = makeApp({
      projectPreparation: {
        async drain() {
          producers++;
        },
      },
    });
    const close3 = startKabiroLifecycle(f3.application);
    try {
      await Bun.sleep(2_100);
      expect(producers).toBe(0);
    } finally {
      await close3();
    }
  });

  test("drains Delivery, Monitoring, Browser cleanup, Setup, and Workspace commands before shutdown completes", async () => {
    const finish = Promise.withResolvers<void>();
    const finishSetup = Promise.withResolvers<void>();
    const closed: string[] = [];
    let deliveries = 0;
    let monitoring = 0;
    let browserCleanups = 0;
    const base = makeApp({}, false);
    const application = {
      ...base.application,
      deliveryController: {
        sweep: async () => {
          deliveries++;
          await finish.promise;
        },
        close: async () => void closed.push("delivery"),
      },
      buildBrowserController: {
        reconcileCleanup: async () => {
          browserCleanups++;
          await finish.promise;
        },
      },
      monitoringWorker: {
        sweep: async () => void monitoring++,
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
    } as unknown as Parameters<typeof startKabiroLifecycle>[0];
    const close = startKabiroLifecycle(application);
    try {
      await Bun.sleep(10);
      expect({ deliveries, monitoring, browserCleanups }).toEqual({
        deliveries: 1,
        monitoring: 1,
        browserCleanups: 1,
      });
      let drained = false;
      const pending = close().then(() => {
        drained = true;
      });
      expect(close()).toBe(close());
      await Bun.sleep(10);
      for (const name of ["monitoring", "wiki", "commands", "setup"])
        expect(closed).toContain(name);
      expect(drained).toBe(false);
      finish.resolve();
      await Bun.sleep(10);
      expect(drained).toBe(false);
      finishSetup.resolve();
      await pending;
      expect(closed.sort()).toEqual(["commands", "delivery", "monitoring", "setup", "wiki"]);
      expect(deliveries).toBe(1);
      expect(browserCleanups).toBe(1);
    } finally {
      finish.resolve();
      finishSetup.resolve();
      await close();
    }
  });
});

describe("createStartupDispatchGate", () => {
  test("skips probe when not required, uses native HTTPS binding, enforces TLS/startup identity, and coalesces concurrent calls", async () => {
    const blocked = spyOn(globalThis, "fetch").mockRejectedValue(new Error("No request admitted"));
    try {
      expect(
        await createStartupDispatchGate({
          required: false,
          origin: "http://127.0.0.1:3000",
          startupID: "source",
        })(),
      ).toBe(true);
      expect(blocked).not.toHaveBeenCalled();
    } finally {
      blocked.mockRestore();
    }

    await withTempDir("kabiro-startup-dispatch-", async (dir) => {
      const caFile = join(dir, "public-ca.pem");
      const ca = "Owned public CA";
      await writeFile(caFile, ca);

      const nativeSpy = spyOn(globalThis, "fetch").mockImplementation(
        asFetch(async (url, options) => {
          expect(String(url)).toBe(
            "https://native.example.test/health/ready?installation=complete",
          );
          expect(options).toMatchObject({ tls: { ca }, redirect: "error" });
          return new Response("ready", {
            headers: { "x-open-kabiro": "ready", "x-open-kabiro-startup": "current" },
          });
        }),
      );
      try {
        const ready = createStartupDispatchGate({
          required: true,
          origin: "http://127.0.0.1:58000",
          nativeBinding: { connectorURL: "wss://native.example.test/internal/runtime-connect" },
          startupID: "current",
          caFile,
        });
        expect(await ready()).toBe(true);
        expect(nativeSpy).toHaveBeenCalledTimes(1);
      } finally {
        nativeSpy.mockRestore();
      }

      let state = "unrouted";
      let calls = 0;
      const gateSpy = spyOn(globalThis, "fetch").mockImplementation(
        asFetch(async (url, options) => {
          calls++;
          expect(String(url)).toBe(
            "https://kabiro.example.test/health/ready?installation=complete",
          );
          expect(options).toMatchObject({ tls: { ca }, redirect: "error" });
          expect(options?.signal).toBeInstanceOf(AbortSignal);
          if (state === "network" || state === "TLS") throw new Error(state);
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
        const ready = createStartupDispatchGate({
          required: true,
          origin: "https://kabiro.example.test",
          startupID: "current",
          caFile,
        });
        for (state of [
          "unrouted",
          "network",
          "TLS",
          "bootstrap",
          "redirect",
          "old-startup",
          "missing-identity",
        ])
          expect(await ready()).toBe(false);
        state = "current";
        expect(await ready()).toBe(true);
        const observed = calls;
        expect(await ready()).toBe(true);
        expect(calls).toBe(observed);
      } finally {
        gateSpy.mockRestore();
      }

      const pending = Promise.withResolvers<Response>();
      const coalesceSpy = spyOn(globalThis, "fetch").mockImplementation(
        asFetch(() => pending.promise),
      );
      try {
        const ready = createStartupDispatchGate({
          required: true,
          origin: "https://kabiro.example.test",
          startupID: "current",
          caFile,
        });
        const one = ready();
        const two = ready();
        expect(one).toBe(two);
        expect(coalesceSpy).toHaveBeenCalledTimes(1);
        pending.resolve(
          new Response("ready", {
            headers: { "x-open-kabiro": "ready", "x-open-kabiro-startup": "current" },
          }),
        );
        expect(await one).toBe(true);
        expect(await two).toBe(true);
      } finally {
        pending.resolve(new Response(null, { status: 503 }));
        coalesceSpy.mockRestore();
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
      // Omitting caFile is allowed for public WebPKI TLS (e.g. Let's Encrypt ACME).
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
});

describe("application bootstrap and page hints", () => {
  test("invalid native installation fails before database bootstrap or optional network work", async () => {
    let connections = 0;
    const listener = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        open(socket) {
          connections++;
          socket.end();
        },
        data(socket) {
          socket.end();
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
try {await createKabiroApplication();process.exitCode=1;}
catch(error){console.log(JSON.stringify({message:error.message,network}));}`,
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
    const timeout = setTimeout(() => child.kill("SIGKILL"), 5000);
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
      clearTimeout(timeout);
      if (child.exitCode === null) child.kill("SIGKILL");
      await child.exited;
      listener.stop(true);
    }
  });

  test("page hints preload only the primary Latin variable font", async () => {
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
    });
  });

  test.each([
    {
      origin: "https://kabiro.example.com",
      expectedHsts: "max-age=31536000; includeSubDomains",
    },
    {
      origin: "http://127.0.0.1:3000",
      expectedHsts: null,
    },
  ])(
    "HTML shell responses for $origin include required security headers",
    async ({ origin, expectedHsts }) => {
      await withTempDir("kabiro-shell-headers-", async (root) => {
        const assets = createStaticAssets(
          root,
          async () =>
            new Response("<!doctype html><html><body>Kabiro</body></html>", {
              headers: { "content-type": "text/html; charset=utf-8" },
            }),
          { kabiroOrigin: origin },
        );
        const response = await assets(
          new Request(`${origin}/`, { headers: { accept: "text/html" } }),
        );
        expect(response.status).toBe(200);
        expect(response.headers.get("cache-control")).toBe("no-store, no-transform");
        expect(response.headers.get("x-accel-buffering")).toBe("no");
        expect(response.headers.get("x-content-type-options")).toBe("nosniff");
        expect(response.headers.get("x-frame-options")).toBe("DENY");
        expect(response.headers.get("referrer-policy")).toBe("strict-origin-when-cross-origin");
        expect(response.headers.get("content-security-policy")).toBe(
          "frame-ancestors 'none'; base-uri 'self'; object-src 'none'",
        );
        expect(response.headers.get("strict-transport-security")).toBe(expectedHsts);
      });
    },
  );
});

describe("transport startup, shutdown, and WebSocket error handling", () => {
  test.each([
    {
      name: "EADDRNOTAVAIL",
      error: Object.assign(new Error("listen EADDRNOTAVAIL ::1"), { code: "EADDRNOTAVAIL" }),
      shouldContinue: true,
    },
    {
      name: "EAFNOSUPPORT",
      error: Object.assign(new Error("listen EAFNOSUPPORT ::1"), { code: "EAFNOSUPPORT" }),
      shouldContinue: true,
    },
    {
      name: "EPROTONOSUPPORT",
      error: Object.assign(new Error("listen EPROTONOSUPPORT ::1"), { code: "EPROTONOSUPPORT" }),
      shouldContinue: true,
    },
    {
      name: "Failed to start server",
      error: new Error("Failed to start server"),
      shouldContinue: true,
    },
    {
      name: "EADDRINUSE",
      error: Object.assign(new Error("Failed to start server. Is port 3000 in use?"), {
        code: "EADDRINUSE",
      }),
      shouldContinue: false,
    },
  ])(
    "startKabiroTransport(0.0.0.0) handles companion ::1 bind error ($name)",
    ({ error, shouldContinue }) => {
      let stoppedPrimary = false;
      const fakePrimary = {
        port: 4321,
        hostname: "0.0.0.0",
        stop(closeActive?: boolean) {
          if (closeActive) stoppedPrimary = true;
          return Promise.resolve();
        },
      } as unknown as ReturnType<typeof Bun.serve>;
      let calls = 0;
      const serveSpy = spyOn(Bun, "serve").mockImplementation(() => {
        calls++;
        if (calls === 1) return fakePrimary;
        throw error;
      });
      const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
      const minimalTransportApp = {
        kabiroHost: "0.0.0.0",
        kabiroPort: "0",
        kabiroOrigin: "http://127.0.0.1:0",
        staticAssets: async () => new Response("ok"),
      } as never;
      try {
        if (shouldContinue) {
          const listeners = startKabiroTransport(minimalTransportApp);
          expect(listeners).toEqual([fakePrimary]);
          expect(stoppedPrimary).toBe(false);
          expect(warnSpy).toHaveBeenCalledTimes(1);
        } else {
          expect(() => startKabiroTransport(minimalTransportApp)).toThrow();
          expect(stoppedPrimary).toBe(true);
        }
      } finally {
        serveSpy.mockRestore();
        warnSpy.mockRestore();
      }
    },
  );

  test("stopKabiroServers drains gracefully with stop(false) and force-closes after timeout", async () => {
    const fastCalls: boolean[] = [];
    await stopKabiroServers(
      [
        {
          async stop(closeActive?: boolean) {
            fastCalls.push(Boolean(closeActive));
          },
        },
      ],
      500,
    );
    expect(fastCalls).toEqual([false]);

    const hangingCalls: boolean[] = [];
    const releaseDrain = Promise.withResolvers<void>();
    await stopKabiroServers(
      [
        {
          stop(closeActive?: boolean) {
            hangingCalls.push(Boolean(closeActive));
            if (closeActive) {
              releaseDrain.resolve();
              return Promise.resolve();
            }
            return releaseDrain.promise;
          },
        },
      ],
      25,
    );
    expect(hangingCalls).toEqual([false, true]);
  });

  test("WebSocket upgrade CommandError returns clean JSON status instead of 500", async () => {
    const attemptID = "11111111-1111-4111-8111-111111111111";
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
      const port = servers[0]?.port;
      if (!port) throw new Error("Missing listener port");
      const response = await fetch(`http://127.0.0.1:${port}/runtime/${attemptID}/app`, {
        headers: {
          upgrade: "websocket",
          connection: "Upgrade",
          "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
          "sec-websocket-version": "13",
        },
      });
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: "Runtime access denied" });
    } finally {
      await stopKabiroServers(servers, 500);
    }
  });
});

describe("workspace SSH gateway subprocess supervision", () => {
  test("drains stdout and stderr continuously and restarts with backoff on unexpected exit", async () => {
    await withTempDir("kabiro-ssh-gw-sup-", async (dir) => {
      const countFile = join(dir, "launches.txt");
      const scriptPath = join(dir, "fake-connector.sh");
      await writeFile(
        scriptPath,
        `#!/usr/bin/env bash
set -euo pipefail
cat >/dev/null
COUNT_FILE=${JSON.stringify(countFile)}
COUNT=0
if [ -f "$COUNT_FILE" ]; then COUNT=$(cat "$COUNT_FILE"); fi
COUNT=$((COUNT + 1))
echo "$COUNT" > "$COUNT_FILE"
printf '{"listenAddr":"127.0.0.1:2222","hostKeyFingerprint":"SHA256:fake-%s"}\\n' "$COUNT"
# Write > 128 KiB to both stdout and stderr to prove pipes are drained without deadlocking.
head -c 131072 /dev/zero | tr '\\0' 'o'
head -c 131072 /dev/zero | tr '\\0' 'e' >&2
if [ "$COUNT" -eq 1 ]; then
  echo "simulated crash" >&2
  exit 1
fi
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
        while (Date.now() < deadline) {
          const launches = Number((await readFile(countFile, "utf8").catch(() => "0")).trim());
          if (launches >= 2 && handle.hostKeyFingerprint === "SHA256:fake-2") break;
          await Bun.sleep(20);
        }
        expect(Number((await readFile(countFile, "utf8")).trim())).toBe(2);
        expect(handle.hostKeyFingerprint).toBe("SHA256:fake-2");
        expect(errSpy.mock.calls.flat().join(" ")).toContain("exited unexpectedly");

        await handle.stop();
        await Bun.sleep(80);
        expect(Number((await readFile(countFile, "utf8")).trim())).toBe(2);
      } finally {
        await gateway.close();
        errSpy.mockRestore();
        infoSpy.mockRestore();
      }
    });
  });
});
