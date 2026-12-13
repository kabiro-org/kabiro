import { afterAll, beforeAll, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  connectSubstrateBrowser,
  type SubstrateBrowserAppSocket,
  type SubstrateBrowserConfiguration,
} from "./substrate-browser-client";

const LoopbackWS = WebSocket as typeof WebSocket & {
  new (url: string, options: Bun.WebSocketOptions): Bun.WebSocket;
};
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
  close?: () => void;
};

function scope(): Cfg {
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
      close: () => h.close?.(),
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
    remote: () => Sock;
    call: (action?: string) => Promise<{ data?: string }>;
  }) => Promise<void>,
) {
  const c = scope();
  const h = makeHandlers(c);
  let remoteSock: Sock | undefined;
  const target = peer(c, {
    ...h,
    open(s) {
      remoteSock = s;
      h.open?.(s);
    },
  });
  const conn = await connectSubstrateBrowser(
    c,
    { ...noRelay, ...makeRelay(c) },
    AbortSignal.timeout(2500),
  );
  const call = (action = "browser-call") => conn.operation(opReq(c, action), async (go) => go());
  try {
    await fn({
      c,
      conn,
      frames: target.frames,
      call,
      remote: () => {
        if (!remoteSock) throw new Error("Peer not open");
        return remoteSock;
      },
    });
  } finally {
    conn.close();
    await target.server.stop(true);
  }
}

