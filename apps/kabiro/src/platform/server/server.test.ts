import { describe, expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { DatabaseTransaction } from "#db/client";
import { CommandError } from "../../shared/command-error";
import { createBackgroundJobs } from "./background-jobs";
import { readServerConfig } from "./config";
import { startKabiroLifecycle } from "./lifecycle";
import { createPageHint } from "./page-hints";
import { createStartupDispatchGate } from "./startup-dispatch";
import { createWiringHooks, type WriterAccess } from "./wiring-hooks";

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
      planningCacheURL: "http://127.0.0.1:4948",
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
        KABIRO_ZERO_CACHE_PUBLIC_URL: "https://zero.example.com",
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
      planningCacheURL: "https://zero.example.com",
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
      [() => hooks.writerAccess.view("chg-1", "user-1"), "writerAccess"],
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

    const seen: string[] = [];
    const writers: WriterAccess = {
      view: async (changeID, userID) => {
        seen.push(`view:${changeID}:${userID}`);
        return {} as Awaited<ReturnType<WriterAccess["view"]>>;
      },
      takeOver: async () => ({}) as Awaited<ReturnType<WriterAccess["takeOver"]>>,
      activity: async () => {},
      release: async () => ({}) as Awaited<ReturnType<WriterAccess["release"]>>,
      takeIdle: async () => ({}) as Awaited<ReturnType<WriterAccess["takeIdle"]>>,
    };
    hooks.registerWriterAccess(writers);
    await hooks.writerAccess.view("chg-42", "usr-7");
    expect(seen).toEqual(["view:chg-42:usr-7"]);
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
    "workspaceCollaboration",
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
      expect(() =>
        createStartupDispatchGate({
          required: true,
          origin: "https://kabiro.example.test",
          startupID: "current",
        }),
      ).toThrow();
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
});
