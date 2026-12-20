import { afterAll, beforeAll, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  decodeBinarySocketFrame,
  decodeBinaryStreamFrame,
  decodeStrictBase64,
  encodeBinarySocketFrame,
} from "./frame-transport";
import {
  connectSubstrateBrowser,
  createBrowserHttpObserver,
  type SubstrateBrowserConfiguration,
  SubstrateBrowserOperationError,
} from "./substrate-browser-client";

const uuid = () => crypto.randomUUID();
const b64 = (v: string | Buffer) => Buffer.from(v).toString("base64");
let dir = "",
  cert = "",
  key = "",
  cred = "";

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "kabiro-native-browser-tls-"));
  const kp = generateKeyPairSync("ec", {
    namedCurve: "prime256v1",
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  await writeFile(join(dir, "key.pem"), kp.privateKey, { mode: 0o600 });
  const cmd = Bun.spawn(
    [
      "openssl",
      "req",
      "-x509",
      "-new",
      "-key",
      join(dir, "key.pem"),
      "-days",
      "1",
      "-subj",
      "/CN=atenet-router.ate-system.svc",
      "-addext",
      "subjectAltName=DNS:atenet-router.ate-system.svc",
      "-addext",
      "extendedKeyUsage=serverAuth,clientAuth",
      "-out",
      join(dir, "ca.pem"),
    ],
    { stdout: "ignore", stderr: "pipe" },
  );
  if ((await cmd.exited) !== 0) throw new Error(await new Response(cmd.stderr).text());
  cert = await readFile(join(dir, "ca.pem"), "utf8");
  key = await readFile(join(dir, "key.pem"), "utf8");
  cred = join(dir, "credential.pem");
  await writeFile(cred, cert + key, { mode: 0o600 });
});

afterAll(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});

type Cfg = SubstrateBrowserConfiguration;
type Frame = {
  type: string;
  id?: string;
  headers?: Record<string, string[]>;
  data?: string;
  messageType?: number;
};
type Relay = Parameters<typeof connectSubstrateBrowser>[1];
const dec = new TextDecoder();
const send = (s: { send(d: string | Uint8Array): void }, v: unknown) => s.send(JSON.stringify(v));
const noRelay: Relay = {
  openAppSocket: async () => {
    throw new Error("unexpected");
  },
  requestApp: async () => {
    throw new Error("unexpected");
  },
};

function scope(overrides: Partial<Cfg> = {}): Cfg {
  const sessionId = uuid();
  return {
    routerURL: "",
    caFile: join(dir, "ca.pem"),
    credentialFile: cred,
    atespace: `fa-${"a".repeat(32)}`,
    actorName: `browser-${sessionId.replaceAll("-", "")}`,
    actorUID: uuid(),
    runtimeAttemptId: uuid(),
    generation: 1,
    scope: { sessionId, turnId: uuid(), agentSessionId: "ses_owned", ownerId: "b".repeat(64) },
    token: "c".repeat(64),
    apps: ["app"],
    ...overrides,
  };
}

function peer(
  c: Cfg,
  h: {
    helloType?: string;
    recording?: Buffer;
    open?: (s: { send(d: string | Uint8Array): void }) => void;
    message?: (f: Frame, s: { send(d: string | Uint8Array): void }) => void;
    beforeUpgrade?: (req: Request) => Response | undefined;
  } = {},
) {
  const frames: Frame[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    tls: { cert, key, ca: cert, requestCert: true, rejectUnauthorized: true },
    async fetch(req, srv) {
      const early = h.beforeUpgrade?.(req);
      if (early) return early;
      if (
        req.headers.get("authorization") !== `Bearer ${c.token}` ||
        req.headers.get("x-kabiro-actor-uid") !== c.actorUID ||
        req.headers.get("x-kabiro-browser-session") !== c.scope.sessionId
      )
        return new Response(null, { status: 403 });
      const pathname = new URL(req.url).pathname;
      if (req.method === "POST" && pathname === "/operation") {
        const op = (await req.json()) as { operationId: string; action: string };
        return Response.json({
          type: "operation-response",
          operationId: op.operationId,
          action: op.action,
          ...(op.action === "browser-fail" ? { error: "tool boom" } : { data: '{"owned":true}' }),
        });
      }
      if (req.method === "GET" && pathname === "/recording") {
        if (!h.recording) return new Response("missing", { status: 404 });
        return new Response(new Uint8Array(h.recording), {
          headers: {
            "content-type": "video/webm",
            "content-length": String(h.recording.byteLength),
          },
        });
      }
      return srv.upgrade(req, { headers: { "sec-websocket-protocol": "kabiro-native-browser-v1" } })
        ? undefined
        : new Response(null, { status: 400 });
    },
    websocket: {
      open(s) {
        send(s, {
          type: h.helloType ?? "browser-connected",
          actorUID: c.actorUID,
          sessionID: c.scope.sessionId,
        });
        h.open?.(s);
      },
      message(s, raw) {
        let f: Frame;
        if (typeof raw === "string") f = JSON.parse(raw) as Frame;
        else {
          const u = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
          const app = decodeBinaryStreamFrame(u, 0x02);
          const ws = decodeBinarySocketFrame(u, 0x03);
          if (app) f = { type: "app-data", id: app.id, data: dec.decode(app.payload) };
          else if (ws)
            f = {
              type: "app-socket-message",
              id: ws.id,
              messageType: ws.messageType,
              data: dec.decode(ws.payload),
            };
          else throw new Error("Unexpected binary frame");
        }
        frames.push(f);
        h.message?.(f, s);
      },
    },
  });
  c.routerURL = `wss://127.0.0.1:${server.port}`;
  return { server, frames };
}