test("mTLS handshake enforces Actor identity, admission gating, and operation dispatch", async () => {
  await withSession(
    () => ({
      message: (f, s) => {
        if (f.type === "operation-request" && f.operation)
          send(s, opReply(f.operation, { data: '{"owned":true}' }));
      },
    }),
    () => ({}),
    async ({ c, conn, frames }) => {
      const op = opReq(c, "browser-renew");
      const res = await conn.operation(op, async (go) => {
        expect(frames).toHaveLength(0);
        go();
      });
      expect(res.data).toBe('{"owned":true}');
      expect(frames).toHaveLength(1);
      expect(frames[0]).toMatchObject({
        type: "operation-request",
        operation: { operationId: op.operationId },
      });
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

  const gateC = scope();
  let connects = 0;
  const gateT = peer(gateC, { open: () => connects++ });
  let conn: Awaited<ReturnType<typeof connectSubstrateBrowser>> | undefined;
  try {
    const refused = connectSubstrateBrowser(gateC, noRelay, undefined, async () => {
      throw new Error("Owned authority ended");
    });
    await expect(refused).rejects.toThrow("authority ended");
    expect(connects).toBe(0);
    conn = await connectSubstrateBrowser(gateC, noRelay, undefined, async (go) => {
      await Bun.sleep(20);
      expect(connects).toBe(0);
      go();
      expect(() => go()).toThrow("already dispatched");
    });
    expect(connects).toBe(1);
  } finally {
    conn?.close();
    await gateT.server.stop(true);
  }
});

test("App HTTP callback preserves scope and streamed Set-Cookie headers", async () => {
  const done = Promise.withResolvers<void>();
  let calls = 0;
  await withSession(
    (c) => ({
      open: (s) =>
        send(s, {
          type: "app-request",
          id: uuid(),
          scope: c.scope,
          app: "app",
          method: "POST",
          path: "/api/counter?mode=owned",
          headers: { Authorization: ["Bearer app-only"], Cookie: ["session=app-only"] },
          data: b64("owned"),
        }),
      message: (f) => {
        if (f.type === "app-end") done.resolve();
      },
    }),
    () => ({
      async requestApp(app, req, path) {
        calls++;
        expect(app).toBe("app");
        expect(path).toBe("/api/counter?mode=owned");
        expect(req.headers.get("authorization")).toBe("Bearer app-only");
        expect(req.headers.get("cookie")).toBe("session=app-only");
        expect(await req.text()).toBe("owned");
        return new Response("one original response", {
          headers: [
            ["Set-Cookie", "first=one; Path=/"],
            ["Set-Cookie", "second=two; Expires=Wed, 25 Nov 2026 10:00:00 GMT; Path=/"],
          ],
        });
      },
    }),
    async ({ frames }) => {
      await done.promise;
      expect(calls).toBe(1);
      expect(frames.find((f) => f.type === "app-head")?.headers?.["set-cookie"]).toEqual([
        "first=one; Path=/",
        "second=two; Expires=Wed, 25 Nov 2026 10:00:00 GMT; Path=/",
      ]);
      const body = Buffer.concat(
        frames.filter((f) => f.type === "app-data").map((f) => Buffer.from(f.data ?? "", "base64")),
      ).toString();
      expect(body).toBe("one original response");
    },
  );
});

test("Source callbacks survive 64x4 mixed App traffic, scope failures, and release cancelled App streams", async () => {
  const rounds = 64;
  const expected = new Map<string, unknown>();
  const received = new Map<string, unknown>();
  const finished = Promise.withResolvers<void>();
  const batchDone = new Map<string, () => void>();
  let idx = 0,
    inspections = 0;
  await withSession(
    (c) => ({
      message(f, s) {
        if (f.type === "operation-request" && f.operation) {
          const op = f.operation;
          void (async () => {
            for (let r = 0; r < rounds; r++) {
              const batch: Promise<void>[] = [];
              for (let m = 0; m < 4; m++) {
                const id = uuid();
                expected.set(id, {
                  ...c.scope,
                  app: "app",
                  headCommit: (idx++).toString(16).padStart(40, "0"),
                });
                batch.push(new Promise((res) => batchDone.set(id, res)));
                send(s, { type: "inspection-request", id, scope: c.scope, app: "app" });
                send(s, {
                  type: "app-request",
                  id: uuid(),
                  scope: c.scope,
                  app: "app",
                  method: "GET",
                  path: "/app.js",
                });
              }
              await Promise.all(batch);
            }
            send(s, opReply(op, { data: "{}" }));
          })().catch(finished.reject);
        } else if (f.type === "inspection-context" && f.id) {
          expect(received.has(f.id)).toBe(false);
          received.set(f.id, f.context);
          batchDone.get(f.id)?.();
          if (received.size === rounds * 4) finished.resolve();
        }
        if (f.type === "relay-error") finished.reject(new Error("Source callback lost"));
      },
      close: () => {
        if (received.size !== rounds * 4)
          finished.reject(new Error("Source callback lost on close"));
      },
    }),
    (c) => ({
      async inspect(app, sig) {
        expect(app).toBe("app");
        sig.throwIfAborted();
        const i = inspections++;
        await Bun.sleep(i % 3);
        sig.throwIfAborted();
        return { ...c.scope, app, headCommit: i.toString(16).padStart(40, "0") };
      },
      requestApp: async () => new Response("owned"),
    }),
    async ({ call }) => {
      await Promise.all([call(), finished.promise]);
      expect(inspections).toBe(rounds * 4);
      expect(received).toEqual(expected);
    },
  );

  // Scoped failure never retries.
  const reqIDs: string[] = [];
  let activeOp: { operationId: string; action: string } | undefined;
  let calls = 0;
  await withSession(
    (c) => ({
      message(f, s) {
        if (f.type === "operation-request" && f.operation) {
          activeOp = f.operation;
          const id = uuid();
          reqIDs.push(id);
          send(s, { type: "inspection-request", id, scope: c.scope, app: "app" });
        } else if ((f.type === "relay-error" || f.type === "inspection-context") && activeOp) {
          const extra =
            f.type === "relay-error"
              ? { error: "native Browser Source context is unavailable" }
              : { data: JSON.stringify(f.context) };
          send(s, opReply(activeOp, extra));
        }
      },
    }),
    () => ({
      async inspect() {
        if (++calls === 1) throw new Error("private Source credential and diagnostic");
        return { headCommit: "d".repeat(40) };
      },
    }),
    async ({ call, frames }) => {
      await expect(call()).rejects.toThrow("native Browser Source context is unavailable");
      expect(await call()).toEqual({ data: JSON.stringify({ headCommit: "d".repeat(40) }) });
      expect(calls).toBe(2);
      const [firstID, secondID] = reqIDs;
      if (!firstID || !secondID) throw new Error("Expected 2 request IDs");
      expect(frames.filter((f) => f.type === "relay-error")).toEqual([
        { type: "relay-error", id: firstID },
      ]);
      expect(frames.filter((f) => f.type === "inspection-context")).toEqual([
        { type: "inspection-context", id: secondID, context: { headCommit: "d".repeat(40) } },
      ]);
    },
  );

  // Cancelled App streams release across 64 rounds while Source replies deliver.
  const srcDone = new Map<string, () => void>();
  const appDone = new Map<string, () => void>();
  let appReqs = 0,
    cancelled = 0,
    inspected = 0;
  await withSession(
    (c) => ({
      message(f, s) {
        if (f.type === "operation-request" && f.operation) {
          const op = f.operation;
          void (async () => {
            for (let r = 0; r < rounds; r++) {
              const aId = uuid(),
                sId = uuid();
              const aP = new Promise<void>((res) => appDone.set(aId, res));
              const sP = new Promise<void>((res) => srcDone.set(sId, res));
              send(s, {
                type: "app-request",
                id: aId,
                scope: c.scope,
                app: "app",
                method: "GET",
                path: "/events",
              });
              await aP;
              send(s, { type: "relay-cancel", id: aId });
              send(s, { type: "inspection-request", id: sId, scope: c.scope, app: "app" });
              await sP;
            }
            send(s, opReply(op, { data: "{}" }));
          })();
        } else if (f.type === "app-head" && f.id) appDone.get(f.id)?.();
        else if (f.type === "inspection-context" && f.id) srcDone.get(f.id)?.();
      },
    }),
    () => ({
      async inspect(_app, sig) {
        sig.throwIfAborted();
        inspected++;
        return { headCommit: "e".repeat(40) };
      },
      async requestApp() {
        appReqs++;
        return new Response(
          new ReadableStream({
            cancel: () => {
              cancelled++;
            },
          }),
        );
      },
    }),
    async ({ call, frames }) => {
      await call();
      expect([appReqs, cancelled, inspected]).toEqual([rounds, rounds, rounds]);
      expect(frames.filter((f) => f.type === "inspection-context")).toHaveLength(rounds);
      expect(frames.filter((f) => ["relay-error", "app-end"].includes(f.type))).toEqual([]);
    },
  );
});

test.each(["request", "connection"] as const)(
  "discards late Source reply after %s cancellation",
  async (ended) => {
    const id = uuid();
    const entered = Promise.withResolvers<AbortSignal>();
    const reply = Promise.withResolvers<unknown>();
    await withSession(
      (c) => ({
        message: (f, s) => {
          if (f.type === "operation-request")
            send(s, { type: "inspection-request", id, scope: c.scope, app: "app" });
        },
      }),
      () => ({
        inspect: async (_app, sig) => {
          entered.resolve(sig);
          return reply.promise;
        },
      }),
      async ({ conn, frames, call, remote }) => {
        const op = call();
        void op.catch(() => {});
        try {
          const sig = await entered.promise;
          const aborted = new Promise<void>((r) =>
            sig.addEventListener("abort", () => r(), { once: true }),
          );
          if (ended === "request") send(remote(), { type: "relay-cancel", id });
          else conn.close();
          await aborted;
          reply.resolve({ headCommit: "f".repeat(40) });
          await Bun.sleep(0);
          expect(frames.filter((f) => f.id === id)).toEqual([]);
          conn.close();
          await expect(op).rejects.toThrow("ended");
        } finally {
          reply.resolve(undefined);
        }
      },
    );
  },
);

test("carries text, binary and empty App WebSocket frames over mTLS relay", async () => {
  const id = uuid();
  let cancelled = 0;
  const app = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req, srv) {
      expect(new URL(req.url).pathname + new URL(req.url).search).toBe("/hmr?q=original");
      expect(req.headers.get("cookie")).toBe("app_session=owned");
      expect(req.headers.get("authorization")).toBe("Bearer isolated-app");
      return srv.upgrade(req, { headers: { "sec-websocket-protocol": "owned-hmr" } })
        ? undefined
        : new Response(null, { status: 400 });
    },
    websocket: {
      message(s, m) {
        s.send(m);
      },
      close() {
        cancelled++;
      },
    },
  });
  const upstreams: Bun.WebSocket[] = [];
  try {
    await withSession(
      (c) => ({
        message(f, s) {
          if (f.type === "app-socket-ready")
            for (const [mt, data] of [
              [1, "original"],
              [2, Buffer.from([0, 255, 4])],
              [1, ""],
            ] as const)
              send(s, {
                type: "app-socket-message",
                id,
                scope: c.scope,
                messageType: mt,
                data: b64(data),
              });
        },
      }),
      () => ({
        async openAppSocket(appName, req, path): Promise<SubstrateBrowserAppSocket> {
          expect(appName).toBe("app");
          const ws = new LoopbackWS(`ws://127.0.0.1:${app.port}${path}`, {
            protocols: ["owned-hmr"],
            headers: req.headers,
          });
          upstreams.push(ws);
          ws.binaryType = "arraybuffer";
          const opened = Promise.withResolvers<void>();
          const messages = new ReadableStream<{ messageType: 1 | 2; data: Uint8Array }>({
            start: (ctrl) =>
              ws.addEventListener("message", (e) =>
                ctrl.enqueue({
                  messageType: typeof e.data === "string" ? 1 : 2,
                  data: Buffer.from(e.data),
                }),
              ),
          });
          ws.addEventListener("open", () => opened.resolve());
          await opened.promise;
          return {
            protocol: ws.protocol,
            messages,
            async send(mt, data) {
              req.signal.throwIfAborted();
              ws.send(mt === 1 ? Buffer.from(data).toString() : data);
            },
            close: () => ws.close(),
          };
        },
      }),
      async ({ c, frames, remote }) => {
        send(remote(), {
          type: "app-socket-open",
          id,
          app: "app",
          scope: c.scope,
          path: "/hmr?q=original",
          headers: {
            Authorization: ["Bearer isolated-app"],
            Cookie: ["app_session=owned"],
            "Sec-WebSocket-Protocol": ["owned-hmr"],
          },
        });
        while (frames.filter((f) => f.type === "app-socket-message").length < 3) await Bun.sleep(1);
        expect(
          frames
            .filter((f) => f.type === "app-socket-message")
            .map(({ messageType, data }) => ({ messageType, data })),
        ).toEqual([
          { messageType: 1, data: b64("original") },
          { messageType: 2, data: "AP8E" },
          { messageType: 1, data: "" },
        ]);
        send(remote(), { type: "relay-cancel", id });
        while (!cancelled) await Bun.sleep(1);
        expect(frames.filter((f) => f.type === "relay-error")).toEqual([]);
        expect(upstreams).toHaveLength(1);
      },
    );
  } finally {
    for (const s of upstreams) s.close();
    await app.stop(true);
  }
});

