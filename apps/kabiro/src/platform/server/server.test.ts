import { describe, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { withTempDir } from "../../../../../test/fixtures/integration-helpers";
import { createBoundedSet, runBounded } from "../../shared/run-bounded";
import { appRuntimeOrigin } from "../../shared/runtime-origins";
import { createTaskSupervisor } from "../../shared/supervisor";
import type { KabiroApplication } from "./application";
import { readServerConfig } from "./config";
import { createReadInvalidationHub } from "./invalidation-hub";
import { startKabiroLifecycle } from "./lifecycle";
import { createStaticAssets } from "./static-assets";
import { startKabiroTransport, stopKabiroServers } from "./transport";

test.each(["missing", "null", "foreign", "other-attempt", "main", "same", "sibling", "unscoped"])(
  "runtime WebSocket upgrade validates origin before authorization (%s)",
  async (kind) => {
    const id = crypto.randomUUID();
    const kabiroOrigin = "http://localhost";
    const target = appRuntimeOrigin(kabiroOrigin, id, "app");
    let authorized = 0;
    const servers = startKabiroTransport({
      kabiroOrigin,
      kabiroHost: "127.0.0.1",
      kabiroPort: "0",
      services: {},
      developerIDERuntime: { matchesSocket: () => false },
      runtimeAccess: {
        authorize: async () => {
          authorized++;
          return undefined;
        },
      },
      runtimeHub: {},
    } as unknown as KabiroApplication);
    const origin = {
      missing: undefined,
      null: "null",
      foreign: "http://foreign.test",
      "other-attempt": appRuntimeOrigin(kabiroOrigin, crypto.randomUUID(), "app"),
      main: kabiroOrigin,
      same: target,
      sibling: appRuntimeOrigin(kabiroOrigin, id, "app-api"),
      unscoped: kabiroOrigin,
    }[kind];
    try {
      const response = await fetch(
        `http://127.0.0.1:${servers[0]?.port}/runtime/${id}/app/socket`,
        {
          headers: {
            host: new URL(kind === "unscoped" ? kabiroOrigin : target).host,
            upgrade: "websocket",
            connection: "Upgrade",
            "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
            "sec-websocket-version": "13",
            ...(origin ? { origin } : {}),
          },
        },
      );
      const permitted = kind === "same" || kind === "sibling";
      expect(response.status).toBe(permitted ? 401 : 403);
      expect(authorized).toBe(permitted ? 1 : 0);
    } finally {
      await stopKabiroServers(servers);
    }
  },
);

test.each(["resolve", "reject"] as const)(
  "supervisor aborts and drains tasks (%s)",
  async (outcome) => {
    const entered = Promise.withResolvers<AbortSignal>();
    const finish = Promise.withResolvers<void>();
    const errors: unknown[] = [];
    const tasks = createTaskSupervisor({
      onError: (cause) => {
        errors.push(cause);
      },
    });
    const work = tasks.spawn(async (signal) => {
      entered.resolve(signal);
      await finish.promise;
    });
    const handled = work.catch(() => {});
    const signal = await entered.promise;
    let drained = false;
    const closing = tasks.close().then(() => {
      drained = true;
    });
    expect(signal.aborted).toBe(true);
    expect(tasks.isClosed()).toBe(true);
    await Promise.resolve();
    expect(drained).toBe(false);
    await expect(
      tasks.spawn(async () => {
        throw new Error("must not run");
      }),
    ).rejects.toBe(signal.reason);
    if (outcome === "resolve") finish.resolve();
    else finish.reject(new Error("shutdown"));
    await Promise.all([handled, closing, tasks.close()]);
    expect(errors).toEqual([]);
  },
);

test.each(["throw", "reject"] as const)("supervisor reports unexpected %s", async (outcome) => {
  const failure = new Error("unexpected");
  const errors: unknown[] = [];
  const tasks = createTaskSupervisor({
    onError: (cause) => {
      errors.push(cause);
    },
  });
  await expect(
    tasks.spawn(() => {
      if (outcome === "throw") throw failure;
      return Promise.reject(failure);
    }),
  ).rejects.toBe(failure);
  await tasks.close();
  expect(errors).toEqual([failure]);
});

test.each(["failure", "abort"] as const)(
  "bounded work aborts siblings and drains on %s",
  async (mode) => {
    const external = new AbortController();
    const failure = new Error(mode);
    const both = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const started: number[] = [];
    const signals: AbortSignal[] = [];
    const run = runBounded(
      [0, 1, 2],
      2,
      async (item, index, signal) => {
        started.push(index);
        signals.push(signal);
        if (started.length === 2) both.resolve();
        if (item === 0) {
          await both.promise;
          if (mode === "failure") throw failure;
          external.abort(failure);
        } else await finish.promise;
      },
      { signal: external.signal },
    );
    let settled = false;
    const caught = run.catch((cause) => {
      expect(cause).toBe(failure);
      settled = true;
    });
    await both.promise;
    await Promise.resolve();
    expect(signals.every((signal) => signal.aborted)).toBe(true);
    expect(settled).toBe(false);
    finish.resolve();
    await caught;
    expect(started).toEqual([0, 1]);
  },
);

test.each([1, 2])("bounded set evicts oldest at capacity %s", (capacity) => {
  const set = createBoundedSet(capacity);
  for (let i = 0; i < capacity; i++) set.add(String(i));
  set.add("0");
  expect(set.has("0")).toBe(true);
  set.add("new");
  expect(set.has("0")).toBe(false);
  expect(set.has("new")).toBe(true);
  expect(set.delete("new")).toBe(true);
});

test.each(["resolve", "reject"])("invalidation drains listen (%s)", async (outcome) => {
  const listen = Promise.withResolvers<{ unlisten(): Promise<void> }>();
  const unlisten = Promise.withResolvers<void>();
  let calls = 0;
  const hub = createReadInvalidationHub({ client: { listen: () => listen.promise } });
  const start = hub.start().catch(() => {});
  let settled = false;
  const close = hub.close();
  expect(hub.close()).toBe(close);
  void close.then(() => {
    settled = true;
  });
  await Promise.resolve();
  expect(settled).toBe(false);
  if (outcome === "resolve") {
    listen.resolve({
      unlisten: async () => {
        calls++;
        await unlisten.promise;
      },
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    unlisten.resolve();
  } else listen.reject(new Error("listen failed"));
  await Promise.all([start, close]);
  expect(calls).toBe(outcome === "resolve" ? 1 : 0);
  expect(hub.isListening()).toBe(false);
  await hub.start();
});

test("lifecycle waits for agent recovery before browser close and drains every background owner", async () => {
  const recovered = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const closed: string[] = [];
  const finish = (name: string) => async () => {
    closed.push(name);
  };
  const owner = (name: string) => ({ close: finish(name) });
  const sweep = async () => {};
  const app = {
    observeRecoveredRuntimes() {},
    runtimeHub: { closeAll: finish("runtime") },
    readInvalidationHub: owner("invalidation"),
    idleCompute: owner("idle"),
    workspaceSubmission: owner("submission"),
    openCodeSessions: { shutdown: finish("sessions") },
    agentController: {
      shutdown: async () => {
        entered.resolve();
        await recovered.promise;
        closed.push("agent");
      },
    },
    buildBrowserController: owner("browser"),
    wikiSourceUpdates: { ...owner("wiki"), repair: sweep },
    reviewMedia: { sweep },
    environmentSecrets: {},
    database: { db: { delete: () => ({ where: () => ({ returning: async () => [] }) }) } },
    services: {
      epicRun: owner("epic"),
      setup: { controller: owner("setup") },
      sshGateway: owner("ssh"),
      delivery: { ...owner("delivery"), sweep },
      releases: { ...owner("releases"), recover: sweep },
      conversations: { shutdown: finish("conversations") },
      attachments: { sweep },
      workspaces: { sources: owner("sources"), personalCoding: { shutdown: finish("personal") } },
    },
  } as unknown as KabiroApplication;
  const stop = startKabiroLifecycle(app);
  const close = stop();
  expect(stop()).toBe(close);
  await entered.promise;
  expect(closed).not.toContain("browser");
  recovered.resolve();
  await close;
  expect(closed.indexOf("agent")).toBeLessThan(closed.indexOf("browser"));
  expect(new Set(closed)).toEqual(
    new Set([
      "runtime",
      "invalidation",
      "idle",
      "submission",
      "sessions",
      "agent",
      "browser",
      "wiki",
      "epic",
      "setup",
      "ssh",
      "delivery",
      "releases",
      "conversations",
      "sources",
      "personal",
    ]),
  );
});

describe("server config and static security headers", () => {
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

  test("HTML responses set clickjacking and HSTS security headers", () =>
    withTempDir("kabiro-hints-", async (root) => {
      const script = "\nwindow.ready = true;\n";
      await writeFile(
        resolve(root, "index.html"),
        `<!doctype html><html><body><script>${script}</script></body></html>`,
      );
      const res = await createStaticAssets(root, {
        kabiroOrigin: "https://kabiro.example.com",
      })(new Request("https://kabiro.example.com/", { headers: { accept: "text/html" } }));
      expect(res.headers.get("x-frame-options")).toBe("DENY");
      expect(res.headers.get("strict-transport-security")).toContain("max-age=31536000");
      const csp = res.headers.get("content-security-policy") ?? "";
      expect(csp).toContain(
        `'sha256-${new Bun.CryptoHasher("sha256").update(script).digest("base64")}'`,
      );
      expect(csp).toContain("script-src 'self'");
      expect(csp).toContain("'wasm-unsafe-eval'");
      expect(csp).not.toContain("'unsafe-eval'");
      expect(csp).toContain("worker-src 'self' blob:");
      expect(csp).toContain("frame-src 'self' https: http:");
    }));

  test.each(["svg", "html"])(
    "static %s documents cannot execute scripts or be framed",
    (extension) =>
      withTempDir("kabiro-static-security-", async (root) => {
        await writeFile(resolve(root, "index.html"), "Kabiro");
        await writeFile(resolve(root, `unsafe.${extension}`), "<script>alert(1)</script>");
        const response = await createStaticAssets(root)(
          new Request(`https://kabiro.test/unsafe.${extension}`),
        );
        expect(response.headers.get("content-security-policy")).toBe(
          "default-src 'none'; frame-ancestors 'none'",
        );
        expect(response.headers.get("x-frame-options")).toBe("DENY");
        expect(response.headers.get("referrer-policy")).toBe("strict-origin-when-cross-origin");
      }),
  );
});
