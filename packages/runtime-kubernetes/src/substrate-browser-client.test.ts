import { afterAll, beforeAll, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeStrictBase64 } from "./frame-transport";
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
type Sock = { send(data: string): void };
type Relay = Parameters<typeof connectSubstrateBrowser>[1];
type PeerHandlers = {
  helloUID?: string;
  open?: (s: Sock) => void;
  message?: (f: Frame, s: Sock) => void;
  beforeUpgrade?: (req: Request) => Response | undefined;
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

const send = (s: Sock, v: unknown) => s.send(JSON.stringify(v));
const opReq = (c: Cfg, action = "browser-call", operationId = uuid()) => ({
  operationId,
  action,
  runtimeAttemptId: c.runtimeAttemptId,
  generation: 1,
  data: "{}",
});
const opReply = (
  op: { operationId: string; action: string },
  extra: { data?: string; error?: string },
) => ({
  type: "operation-response",
  operation: {
    type: "operation-response",
    operationId: op.operationId,
    action: op.action,
    ...extra,
  },
});
const waitFrame = async (frames: Frame[], type: string) => {
  while (!frames.some((f) => f.type === type)) await Bun.sleep(1);
};
const noRelay: Relay = {
  openAppSocket: async () => {
    throw new Error("No App WS expected");
  },
  requestApp: async () => {
    throw new Error("No App HTTP expected");
  },
  inspect: async () => {
    throw new Error("No Source read expected");
  },
};

function peer(c: Cfg, h: PeerHandlers = {}) {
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
        req.headers.get("x-kabiro-actor-uid") !== c.actorUID ||
        req.headers.get("x-kabiro-browser-session") !== c.scope.sessionId ||
        req.headers.get("ate-target-actor") !== `${c.atespace}/${c.actorName}` ||
        new URL(req.url).pathname !== "/internal/kabiro-browser"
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
        const f = JSON.parse(String(raw)) as Frame;
        frames.push(f);
        h.message?.(f, s);
      },
    },
  });
  c.routerURL = `wss://127.0.0.1:${server.port}`;
  return { server, frames };
}

async function withSession(
  makeHandlers: (c: Cfg) => PeerHandlers,
  makeRelay: (c: Cfg) => Partial<Relay>,
  fn: (ctx: {
    c: Cfg;
    conn: Awaited<ReturnType<typeof connectSubstrateBrowser>>;
    frames: Frame[];
  }) => Promise<void>,
) {
  const c = scope();
  const target = peer(c, makeHandlers(c));
  const conn = await connectSubstrateBrowser(
    c,
    { ...noRelay, ...makeRelay(c) },
    AbortSignal.timeout(2500),
  );
  try {
    await fn({ c, conn, frames: target.frames });
  } finally {
    conn.close();
    await target.server.stop(true);
  }
}

test("mTLS handshake enforces Actor identity, retries transient upgrades, and dispatches operations", async () => {
  await withSession(
    () => ({
      message: (f, s) => {
        if (f.type === "operation-request" && f.operation) {
          if (f.operation.action === "browser-fail")
            send(s, opReply(f.operation, { error: "tool boom" }));
          else send(s, opReply(f.operation, { data: '{"owned":true}' }));
        }
      },
    }),
    () => ({}),
    async ({ c, conn, frames }) => {
      const op = opReq(c, "browser-renew");
      expect((await conn.operation(op)).data).toBe('{"owned":true}');
      expect(frames[0]).toMatchObject({
        type: "operation-request",
        operation: { operationId: op.operationId },
      });
      await expect(conn.operation(opReq(c, "browser-fail"))).rejects.toBeInstanceOf(
        SubstrateBrowserOperationError,
      );
      await expect(conn.operation({ ...opReq(c), generation: 2 })).rejects.toThrow(
        "does not match its execution",
      );
    },
  );

  const badC = scope();
  const badT = peer(badC, { helloUID: uuid() });
  try {
    await expect(connectSubstrateBrowser(badC, noRelay)).rejects.toThrow("invalid");
    expect(badT.frames).toHaveLength(0);
  } finally {
    await badT.server.stop(true);
  }

  let upgrades = 0;
  const retryC = scope();
  const retryT = peer(retryC, {
    beforeUpgrade: () => (++upgrades < 3 ? new Response("warming", { status: 503 }) : undefined),
  });
  try {
    const conn = await connectSubstrateBrowser(retryC, noRelay, AbortSignal.timeout(3000));
    conn.close();
    expect(upgrades).toBe(3);
  } finally {
    await retryT.server.stop(true);
  }
});