test.each(["scope", "app", "path", "replay"] as const)(
  "refuses WebSocket %s change without reconnect/replay",
  async (changed) => {
    const id = uuid();
    let calls = 0,
      connections = 0;
    const closed = Promise.withResolvers<void>();
    await withSession(
      () => ({ open: () => connections++, close: () => closed.resolve() }),
      () => ({
        async openAppSocket() {
          calls++;
          return {
            protocol: "",
            messages: new ReadableStream({ start: (c) => c.close() }),
            async send() {},
            close() {},
          };
        },
      }),
      async ({ c, frames, remote }) => {
        const fr = {
          type: "app-socket-open",
          id,
          app: changed === "app" ? "source" : "app",
          scope: changed === "scope" ? { ...c.scope, turnId: uuid() } : c.scope,
          path: changed === "path" ? "//foreign.test/" : "/hmr",
        };
        send(remote(), fr);
        if (changed === "replay") {
          await waitFrame(frames, "app-socket-close");
          send(remote(), fr);
        }
        if (changed === "path") await waitFrame(frames, "relay-error");
        else await closed.promise;
        expect(calls).toBe(changed === "replay" ? 1 : 0);
        expect(connections).toBe(1);
        expect(JSON.stringify(frames)).not.toContain(c.token);
      },
    );
  },
);

