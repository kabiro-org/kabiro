import { describe, expect, test } from "bun:test";
import {
  createDecipheriv,
  createECDH,
  createPublicKey,
  hkdfSync,
  randomBytes,
  verify,
} from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { withTempDir } from "../../../../../test/fixtures/integration-helpers";
import { createBoundedSet, runBounded } from "../../shared/run-bounded";
import { appRuntimeOrigin } from "../../shared/runtime-origins";
import { createTaskSupervisor } from "../../shared/supervisor";
import {
  assertPublicPushResolution,
  createVapidAuthorizationHeader,
  decodeBase64Url,
  deriveVapidKeyPair,
  encodeBase64Url,
  encryptWebPushPayload,
  sendWebPush,
  validatePushEndpoint,
} from "../notifications/web-push";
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
    readInvalidationHub: { ...owner("invalidation"), start: sweep },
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
      pushNotifications: owner("push"),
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
      "push",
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

  test.each(["identity", "br", "gzip", "br;q=0, gzip;q=0"])(
    "cached HTML preloads Inter with consistent CSP and compression (%s)",
    (acceptEncoding) =>
      withTempDir("kabiro-font-preload-", async (root) => {
        const font = "inter-latin-wght-normal-abcdefgh.woff2";
        const script = "window.ready = true;";
        const original = `<html><head></head><body><script>${script}</script></body></html>`;
        await mkdir(resolve(root, "assets"));
        await writeFile(resolve(root, "assets", font), "font");
        await writeFile(
          resolve(root, "assets", "inter-latin-ext-wght-normal-abcdefgh.woff2"),
          "other",
        );
        await writeFile(resolve(root, "index.html"), original);
        // Stale build-time representations must not bypass the runtime preload.
        await writeFile(resolve(root, "index.html.br"), "stale");
        await writeFile(resolve(root, "index.html.gz"), "stale");
        const serve = createStaticAssets(root);
        const headers = { accept: "text/html", "accept-encoding": acceptEncoding };
        const response = await serve(
          new Request("https://kabiro.test/projects/example", { headers }),
        );
        const body = Buffer.from(await response.arrayBuffer());
        const encoding = response.headers.get("content-encoding");
        const html = (
          encoding === "br"
            ? brotliDecompressSync(body)
            : encoding === "gzip"
              ? gunzipSync(body)
              : body
        ).toString();
        expect(encoding).toBe(
          acceptEncoding === "br" || acceptEncoding === "gzip" ? acceptEncoding : null,
        );
        expect(response.headers.get("content-length")).toBe(String(body.byteLength));
        expect(response.headers.get("vary")).toBe("Accept-Encoding");
        expect(html).toContain(
          `<link rel="preload" as="font" type="font/woff2" href="/assets/${font}" crossorigin></head>`,
        );
        expect(html.match(/rel="preload"/g)).toHaveLength(1);
        expect(response.headers.get("content-security-policy")).toContain(
          `'sha256-${new Bun.CryptoHasher("sha256").update(script).digest("base64")}'`,
        );
        const head = await serve(new Request("https://kabiro.test/", { method: "HEAD", headers }));
        expect(await head.text()).toBe("");
        expect(head.headers.get("content-length")).toBe(response.headers.get("content-length"));
        expect(head.headers.get("content-encoding")).toBe(encoding);
        expect(await (await serve(new Request("https://kabiro.test/"))).text()).toBe(html);
      }),
  );

  test.each(["missing-assets", "other-font", "already-preloaded"])(
    "font preload leaves absent or already-preloaded Inter alone (%s)",
    (kind) =>
      withTempDir("kabiro-font-preload-", async (root) => {
        const font = "inter-latin-wght-normal-abcdefgh.woff2";
        const preload = `<link href='/assets/${font}' as='font' rel='preload' crossorigin>`;
        const original = `<html><head>${kind === "already-preloaded" ? preload : ""}</head></html>`;
        await writeFile(resolve(root, "index.html"), original);
        if (kind !== "missing-assets") {
          await mkdir(resolve(root, "assets"));
          await writeFile(
            resolve(root, "assets", kind === "other-font" ? "other.woff2" : font),
            "font",
          );
        }
        const response = await createStaticAssets(root)(new Request("https://kabiro.test/"));
        expect(await response.text()).toBe(original);
      }),
  );

  test("static assets serve PWA manifest, icons, and service worker with proper headers", () =>
    withTempDir("kabiro-pwa-static-", async (root) => {
      await writeFile(resolve(root, "index.html"), "Kabiro");
      await writeFile(resolve(root, "manifest.webmanifest"), '{"name":"Kabiro"}');
      await writeFile(resolve(root, "sw.js"), "self.addEventListener('fetch', () => {});");
      await mkdir(resolve(root, "icons"), { recursive: true });
      await writeFile(resolve(root, "icons/icon-192.png"), new Uint8Array([137, 80, 78, 71]));
      const serve = createStaticAssets(root);

      const manifest = await serve(new Request("https://kabiro.test/manifest.webmanifest"));
      expect(manifest.status).toBe(200);
      expect(manifest.headers.get("content-type")).toBe("application/manifest+json; charset=utf-8");
      expect(manifest.headers.get("cache-control")).toContain("max-age=3600");

      const sw = await serve(new Request("https://kabiro.test/sw.js"));
      expect(sw.status).toBe(200);
      expect(sw.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
      expect(sw.headers.get("cache-control")).toBe("no-store");
      expect(sw.headers.get("service-worker-allowed")).toBe("/");

      const icon = await serve(new Request("https://kabiro.test/icons/icon-192.png"));
      expect(icon.status).toBe(200);
      expect(icon.headers.get("cache-control")).toContain("max-age=3600");
    }));

  test("invalidation hub routes transactional push notifications to onPush callback", async () => {
    let listener: ((payload: string) => void) | undefined;
    const pushed: unknown[] = [];
    const hub = createReadInvalidationHub(
      {
        client: {
          listen: async (_channel, onNotify) => {
            listener = onNotify;
            return { unlisten: async () => {} };
          },
        },
      },
      { onPush: (event) => pushed.push(event) },
    );
    await hub.start();
    listener?.(
      JSON.stringify({
        kind: "push",
        userIds: ["u-1"],
        itemKey: "review:t-1",
        projectId: "p-1",
        ticketId: "t-1",
        title: "Ready for review",
        preview: "Candidate ready",
        target: "review",
      }),
    );
    expect(pushed).toEqual([
      {
        kind: "push",
        userIds: ["u-1"],
        itemKey: "review:t-1",
        projectId: "p-1",
        ticketId: "t-1",
        title: "Ready for review",
        preview: "Candidate ready",
        target: "review",
      },
    ]);
    await hub.close();
  });

  test("RFC 8291 web push encryption round-trips and RFC 8292 VAPID JWT verifies", async () => {
    const ua = createECDH("prime256v1");
    ua.generateKeys();
    const authSecret = randomBytes(16);
    const p256dh = encodeBase64Url(ua.getPublicKey(undefined, "uncompressed"));
    const auth = encodeBase64Url(authSecret);

    const message = JSON.stringify({
      title: "Agent needs your reply",
      body: "Which database migration should run first?",
      url: "/projects/p1/tickets/t1",
      tag: "kabiro:question:1",
      badgeCount: 3,
    });
    const encrypted = encryptWebPushPayload(Buffer.from(message, "utf8"), p256dh, auth);

    // Decrypt according to RFC 8291 / RFC 8188 to prove wire compatibility.
    const salt = encrypted.subarray(0, 16);
    const idLen = encrypted.readUInt8(20);
    const asPublic = encrypted.subarray(21, 21 + idLen);
    const body = encrypted.subarray(21 + idLen);
    const ecdhSecret = ua.computeSecret(asPublic);
    const keyInfo = Buffer.concat([
      Buffer.from("WebPush: info\0", "utf8"),
      ua.getPublicKey(undefined, "uncompressed"),
      asPublic,
    ]);
    const ikm = Buffer.from(hkdfSync("sha256", ecdhSecret, authSecret, keyInfo, 32));
    const cek = Buffer.from(
      hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0", "utf8"), 16),
    );
    const nonce = Buffer.from(
      hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0", "utf8"), 12),
    );
    const decipher = createDecipheriv("aes-128-gcm", cek, nonce);
    decipher.setAuthTag(body.subarray(body.length - 16));
    const decrypted = Buffer.concat([
      decipher.update(body.subarray(0, body.length - 16)),
      decipher.final(),
    ]);
    expect(decrypted.at(-1)).toBe(0x02);
    expect(decrypted.subarray(0, -1).toString("utf8")).toBe(message);

    // Verify deterministic VAPID derivation and ES256 signature.
    const pairA = deriveVapidKeyPair("test-signing-secret-1234", "https://kabiro.example.com", {});
    const pairB = deriveVapidKeyPair("test-signing-secret-1234", "https://kabiro.example.com", {});
    expect(pairA.publicKey).toBe(pairB.publicKey);
    expect(pairA.subject).toBe("https://kabiro.example.com");

    const authHeader = createVapidAuthorizationHeader(
      "https://fcm.googleapis.com",
      pairA,
      1_700_000_000,
    );
    const match = /^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/.exec(authHeader);
    expect(match).not.toBeNull();
    const [, h, c, sig, k] = match ?? [];
    expect(k).toBe(pairA.publicKey);
    const pubBytes = decodeBase64Url(pairA.publicKey);
    const pubKey = createPublicKey({
      format: "jwk",
      key: {
        kty: "EC",
        crv: "P-256",
        x: encodeBase64Url(pubBytes.subarray(1, 33)),
        y: encodeBase64Url(pubBytes.subarray(33, 65)),
      },
    });
    expect(
      verify(
        "sha256",
        Buffer.from(`${h}.${c}`, "utf8"),
        { key: pubKey, dsaEncoding: "ieee-p1363" },
        decodeBase64Url(sig ?? ""),
      ),
    ).toBe(true);

    // Verify sendWebPush status classification (201 sent, 410 gone, 502 failed).
    const statuses = [
      [201, "sent"],
      [410, "gone"],
      [502, "failed"],
    ] as const;
    for (const [httpStatus, expectedStatus] of statuses) {
      const res = await sendWebPush(
        { endpoint: "https://fcm.googleapis.com/fcm/send/abc", p256dh, auth },
        { title: "Kabiro", body: "Ready", url: "/", tag: "t" },
        pairA,
        {
          fetchImpl: async () => new Response(null, { status: httpStatus }),
          lookupImpl: async () => [{ address: "142.250.185.10" }],
        },
      );
      expect(res.status).toBe(expectedStatus);
    }
  });

  test.each([
    ["https://fcm.googleapis.com/fcm/send/abc", true],
    ["https://web.push.apple.com/Q123", true],
    ["https://updates.push.services.mozilla.com/wpush/v2/abc", true],
    ["https://wns2-bl2p.notify.windows.com/w/?token=abc", true],
    ["https://127.0.0.1.nip.io/push", false],
    ["https://evil.example.com/push", false],
    ["https://fcm.googleapis.com:8443/fcm/send/abc", false],
    ["http://fcm.googleapis.com/fcm/send/abc", false],
    ["https://127.0.0.1/push", false],
    ["https://localhost/push", false],
    ["https://10.0.0.5/push", false],
    ["https://169.254.169.254/latest", false],
    ["https://user:pass@fcm.googleapis.com/push", false],
  ] as const)("validatePushEndpoint(%s) valid=%s", (url, valid) => {
    if (valid) expect(validatePushEndpoint(url).href).toBe(url);
    else expect(() => validatePushEndpoint(url)).toThrow();
  });

  test.each([
    ["public IPv4", [{ address: "142.250.185.10" }], true],
    ["loopback IPv4", [{ address: "127.0.0.1" }], false],
    ["private 10.x", [{ address: "10.0.0.4" }], false],
    ["link-local metadata", [{ address: "169.254.169.254" }], false],
    ["loopback IPv6", [{ address: "::1" }], false],
    ["mixed public + private", [{ address: "142.250.185.10" }, { address: "192.168.1.5" }], false],
  ] as const)("assertPublicPushResolution(%s) valid=%s", async (_label, records, valid) => {
    const run = assertPublicPushResolution("fcm.googleapis.com", async () => records);
    if (valid) await expect(run).resolves.toBeUndefined();
    else await expect(run).rejects.toThrow();
  });
});