test("App HTTP, WebSocket, inspection, and VNC relays preserve scope and streaming", async () => {
  const httpDone = Promise.withResolvers<void>();
  const wsDone = Promise.withResolvers<void>();
  const inspectDone = Promise.withResolvers<void>();
  const sentWS: Array<{ messageType: number; text: string }> = [];

  let closeUpstreamWS: (() => void) | undefined;
  await withSession(
    (c) => ({
      open: (s) => {
        send(s, {
          type: "app-request",
          id: uuid(),
          scope: c.scope,
          app: "app",
          method: "POST",
          path: "/api/items?a=1",
          headers: { Authorization: ["Bearer app-tok"] },
          data: b64("payload"),
        });
        send(s, {
          type: "app-socket-open",
          id: uuid(),
          app: "app",
          path: "/ws",
          headers: {},
        });
        send(s, { type: "inspection-request", id: uuid(), app: "app" });
      },
      message: (f, s) => {
        if (f.type === "app-end") httpDone.resolve();
        if (f.type === "app-socket-ready" && f.id)
          send(s, { type: "app-socket-message", id: f.id, messageType: 1, data: b64("hi") });
        if (f.type === "app-socket-close") wsDone.resolve();
        if (f.type === "inspection-context") inspectDone.resolve();
        if (f.type === "vnc-open" && f.id) {
          send(s, { type: "vnc-ready", id: f.id });
          send(s, { type: "vnc-data", id: f.id, data: b64("RFB") });
        }
      },
    }),
    () => ({
      requestApp: async (app, req, path) => {
        expect(app).toBe("app");
        expect(path).toBe("/api/items?a=1");
        expect(req.headers.get("authorization")).toBe("Bearer app-tok");
        expect(await req.text()).toBe("payload");
        const headers = new Headers({ "content-type": "text/plain" });
        headers.append("set-cookie", "a=1; Path=/");
        headers.append("set-cookie", "b=2; Path=/");
        return new Response("ok", { status: 201, headers });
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
    }),
    async ({ conn, frames }) => {
      await Promise.all([httpDone.promise, wsDone.promise, inspectDone.promise]);
      const head = frames.find((f) => f.type === "app-head");
      expect(head?.headers?.["set-cookie"]).toEqual(["a=1; Path=/", "b=2; Path=/"]);
      expect(frames.find((f) => f.type === "inspection-context")?.context).toEqual({
        app: "app",
        clean: true,
      });
      expect(sentWS).toEqual([{ messageType: 1, text: "hi" }]);

      const vncRx: string[] = [];
      const vnc = await conn.openVncStream({
        onData: (chunk) => vncRx.push(Buffer.from(chunk).toString("utf8")),
        onClose: () => {},
      });
      vnc.send(Buffer.from("input"));
      await waitFrame(frames, "vnc-data");
      expect(vncRx).toEqual(["RFB"]);
      vnc.close();
      await waitFrame(frames, "vnc-close");
    },
  );
});

test.each([
  ["empty", "", 16, ""],
  ["undefined", undefined, 16, ""],
  ["valid", b64("hello world"), 16, "hello world"],
  ["exact bound", b64("abcd"), 4, "abcd"],
  ["exceeds maxBytes", b64("abcde"), 4, null],
  ["huge encoded string", "A".repeat(100), 4, null],
] as const)("decodeStrictBase64 handles %s", (_label, input, maxBytes, expected) => {
  if (expected === null)
    expect(() => decodeStrictBase64(input, maxBytes, "exceeds bound")).toThrow("exceeds bound");
  else expect(decodeStrictBase64(input, maxBytes, "exceeds bound").toString("utf8")).toBe(expected);
});