test.each("cancel connection changed-scope denied-send input-bound output-bound".split(" "))(
  "WebSocket %s ends original stream and sanitizes errors",
  async (ended) => {
    const id = uuid();
    let out!: ReadableStreamDefaultController<{ messageType: 1 | 2; data: Uint8Array }>;
    const closed = Promise.withResolvers<void>();
    const failed = Promise.withResolvers<void>();
    const held = Promise.withResolvers<void>();
    let sends = 0,
      closes = 0;
    await withSession(
      () => ({
        message: (f) => {
          if (f.type === "relay-error") failed.resolve();
        },
      }),
      () => ({
        async openAppSocket() {
          return {
            protocol: "",
            messages: new ReadableStream({
              start: (ctrl) => {
                out = ctrl;
              },
            }),
            async send() {
              if (ended === "input-bound") await held.promise;
              sends++;
              if (ended === "denied-send") throw new Error("private App token");
            },
            close() {
              closes++;
              closed.resolve();
            },
          };
        },
      }),
      async ({ c, conn, frames, remote }) => {
        try {
          send(remote(), { type: "app-socket-open", id, app: "app", scope: c.scope, path: "/" });
          await waitFrame(frames, "app-socket-ready");
          const fr = {
            type: "app-socket-message",
            id,
            scope: c.scope,
            messageType: 1,
            data: "eA==",
          };
          if (ended === "cancel") send(remote(), { type: "relay-cancel", id });
          if (ended === "connection") conn.close();
          if (ended === "changed-scope")
            send(remote(), { ...fr, scope: { ...c.scope, ownerId: "f".repeat(64) } });
          if (ended === "denied-send") send(remote(), fr);
          if (ended === "input-bound") for (let i = 0; i < 17; i++) send(remote(), fr);
          if (ended === "output-bound")
            out.enqueue({ messageType: 2, data: new Uint8Array((64 << 10) + 1) });
          await closed.promise;
          held.resolve();
          if (ended === "denied-send" || ended.endsWith("bound")) await failed.promise;
          expect(closes).toBeGreaterThan(0);
          expect(sends).toBeLessThanOrEqual(1);
          expect(JSON.stringify(frames)).not.toContain("private");
          if (ended === "denied-send" || ended.endsWith("bound"))
            expect(frames.filter((f) => f.type === "relay-error")).toHaveLength(1);
          expect(frames.filter((f) => f.type === "app-socket-message")).toEqual([]);
        } finally {
          held.resolve();
        }
      },
    );
  },
);

