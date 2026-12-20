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

function makeLifecycleApp(overrides: Record<string, unknown> = {}) {
  const calls: string[] = [];
  const noop = async () => false;
  const sub = new Proxy({}, { get: () => noop });
  const app = new Proxy(
    { observeRecoveredRuntimes: () => void calls.push("runtime-recovery"), ...overrides },
    { get: (t, k) => (k in t ? (t as Record<PropertyKey, unknown>)[k] : sub) },
  ) as unknown as Parameters<typeof startKabiroLifecycle>[0];
  return { calls, app };
}

function stubTimers() {
  const items: Array<{ fn: () => void; delay: number; cancelled: boolean }> = [];
  const s1 = spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, delay = 0) => {
    const entry = { fn, delay, cancelled: false };
    items.push(entry);
    return {
      entry,
      unref() {
        return this;
      },
    } as unknown as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout);
  const s2 = spyOn(globalThis, "clearTimeout").mockImplementation(((
    h: { entry?: { cancelled: boolean } } | undefined,
  ) => {
    if (h?.entry) h.entry.cancelled = true;
  }) as typeof clearTimeout);
  const flush = async () => {
    for (let i = 0; i < 60; i++) await Promise.resolve();
  };
  return {
    async fire(delay?: number) {
      const next = items.find((e) => !e.cancelled && (delay === undefined || e.delay === delay));
      if (next) {
        next.cancelled = true;
        next.fn();
      }
      await flush();
      return next?.delay;
    },
    flush,
    restore: () => {
      s1.mockRestore();
      s2.mockRestore();
    },
  };
}

describe("config, wiring refs, and lifecycle", () => {
  const baseEnv: NodeJS.ProcessEnv = {
    KABIRO_FORGEJO_API_URL: "http://127.0.0.1:3001/api/v1",
    KABIRO_FORGEJO_OWNER: "kabiro-bot",
    KABIRO_FORGEJO_TOKEN: "tok-123",
  };

  test("readServerConfig parses defaults, enforces secrets outside loopback, and applies overrides", () => {
    expect(readServerConfig({ ...baseEnv })).toMatchObject({
      kabiroHost: "127.0.0.1",
      kabiroPort: "3000",
    });
    expect(() => readServerConfig({})).toThrow("Configure Kabiro Forgejo API");
    expect(() => readServerConfig({ KABIRO_FORGEJO_API_URL: "http://127.0.0.1:3001" })).toThrow(
      "owner and token",
    );
    expect(() => readServerConfig({ ...baseEnv, KABIRO_HOST: "0.0.0.0" })).toThrow(
      "KABIRO_AUTH_SECRET",
    );
    expect(
      readServerConfig({
        ...baseEnv,
        KABIRO_HOST: "0.0.0.0",
        KABIRO_AUTH_SECRET: "s",
        KABIRO_ADMIN_PASSWORD: "p",
        KABIRO_BASE_URL: "https://kabiro.example.com/sub",
        KABIRO_MODEL_BASE_URL: "https://m.example.com",
        KABIRO_MODEL_API_KEY: "k",
      }),
    ).toMatchObject({ kabiroOrigin: "https://kabiro.example.com", fallbackModelConfigured: true });
  });

  test("createWiringRefs blocks duplicates and preserves stopCoding semantics", async () => {
    const refs = createWiringRefs();
    await expect(refs.stopCoding("chg-1")).rejects.toMatchObject({ code: "unavailable" });
    expect(await refs.stopCoding("chg-early", true)).toBeUndefined();
    const order: string[] = [];
    refs.bindAgent({
      stopCoding: async (id) => void order.push(`stop:${id}`),
      onRuntimeActivity: () => void order.push("act"),
      onRuntimeReady: async (id) => void order.push(`ready:${id}`),
    });
    expect(() =>
      refs.bindAgent({
        stopCoding: async () => {},
        onRuntimeActivity: () => {},
        onRuntimeReady: async () => {},
      }),
    ).toThrow("already registered");
    refs.onRuntimeActivity();
    await refs.onRuntimeReady("a1");
    await refs.stopCoding("c1");
    expect(order).toEqual(["act", "ready:a1", "stop:c1"]);
  });

  test("startKabiroLifecycle drains in-flight work, logs redacted failures, and runs periodic cadence", async () => {
    const [entered, finish] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const log = spyOn(console, "error").mockImplementation(() => {});
    const timers = stubTimers();
    let [errCalls, ideRuns] = [0, 0];
    const closed: string[] = [];
    const { calls, app } = makeLifecycleApp({
      deliveryController: {
        sweep: async () => {
          entered.resolve();
          await finish.promise;
        },
        close: async () => void closed.push("delivery"),
      },
      monitoringWorker: {
        sweep: async () => {
          if (++errCalls === 1) throw new Error("token=sk-secret");
          return true;
        },
        close: async () => void closed.push("monitoring"),
      },
      developerIDEEdge: { sweep: async () => void ideRuns++ },
      setupReadiness: { close: async () => void closed.push("setup") },
    });
    const close = startKabiroLifecycle(app);
    try {
      expect(calls).toEqual(["runtime-recovery"]);
      await entered.promise;
      await timers.flush();
      expect(await timers.fire(300_000)).toBe(300_000);
      expect(log.mock.calls.flat().join(" ")).not.toContain("sk-secret");
      expect(ideRuns).toBe(2);
      let drained = false;
      const closing = close().then(() => {
        drained = true;
      });
      expect(close()).toBe(close());
      await timers.flush();
      expect(drained).toBe(false);
      finish.resolve();
      await closing;
      expect(closed.sort()).toEqual(["delivery", "monitoring", "setup"]);
    } finally {
      finish.resolve();
      await close();
      timers.restore();
      log.mockRestore();
    }
  });
});

