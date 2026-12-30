import { describe, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { withTempDir } from "../../../../../test/fixtures/integration-helpers";
import { readServerConfig } from "./config";
import { createStaticAssets } from "./static-assets";
import { createReadInvalidationHub } from "./invalidation-hub";
import { startKabiroLifecycle } from "./lifecycle";
import type { KabiroApplication } from "./application";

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
      await writeFile(resolve(root, "index.html"), "<!doctype html><html><body></body></html>");
      const res = await createStaticAssets(root, {
        kabiroOrigin: "https://kabiro.example.com",
      })(new Request("https://kabiro.example.com/", { headers: { accept: "text/html" } }));
      expect(res.headers.get("x-frame-options")).toBe("DENY");
      expect(res.headers.get("strict-transport-security")).toContain("max-age=31536000");
    }));
});