test("mTLS handshake enforces Actor identity, retries 503 upgrades, dispatches HTTP operations, and streams /recording", async () => {
  const c = scope();
  const webm = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(1024, 0x42)]);
  const target = peer(c, { recording: webm });
  const conn = await connectSubstrateBrowser(c, noRelay, AbortSignal.timeout(2500));
  try {
    expect(
      (
        await conn.operation({
          operationId: uuid(),
          action: "browser-call",
          runtimeAttemptId: c.runtimeAttemptId,
          generation: 1,
          data: "{}",
        })
      ).data,
    ).toBe('{"owned":true}');
    await expect(
      conn.operation({
        operationId: uuid(),
        action: "browser-fail",
        runtimeAttemptId: c.runtimeAttemptId,
        generation: 1,
        data: "{}",
      }),
    ).rejects.toBeInstanceOf(SubstrateBrowserOperationError);
    const downloaded = await conn.downloadRecording(webm.byteLength);
    expect(downloaded.equals(webm)).toBe(true);
    await expect(conn.downloadRecording(webm.byteLength - 1)).rejects.toThrow("exceeds its bound");
  } finally {
    conn.close();
    await target.server.stop(true);
  }

  const badC = scope();
  const badT = peer(badC, { helloType: "unexpected" });
  try {
    await expect(connectSubstrateBrowser(badC, noRelay)).rejects.toThrow("invalid");
  } finally {
    await badT.server.stop(true);
  }

  let upgrades = 0;
  const retryC = scope();
  const retryT = peer(retryC, {
    beforeUpgrade: () => (++upgrades < 3 ? new Response("warming", { status: 503 }) : undefined),
  });
  try {
    (await connectSubstrateBrowser(retryC, noRelay, AbortSignal.timeout(3000))).close();
    expect(upgrades).toBe(3);
  } finally {
    await retryT.server.stop(true);
  }
});

test("App HTTP and WebSocket relays preserve scope and binary streaming", async () => {
  const [httpDone, wsDone] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const sentWS: Array<{ messageType: number; text: string }> = [];
  let closeUpstreamWS: (() => void) | undefined;
  const c = scope();
  const target = peer(c, {
    open: (s) => {
      send(s, {
        type: "app-request",
        id: uuid(),
        app: "app",
        method: "POST",
        path: "/api/items?a=1",
        headers: { Authorization: ["Bearer tok"] },
        data: b64("payload"),
      });
      send(s, { type: "app-socket-open", id: uuid(), app: "app", path: "/ws", headers: {} });
    },
    message: (f, s) => {
      if (f.type === "app-end") httpDone.resolve();
      if (f.type === "app-socket-ready" && f.id)
        s.send(encodeBinarySocketFrame(0x03, f.id, 1, Buffer.from("hi")));
      if (f.type === "app-socket-close") wsDone.resolve();
    },
  });
  const conn = await connectSubstrateBrowser(
    c,
    {
      requestApp: async (_app, req, path) => {
        expect([path, req.headers.get("authorization"), await req.text()]).toEqual([
          "/api/items?a=1",
          "Bearer tok",
          "payload",
        ]);
        return new Response("ok", { status: 201 });
      },
      openAppSocket: async () => ({
        protocol: "chat",
        messages: new ReadableStream({
          start(ctrl) {
            ctrl.enqueue({ messageType: 1, data: Buffer.from("echo") });
            closeUpstreamWS = () => ctrl.close();
          },
        }),
        send: async (messageType, data) => {
          sentWS.push({ messageType, text: Buffer.from(data).toString("utf8") });
          closeUpstreamWS?.();
        },
        close: () => {},
      }),
    },
    AbortSignal.timeout(2500),
  );
  try {
    await Promise.all([httpDone.promise, wsDone.promise]);
    expect(target.frames.find((f) => f.type === "app-data")?.data).toBe("ok");
    expect(target.frames.find((f) => f.type === "app-socket-message")).toMatchObject({
      messageType: 1,
      data: "echo",
    });
    expect(sentWS).toEqual([{ messageType: 1, text: "hi" }]);
  } finally {
    conn.close();
    await target.server.stop(true);
  }
});