describe("bootstrap, hints, transport, and SSH gateway", () => {
  test("invalid native installation fails before DB bootstrap; page hints & security headers match", async () => {
    let conns = 0;
    const srv = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        open(s) {
          conns++;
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
        `const {createKabiroApplication}=await import(${JSON.stringify(resolve(import.meta.dir, "application.ts"))});try{await createKabiroApplication();process.exitCode=1;}catch(e){console.log(e.message);}`,
      ],
      {
        env: {
          PATH: process.env["PATH"],
          DATABASE_URL: `postgres://o:o@127.0.0.1:${srv.port}/o`,
          KABIRO_AUTH_SECRET: "s",
          KABIRO_FORGEJO_API_URL: "https://forge.invalid",
          KABIRO_FORGEJO_OWNER: "o",
          KABIRO_FORGEJO_TOKEN: "o",
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    try {
      const [stdout, status] = await Promise.all([new Response(child.stdout).text(), child.exited]);
      expect([status, stdout.trim(), conns]).toEqual([
        0,
        "Kabiro requires its Substrate installation configuration",
        0,
      ]);
    } finally {
      srv.stop(true);
    }

    await withTempDir("kabiro-hints-", async (root) => {
      await mkdir(`${root}/assets`);
      await writeFile(`${root}/assets/inter-latin-wght-normal-Q1w2E3r4.woff2`, "x");
      expect(createPageHint(root)).toContain("/assets/inter-latin-wght-normal-Q1w2E3r4.woff2");
      const res = await createStaticAssets(root, async () => new Response("<!doctype html>"), {
        kabiroOrigin: "https://kabiro.example.com",
      })(new Request("https://kabiro.example.com/", { headers: { accept: "text/html" } }));
      expect(res.headers.get("x-frame-options")).toBe("DENY");
      expect(res.headers.get("strict-transport-security")).toContain("max-age=31536000");
    });
  });

  test.each([
    [Object.assign(new Error("EADDRNOTAVAIL"), { code: "EADDRNOTAVAIL" }), true],
    [Object.assign(new Error("EAFNOSUPPORT"), { code: "EAFNOSUPPORT" }), true],
    [new Error("Failed to start server"), true],
    [Object.assign(new Error("port in use"), { code: "EADDRINUSE" }), false],
  ] as const)("startKabiroTransport(0.0.0.0) handles ::1 bind error", (error, ok) => {
    let [stopped, calls] = [false, 0];
    const primary = {
      port: 4321,
      hostname: "0.0.0.0",
      stop: async (c?: boolean) => {
        if (c) stopped = true;
      },
    } as unknown as ReturnType<typeof Bun.serve>;
    const s1 = spyOn(Bun, "serve").mockImplementation(() =>
      ++calls === 1
        ? primary
        : (() => {
            throw error;
          })(),
    );
    const s2 = spyOn(console, "warn").mockImplementation(() => {});
    const app = {
      kabiroHost: "0.0.0.0",
      kabiroPort: "0",
      kabiroOrigin: "http://127.0.0.1:0",
      staticAssets: async () => new Response("ok"),
    } as never;
    try {
      if (ok) expect([startKabiroTransport(app), stopped]).toEqual([[primary], false]);
      else {
        expect(() => startKabiroTransport(app)).toThrow();
        expect(stopped).toBe(true);
      }
    } finally {
      s1.mockRestore();
      s2.mockRestore();
    }
  });

  test("stopKabiroServers timeout, WS CommandError JSON status, and SSH gateway restart", async () => {
    const [hanging, rel] = [[] as boolean[], Promise.withResolvers<void>()];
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
      developerIDEEdge: { matches: () => false },
      runtimeHub: {},
      runtimeReady: async () => true,
      runtimeAccess: {
        authorize: async () => {
          throw new CommandError("forbidden", "Denied");
        },
      },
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
      expect([res.status, await res.json()]).toEqual([403, { error: "Denied" }]);
    } finally {
      await stopKabiroServers(servers, 500);
    }

    await withTempDir("kabiro-ssh-", async (dir) => {
      const [cf, sh] = [join(dir, "c.txt"), join(dir, "fake.sh")];
      await writeFile(
        sh,
        `#!/usr/bin/env bash\ncat >/dev/null\nN=0; [ -f ${JSON.stringify(cf)} ] && N=$(cat ${JSON.stringify(cf)}); N=$((N+1)); echo "$N" > ${JSON.stringify(cf)}\nprintf '{"listenAddr":"127.0.0.1:2222","hostKeyFingerprint":"SHA256:f-%s"}\\n' "$N"\n[ "$N" -eq 1 ] && exit 1\ntrap 'exit 0' TERM INT\nwhile true; do sleep 0.05; done\n`,
      );
      await chmod(sh, 0o755);
      const eSpy = spyOn(console, "error").mockImplementation(() => {});
      const gw = createWorkspaceSSHGateway({
        database: {} as never,
        sshKeys: { resolveUserByFingerprint: async () => null },
        runtimeHub: { ready: () => false, sourceConnected: () => false },
        runtimeController: {} as never,
        runtimeAccess: { issue: async () => "tok" },
        kabiroOrigin: "http://127.0.0.1:3000",
      });
      try {
        const h = await gw.startProcess({
          httpPort: 3000,
          listenPort: 2222,
          binaryPath: sh,
          restartBackoffBaseMs: 25,
          restartBackoffMaxMs: 100,
        });
        for (
          const end = Date.now() + 5_000;
          Date.now() < end && h.hostKeyFingerprint !== "SHA256:f-2";
        )
          await Bun.sleep(20);
        expect([Number((await readFile(cf, "utf8")).trim()), h.hostKeyFingerprint]).toEqual([
          2,
          "SHA256:f-2",
        ]);
        await h.stop();
      } finally {
        await gw.close();
        eSpy.mockRestore();
      }
    });
  });
});
