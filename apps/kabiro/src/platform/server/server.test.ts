import { describe, expect, spyOn, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { DatabaseTransaction } from "#db/client";
import { createWorkspaceSSHGateway } from "../../coding/workspace/ssh-gateway";
import { CommandError } from "../../shared/command-error";
import { readServerConfig } from "./config";
import { createBackgroundJobs, createStartupDispatchGate, startKabiroLifecycle } from "./lifecycle";
import { createPageHint, createStaticAssets } from "./static-assets";
import { serveKabiro, startKabiroTransport, stopKabiroServers } from "./transport";
import { createWiringHooks } from "./wiring-hooks";
import { applyHtmlDocumentSecurityHeaders, HTML_DOCUMENT_CSP } from "./wiring-services";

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
        KABIRO_PLANNING_CACHE_EPOCH: "epoch-7",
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
      planningCacheEpoch: "epoch-7",
      wiki: { receiverURL: "https://hooks.example.com", webhookSecret: "hook-secret" },
      fallbackModelConfigured: true,
      helmRelease: "kabiro-prod",
      startupID: "startup-1",
    });
  });
});

describe("createWiringHooks", () => {
  test("fails explicitly before registration, blocks duplicates, preserves stopCoding CommandError, and orders ready hooks", async () => {
    const hooks = createWiringHooks();
    const fakeSql = {} as DatabaseTransaction;
    for (const [invoke, name] of [
      [() => hooks.runtimeStatus("att-1", "ready"), "runtimeStatus"],
      [() => hooks.onMonitoringTrigger("proj-1"), "onMonitoringTrigger"],
      [() => hooks.onProjectRegistered("proj-1", "user-1", false), "onProjectRegistered"],
      [() => hooks.stopAgent("chg-1"), "stopCoding"],
      [
        () =>
          hooks.admitTechnical(fakeSql, {
            commandID: "cmd-1",
            projectID: "proj-1",
            ticketID: "tkt-1",
            userID: "user-1",
            sourceCommit: "abc",
          }),
        "admitTechnical",
      ],
    ] as const) {
      expect(invoke).toThrow(`Kabiro wiring hook "${name}" was invoked before registration`);
    }

    await expect(hooks.stopCoding("chg-1")).rejects.toMatchObject({
      code: "unavailable",
      message: "Coding Stop is not ready; compute was retained",
    });
    try {
      await hooks.stopCoding("chg-1");
    } catch (error) {
      expect(error).toBeInstanceOf(CommandError);
    }

    hooks.registerMonitoringTrigger(() => {});
    expect(() => hooks.registerMonitoringTrigger(() => {})).toThrow(
      'Kabiro wiring hook "onMonitoringTrigger" is already registered',
    );

    const order: string[] = [];
    hooks.onRuntimeActivity();
    await hooks.onRuntimeReady("att-early");
    await hooks.dispatchPendingCoding("chg-early");
    expect(await hooks.tryStopCoding("chg-early")).toBeUndefined();

    hooks.registerBuildBrowserReady(async (id) => void order.push(`browser:${id}`));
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
    expect(order).toEqual([
      "activity",
      "agent:att-1",
      "browser:att-1",
      "dispatch:chg-1",
      "stop:chg-1",
    ]);
  });
});

