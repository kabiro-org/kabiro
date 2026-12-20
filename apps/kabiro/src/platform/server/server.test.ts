import { describe, expect, spyOn, test } from "bun:test";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { withTempDir } from "../../../../../test/fixtures/integration-helpers";
import { createWorkspaceSSHGateway } from "../../coding/workspace/ssh-gateway";
import { CommandError } from "../../shared/command-error";
import { readServerConfig } from "./config";
import { startKabiroLifecycle } from "./lifecycle";
import { createPageHint, createStaticAssets } from "./static-assets";
import { startKabiroTransport, stopKabiroServers } from "./transport";
import { createWiringRefs } from "./wiring-runtime";

const SERVICE_NAMES =
  "agentController attachmentStore buildBrowserController developerIDEEdge deliveryController environmentController environmentSecrets executionReserve idleCompute knowledgeController mcpConnections monitoringWorker projectAgentController setupReadiness releaseController reviewMedia runtimeAccess runtimeController wikiSourceUpdates accessRevocation workspaceCommands workspaceSubmission".split(
    " ",
  );
const WORK_METHODS =
  "start recover sweep drain repair reconcile dispatchPending reconcileCleanup renew".split(" ");
const IDLE_METHODS = "close reclaimStorage drainComputeWaits shutdown".split(" ");

function makeLifecycleApp(overrides: Record<string, unknown> = {}, recordWork = false) {
  const calls: string[] = [];
  const idle = async () => false;
  const work = recordWork ? async () => void calls.push("work") : idle;
  const observer = Object.fromEntries([
    ...WORK_METHODS.map((k) => [k, work]),
    ...IDLE_METHODS.map((k) => [k, idle]),
  ]);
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
  const flush = async () => {
    for (let i = 0; i < 60; i++) await Promise.resolve();
  };
  return {
    async fire(delay?: number) {
      const next = scheduled.find(
        (e) => !e.cancelled && (delay === undefined || e.delay === delay),
      );
      if (next) {
        next.cancelled = true;
        next.fn();
      }
      await flush();
      return next?.delay;
    },
    flushMicrotasks: flush,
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
      forge: { transportOrigin: "http://127.0.0.1:3001", publicOrigin: "http://127.0.0.1:3001" },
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
      modelAllowedOrigins: ["https://models.local"],
      wiki: { receiverURL: "https://hooks.example.com", webhookSecret: "hook-secret" },
      fallbackModelConfigured: true,
      helmRelease: "kabiro-prod",
      startupID: "startup-1",
    });
  });

  test("createWiringRefs blocks duplicates and preserves stopCoding semantics", async () => {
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
    const [entered, finish] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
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
    let [errCalls, startupRuns, ideRuns, hourlyRuns] = [0, 0, 0, 0];
    const close2 = startKabiroLifecycle(
      makeLifecycleApp({
        monitoringWorker: {
          sweep: async () => {
            if (++errCalls === 1) throw new Error("provider refused token=sk-secret-value");
            return true;
          },
          close: async () => {},
        },
        releaseController: { recover: async () => void startupRuns++ },
        developerIDEEdge: { sweep: async () => void ideRuns++ },
        reviewMedia: { sweep: async () => void hourlyRuns++ },
      }).application,
    );
    try {
      await timers2.flushMicrotasks();
      expect(await timers2.fire(10_000)).toBeUndefined();
      expect(await timers2.fire(300_000)).toBe(300_000);
      const logged = log.mock.calls.flat().join(" ");
      expect(logged).toContain("Input startup recovery failed");
      expect(logged).toContain("provider refused");
      expect(logged).not.toContain("sk-secret-value");
      expect([startupRuns, ideRuns, hourlyRuns]).toEqual([1, 2, 1]);
    } finally {
      await close2();
      timers2.restore();
      log.mockRestore();
    }
  });

  test("starts runtime recovery immediately and drains all subsystems on shutdown", async () => {
    const f1 = makeLifecycleApp({}, true);
    const close1 = startKabiroLifecycle(f1.application);
    try {
      expect(f1.calls.filter((v) => v === "runtime-recovery")).toHaveLength(1);
    } finally {
      await close1();
    }

    const [finish, finishSetup] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const closed: string[] = [];
    const base = makeLifecycleApp();
    const closer = (label: string, gate?: Promise<void>) => async () => {
      closed.push(label);
      if (gate) await gate;
    };
    const close3 = startKabiroLifecycle({
      ...base.application,
      deliveryController: { sweep: () => finish.promise, close: closer("delivery") },
      buildBrowserController: { reconcileCleanup: () => finish.promise },
      monitoringWorker: { sweep: async () => false, close: closer("monitoring", finish.promise) },
      knowledgeController: { ...base.observer, close: closer("wiki") },
      setupReadiness: { close: closer("setup", finishSetup.promise) },
      workspaceCommands: { close: closer("commands", finish.promise) },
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

describe("bootstrap, page hints, and transport", () => {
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
        expect([
          res.headers.get("cache-control"),
          res.headers.get("x-frame-options"),
          res.headers.get("content-security-policy"),
          res.headers.get("strict-transport-security"),
        ]).toEqual([
          "no-store, no-transform",
          "DENY",
          "frame-ancestors 'none'; base-uri 'self'; object-src 'none'",
          expectedHsts,
        ]);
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
      const serveSpy = spyOn(Bun, "serve").mockImplementation(() => {
        if (++calls === 1) return fakePrimary;
        throw error;
      });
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
      database: { db: {} } as never,
      kabiroAuth: {} as never,
      requireSession: async () => null,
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
      const [countFile, scriptPath] = [join(dir, "launches.txt"), join(dir, "fake-connector.sh")];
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
        expect([
          Number((await readFile(countFile, "utf8")).trim()),
          handle.hostKeyFingerprint,
        ]).toEqual([2, "SHA256:fake-2"]);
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
