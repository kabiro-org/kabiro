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
  encodeBinaryStreamFrame,
} from "./frame-transport";
import {
  connectSubstrateBrowser,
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
  operation?: { operationId: string; action: string };
  headers?: Record<string, string[]>;
  data?: string;
  context?: unknown;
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
  inspect: async () => {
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
    helloUID?: string;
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
    fetch(req, srv) {
      const early = h.beforeUpgrade?.(req);
      if (early) return early;
      if (
        req.headers.get("authorization") !== `Bearer ${c.token}` ||
        req.headers.get("x-kabiro-actor-uid") !== c.actorUID
      )
        return new Response(null, { status: 403 });
      return srv.upgrade(req, { headers: { "sec-websocket-protocol": "kabiro-native-browser-v1" } })
        ? undefined
        : new Response(null, { status: 400 });
    },
    websocket: {
      open(s) {
        send(s, {
          type: "browser-connected",
          actorUID: h.helloUID ?? c.actorUID,
          sessionID: c.scope.sessionId,
        });
        h.open?.(s);
      },
      message(s, raw) {
        let f: Frame;
        if (typeof raw === "string") f = JSON.parse(raw) as Frame;
        else {
          const u = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
          const vnc = decodeBinaryStreamFrame(u, 0x01);
          const app = decodeBinaryStreamFrame(u, 0x02);
          const ws = decodeBinarySocketFrame(u, 0x03);
          if (vnc) f = { type: "vnc-data", id: vnc.id, data: dec.decode(vnc.payload) };
          else if (app) f = { type: "app-data", id: app.id, data: dec.decode(app.payload) };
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

test("mTLS handshake enforces Actor identity, retries 503 upgrades, and dispatches operations", async () => {
  const c = scope();
  const target = peer(c, {
    message: (f, s) => {
      if (f.type === "operation-request" && f.operation)
        send(s, {
          type: "operation-response",
          operation: {
            type: "operation-response",
            operationId: f.operation.operationId,
            action: f.operation.action,
            ...(f.operation.action === "browser-fail"
              ? { error: "tool boom" }
              : { data: '{"owned":true}' }),
          },
        });
    },
  });
  const conn = await connectSubstrateBrowser(c, noRelay, AbortSignal.timeout(2500));
  try {
    expect(
      (
        await conn.operation({
          operationId: uuid(),
          action: "browser-renew",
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
    await expect(
      conn.operation({
        operationId: uuid(),
        action: "browser-call",
        runtimeAttemptId: c.runtimeAttemptId,
        generation: 2,
        data: "{}",
      }),
    ).rejects.toThrow("does not match its execution");
  } finally {
    conn.close();
    await target.server.stop(true);
  }

  const badC = scope();
  const badT = peer(badC, { helloUID: uuid() });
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

test("App HTTP, WebSocket, inspection, and VNC relays preserve scope and binary streaming", async () => {
  const [httpDone, wsDone, inspectDone] = [
    Promise.withResolvers<void>(),
    Promise.withResolvers<void>(),
    Promise.withResolvers<void>(),
  ];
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
      send(s, { type: "inspection-request", id: uuid(), app: "app" });
    },
    message: (f, s) => {
      if (f.type === "app-end") httpDone.resolve();
      if (f.type === "app-socket-ready" && f.id)
        s.send(encodeBinarySocketFrame(0x03, f.id, 1, Buffer.from("hi")));
      if (f.type === "app-socket-close") wsDone.resolve();
      if (f.type === "inspection-context") inspectDone.resolve();
      if (f.type === "vnc-open" && f.id) {
        send(s, { type: "vnc-ready", id: f.id });
        s.send(encodeBinaryStreamFrame(0x01, f.id, Buffer.from("RFB")));
      }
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
      inspect: async (app) => ({ app, clean: true }),
    },
    AbortSignal.timeout(2500),
  );
  try {
    await Promise.all([httpDone.promise, wsDone.promise, inspectDone.promise]);
    expect(target.frames.find((f) => f.type === "app-data")?.data).toBe("ok");
    expect(target.frames.find((f) => f.type === "app-socket-message")).toMatchObject({
      messageType: 1,
      data: "echo",
    });
    expect(target.frames.find((f) => f.type === "inspection-context")?.context).toEqual({
      app: "app",
      clean: true,
    });
    expect(sentWS).toEqual([{ messageType: 1, text: "hi" }]);

    const vncRx: string[] = [];
    const vnc = await conn.openVncStream({
      onData: (ch) => vncRx.push(Buffer.from(ch).toString("utf8")),
      onClose: () => {},
    });
    vnc.send(Buffer.from("input"));
    while (!target.frames.some((f) => f.type === "vnc-data")) await Bun.sleep(1);
    expect([target.frames.find((f) => f.type === "vnc-data")?.data, vncRx]).toEqual([
      "input",
      ["RFB"],
    ]);
    vnc.close();
  } finally {
    conn.close();
    await target.server.stop(true);
  }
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