test("multiplexes VNC streams over mTLS WSS", async () => {
  const rx: Uint8Array[] = [];
  const serverSaw = Promise.withResolvers<Uint8Array>();
  await withSession(
    () => ({
      message(f, s) {
        if (f.type === "vnc-open") {
          send(s, { type: "vnc-ready", id: f.id });
          send(s, { type: "vnc-data", id: f.id, data: b64("RFB 003.008\n") });
        } else if (f.type === "vnc-data")
          serverSaw.resolve(Buffer.from(String(f.data ?? ""), "base64"));
        else if (f.type === "vnc-close") send(s, { type: "vnc-close", id: f.id });
      },
    }),
    () => ({}),
    async ({ conn }) => {
      const vnc = await conn.openVncStream({
        onData: (ch) => rx.push(ch),
        onClose: () => {},
      });
      vnc.send(new TextEncoder().encode("RFB 003.008\n"));
      expect(new TextDecoder().decode(await serverSaw.promise)).toBe("RFB 003.008\n");
      expect(rx.map((b) => new TextDecoder().decode(b))).toEqual(["RFB 003.008\n"]);
      vnc.close();
    },
  );
});

test("retries transient initial WebSocket router propagation errors up to 5 attempts and respects abort", async () => {
  const c = scope();
  let attempts = 0;
  const srv = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    tls: { cert, key, ca: cert, requestCert: true, rejectUnauthorized: true },
    fetch(req, server) {
      attempts++;
      if (attempts <= 2) return new Response("router propagating", { status: 503 });
      return server.upgrade(req, {
        headers: { "sec-websocket-protocol": "kabiro-native-browser-v1" },
      })
        ? undefined
        : new Response(null, { status: 400 });
    },
    websocket: {
      open(s) {
        send(s, {
          type: "browser-connected",
          actorUID: c.actorUID,
          sessionID: c.scope.sessionId,
        });
      },
      message() {},
    },
  });
  c.routerURL = `wss://127.0.0.1:${srv.port}`;
  let conn: Awaited<ReturnType<typeof connectSubstrateBrowser>> | undefined;
  try {
    conn = await connectSubstrateBrowser(c, noRelay, AbortSignal.timeout(5_000));
    expect(attempts).toBe(3);
  } finally {
    conn?.close();
    await srv.stop(true);
  }

  // Respects abort signal during retry backoff without exhausting all 5 attempts.
  const abortC = scope();
  let abortAttempts = 0;
  const abortSrv = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    tls: { cert, key, ca: cert, requestCert: true, rejectUnauthorized: true },
    fetch() {
      abortAttempts++;
      return new Response("still propagating", { status: 502 });
    },
    websocket: { message() {} },
  });
  abortC.routerURL = `wss://127.0.0.1:${abortSrv.port}`;
  const controller = new AbortController();
  const abortTimer = setTimeout(() => controller.abort(), 200);
  try {
    await expect(connectSubstrateBrowser(abortC, noRelay, controller.signal)).rejects.toThrow(
      "cancelled",
    );
    expect(abortAttempts).toBe(1);
  } finally {
    clearTimeout(abortTimer);
    await abortSrv.stop(true);
  }

  // Accepts project (proj-) atespaces for both Build Browser and Preview Desktop actors,
  // and rejects invalid atespace names and mismatched browser actor names.
  const projBuildC = scope();
  projBuildC.atespace = `proj-${"d".repeat(32)}`;
  const projBuildT = peer(projBuildC);
  let projBuildConn: Awaited<ReturnType<typeof connectSubstrateBrowser>> | undefined;
  try {
    projBuildConn = await connectSubstrateBrowser(projBuildC, noRelay, AbortSignal.timeout(2500));
  } finally {
    projBuildConn?.close();
    await projBuildT.server.stop(true);
  }
  const previewC = scope();
  previewC.atespace = `proj-${"e".repeat(32)}`;
  previewC.actorName = `preview-browser-${uuid().replaceAll("-", "")}`;
  const previewT = peer(previewC);
  let previewConn: Awaited<ReturnType<typeof connectSubstrateBrowser>> | undefined;
  try {
    previewConn = await connectSubstrateBrowser(previewC, noRelay, AbortSignal.timeout(2500));
  } finally {
    previewConn?.close();
    await previewT.server.stop(true);
  }
  const badAtespaceC = scope();
  badAtespaceC.atespace = "INVALID_ATESPACE";
  badAtespaceC.routerURL = "wss://127.0.0.1:1";
  await expect(connectSubstrateBrowser(badAtespaceC, noRelay)).rejects.toThrow();
  const wrongC = scope();
  wrongC.actorName = `browser-${uuid().replaceAll("-", "")}`;
  wrongC.routerURL = "wss://127.0.0.1:1";
  await expect(connectSubstrateBrowser(wrongC, noRelay)).rejects.toThrow("immutable Session");
});