describe("createBackgroundJobs", () => {
  test("prevents overlap, drains on idempotent close, logs redacted failures, and runs sequential lane cadences", async () => {
    const jobs = createBackgroundJobs();
    const entered = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    let calls = 0;
    jobs.every(
      "unexpected failure",
      async () => {
        calls++;
        entered.resolve();
        await finish.promise;
      },
      1,
      true,
    );
    await entered.promise;
    await Bun.sleep(15);
    expect(calls).toBe(1);
    let closed = false;
    const closing = jobs.close().then(() => {
      closed = true;
    });
    expect(jobs.close()).toBe(jobs.close());
    await Bun.sleep(5);
    expect(closed).toBe(false);
    finish.resolve();
    await closing;
    expect(closed).toBe(true);
    await Bun.sleep(5);
    expect(calls).toBe(1);

    const log = spyOn(console, "error").mockImplementation(() => {});
    const jobs2 = createBackgroundJobs();
    const recovered = Promise.withResolvers<void>();
    let errCalls = 0;
    const laneOrder: string[] = [];
    let slowRuns = 0;
    let fastRuns = 0;
    const laneDone = Promise.withResolvers<void>();
    try {
      jobs2.every(
        "Owned observation failed",
        async () => {
          if (++errCalls === 1) throw new Error("provider refused token=sk-secret-value");
          recovered.resolve();
        },
        1,
        true,
      );
      jobs2.lane(
        5,
        [
          {
            failure: "task-a failed",
            run: async () => {
              laneOrder.push("a");
              throw new Error("boom");
            },
          },
          {
            failure: "task-b failed",
            run: async () => {
              fastRuns++;
              laneOrder.push("b");
              if (fastRuns >= 3) laneDone.resolve();
            },
          },
          {
            failure: "task-slow failed",
            everyMs: 60_000,
            run: async () => {
              slowRuns++;
              laneOrder.push("slow");
            },
          },
        ],
        true,
      );
      await Promise.all([recovered.promise, laneDone.promise]);
      await jobs2.close();
      expect(errCalls).toBeGreaterThanOrEqual(2);
      const logged = log.mock.calls.flat().join(" ");
      expect(logged).toContain("Owned observation failed");
      expect(logged).toContain("provider refused");
      expect(logged).not.toContain("sk-secret-value");
      expect(slowRuns).toBe(1);
      expect(fastRuns).toBeGreaterThanOrEqual(3);
      expect(laneOrder.slice(0, 3)).toEqual(["a", "b", "slow"]);
    } finally {
      await jobs2.close();
      log.mockRestore();
    }
  });

  test("backs off smoothly on clean idle sweeps, keeps fast cadence on active work, and snaps back immediately on wake()", async () => {
    const jobs = createBackgroundJobs();
    const idleTimestamps: number[] = [];
    const activeTimestamps: number[] = [];
    let isActive = false;
    try {
      const idleHandle = jobs.every(
        "idle sweep failed",
        async () => {
          idleTimestamps.push(Date.now());
          return isActive;
        },
        15,
        true,
        { maxIdleDelayMs: 160 },
      );
      jobs.every(
        "active sweep failed",
        async () => {
          activeTimestamps.push(Date.now());
          return { processed: 1 };
        },
        15,
        true,
        { maxIdleDelayMs: 160 },
      );

      // Let both lanes run over ~250ms: active stays at ~15ms while idle steps 15 -> 30 -> 60 -> 120 -> 160ms.
      await Bun.sleep(250);
      const idleBeforeWake = idleTimestamps.length;
      const activeCount = activeTimestamps.length;
      expect(activeCount).toBeGreaterThan(idleBeforeWake);
      expect(idleBeforeWake).toBeLessThanOrEqual(7);

      // Calling wake() while backed off runs immediately and snaps cadence back to 15ms.
      isActive = true;
      idleHandle.wake();
      await Bun.sleep(10);
      expect(idleTimestamps.length).toBeGreaterThanOrEqual(idleBeforeWake + 1);
      const afterWake = idleTimestamps.length;
      await Bun.sleep(65);
      expect(idleTimestamps.length).toBeGreaterThanOrEqual(afterWake + 2);
    } finally {
      await jobs.close();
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
      name: "one task returns undefined / void (un-instrumented lane never stalls)",
      outcomes: [false, undefined, false] as const,
      expectBackoff: false,
    },
  ])("lane backoff respects task outcomes: $name", async ({ outcomes, expectBackoff }) => {
    const jobs = createBackgroundJobs();
    let ticks = 0;
    try {
      jobs.lane(
        15,
        outcomes.map((outcome, index) => ({
          failure: `task-${index} failed`,
          run: async () => {
            if (index === 0) ticks++;
            return outcome;
          },
        })),
        true,
        { maxIdleDelayMs: 160 },
      );
      await Bun.sleep(240);
      if (expectBackoff) {
        expect(ticks).toBeLessThanOrEqual(7);
      } else {
        expect(ticks).toBeGreaterThanOrEqual(10);
      }
    } finally {
      await jobs.close();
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
      reconcileStops: work,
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
        const assets = createStaticAssets(root, async () =>
          applyHtmlDocumentSecurityHeaders(
            new Response("<!doctype html><html><body>Kabiro</body></html>", {
              headers: { "content-type": "text/html; charset=utf-8" },
            }),
            origin,
          ),
        );
        const response = await assets(
          new Request(`${origin}/`, { headers: { accept: "text/html" } }),
        );
        expect(response.status).toBe(200);
        expect(response.headers.get("cache-control")).toBe("no-store");
        expect(response.headers.get("x-content-type-options")).toBe("nosniff");
        expect(response.headers.get("x-frame-options")).toBe("DENY");
        expect(response.headers.get("referrer-policy")).toBe("strict-origin-when-cross-origin");
        expect(response.headers.get("content-security-policy")).toBe(HTML_DOCUMENT_CSP);
        expect(response.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
        expect(response.headers.get("content-security-policy")).toContain("base-uri 'self'");
        expect(response.headers.get("content-security-policy")).toContain("object-src 'none'");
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
    "serveKabiro(0.0.0.0) handles companion ::1 bind error ($name)",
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
      try {
        if (shouldContinue) {
          const listeners = serveKabiro("0.0.0.0", { port: 0, fetch: () => new Response("ok") });
          expect(listeners).toEqual([fakePrimary]);
          expect(stoppedPrimary).toBe(false);
          expect(warnSpy).toHaveBeenCalledTimes(1);
        } else {
          expect(() =>
            serveKabiro("0.0.0.0", { port: 0, fetch: () => new Response("ok") }),
          ).toThrow();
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