test("createBrowserHttpObserver sanitizes CORS/cookie attributes and bounds history pagination", () => {
  const observer = createBrowserHttpObserver([{ name: "web", target: "http://127.0.0.1:3000" }]);
  const headers = new Headers({
    "access-control-allow-origin": "http://127.0.0.1:3000",
    "access-control-allow-credentials": "true",
    vary: "Accept-Encoding, Origin",
    "x-private": "private-response-secret",
  });
  headers.append(
    "set-cookie",
    "session=private-cookie-secret; Path=/admin; HttpOnly; Secure; SameSite=Lax; Max-Age=3600",
  );
  observer.observe(
    "web",
    new Request("http://browser.internal/admin/login?secret=private-query-secret", {
      method: "POST",
      headers: {
        authorization: "Bearer private-request-secret",
        origin: "http://127.0.0.1:3000",
      },
    }),
    "/admin/login?secret=private-query-secret",
    new Response(null, { status: 204, headers }),
  );
  const firstPage = observer.page("web", 0);
  const serialized = JSON.stringify(firstPage);
  expect(firstPage.observations).toHaveLength(1);
  expect(firstPage.observations[0]).toMatchObject({
    method: "POST",
    path: "/admin/login",
    requestOrigin: "http://web.kabiro.invalid",
    status: 204,
    cors: {
      appAllowOrigin: "http://127.0.0.1:3000",
      browserAllowOrigin: "http://web.kabiro.invalid",
      allowCredentials: "true",
      varyOrigin: true,
    },
    cookies: [
      {
        name: "session",
        path: "/admin",
        domain: "host-only",
        httpOnly: true,
        secure: true,
        sameSite: "lax",
        maxAge: 3600,
      },
    ],
    omittedCookieHeaders: 0,
  });
  for (const secret of [
    "private-request-secret",
    "private-cookie-secret",
    "private-query-secret",
    "private-response-secret",
  ]) {
    expect(serialized).not.toContain(secret);
  }
  expect(observer.page("other", 0).observations).toHaveLength(0);

  // Ring buffer overflow, foreign origin/domain redaction, >4 cookies, and pagination.
  const overflow = createBrowserHttpObserver([{ name: "web", target: "http://127.0.0.1:3000" }]);
  for (let i = 0; i < 67; i++) {
    const h = new Headers({
      "access-control-allow-origin": "https://private-origin-secret.invalid",
      "access-control-allow-credentials": "private-credentials-secret",
    });
    for (let j = 0; j < 9; j++) {
      h.append(
        "set-cookie",
        `session${j}=private-cookie-secret; Domain=private-domain-secret.invalid; Path=/admin; SameSite=None; Secure; Partitioned`,
      );
    }
    overflow.observe(
      "web",
      new Request("http://browser.internal/x", {
        method: "GET",
        headers: { origin: "https://private-req-secret.invalid" },
      }),
      `/${"x".repeat(513)}?private=1`,
      new Response(null, { status: 204, headers: h }),
    );
  }
  let pg = overflow.page("web", 0);
  expect(pg.historyTruncated).toBe(true);
  expect(pg.more).toBe(true);
  expect(pg.observations).toHaveLength(8);
  expect(pg.observations[0]).toMatchObject({
    sequence: 4,
    requestOrigin: "redacted-or-invalid",
    omittedCookieHeaders: 5,
    cors: { appAllowOrigin: "redacted-or-invalid", allowCredentials: "invalid" },
  });
  expect(pg.observations[0]?.path).toContain("omitted");
  expect(pg.observations[0]?.cookies).toHaveLength(4);
  expect(pg.observations[0]?.cookies[0]?.domain).toBe("redacted-or-invalid");
  expect(JSON.stringify(pg)).not.toContain("private-");
  let seen = pg.observations.length;
  while (pg.more) {
    const prev = pg.nextAfter;
    pg = overflow.page("web", prev);
    expect(pg.historyTruncated).toBe(false);
    expect(pg.nextAfter).toBeGreaterThan(prev);
    seen += pg.observations.length;
  }
  expect(seen).toBe(64);
});

test.each([
  ["empty", "", 16, ""],
  ["valid", b64("hello world"), 16, "hello world"],
  ["exceeds maxBytes", b64("abcde"), 4, null],
] as const)("decodeStrictBase64 handles %s", (_label, input, maxBytes, expected) => {
  if (expected === null)
    expect(() => decodeStrictBase64(input, maxBytes, "exceeds")).toThrow("exceeds");
  else expect(decodeStrictBase64(input, maxBytes, "exceeds").toString("utf8")).toBe(expected);
});
