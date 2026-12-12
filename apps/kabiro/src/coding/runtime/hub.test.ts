import { expect, spyOn, test } from "bun:test";
import type { ServerWebSocket } from "bun";
import { createRuntimeWriterBoundary } from "./browser-writer";
import {
  appRuntimeHeaders,
  appRuntimeSocketContext,
  RuntimeHub,
  type RuntimeSocketData,
  safeRuntimeHeaders,
  scopeAppCookies,
  scopeTheiaConnectionCookie,
  theiaConnectionToken,
} from "./hub";
import { RuntimeProcessEvents, type RuntimeProcessSnapshot } from "./hub-frames";

const LoopbackWS = WebSocket as typeof WebSocket & {
  new (url: string, options: Bun.WebSocketOptions): Bun.WebSocket;
};
const b64 = (v: string | Buffer) => Buffer.from(v).toString("base64");
const R = (url: string, init?: RequestInit) => new Request(url, init);
const admit = async (send: () => void) => send();
const AID = "01994a7d-0000-7000-8000-000000000001";
const AHEX = AID.replaceAll("-", "");

type Frame = Record<string, unknown> & {
  type?: string;
  streamId?: string;
  action?: string;
  path?: string;
  operationId?: string;
  appAuthorization?: string;
  headers?: Record<string, string>;
};
type WS = ServerWebSocket<RuntimeSocketData>;
type Guard = (send: () => void) => Promise<void>;
type HubOpts = {
  onStatus?: (id: string, phase: string) => Promise<void>;
  p?: boolean;
  c?: boolean;
  actor?: string;
};

const connSock = (
  role: "parent" | "child",
  attemptID = "attempt",
  sink?: Frame[],
  onClose?: (code?: number) => void,
) =>
  ({
    data: { kind: "connector", role, attemptID, generation: 1 },
    close: (code?: number) => onClose?.(code),
    send: (raw: string | Buffer | Uint8Array) => {
      sink?.push(JSON.parse(String(raw)));
      return 1;
    },
    getBufferedAmount: () => 0,
  }) as unknown as WS;

const browserSock = (
  channel: string,
  extra: Record<string, unknown> = {},
  rx?: string[],
  closed?: number[],
) =>
  ({
    data: { kind: "browser", attemptID: "attempt", channel, path: "/", ...extra },
    send: (raw: string) => {
      rx?.push(String(raw));
      return 1;
    },
    close: (code = 1000) => {
      closed?.push(code);
    },
  }) as unknown as WS;

const spoofedHdrs = (origin: string, extra: Record<string, string> = {}) => ({
  host: "spoofed.test",
  origin,
  authorization: "Bearer kabiro-secret",
  cookie: "kabiro_runtime_access=secret; starter.session_token=app",
  forwarded: "host=spoofed.test;proto=http",
  "x-forwarded-host": "spoofed.test",
  "x-forwarded-proto": "http",
  "x-forwarded-prefix": "/spoofed",
  ...extra,
});

function createHub(opts: HubOpts = {}) {
  let now = 0;
  const phases: string[] = [];
  const hub = new RuntimeHub(
    opts.onStatus ??
      (async (_id, phase) => {
        phases.push(phase);
      }),
    () => now,
  );
  const sent = { parent: [] as Frame[], child: [] as Frame[] };
  const parent = connSock("parent", "attempt", sent.parent);
  const child = connSock("child", "attempt", sent.child);
  if (opts.actor !== undefined) hub.allow("attempt", 1, "parent", "child", opts.actor || undefined);
  if (opts.p) hub.open(parent);
  if (opts.c) hub.open(child);
  const msg = (s: WS, p: Record<string, unknown>) => hub.message(s, JSON.stringify(p));
  const hello = (
    role: "parent" | "child",
    channels: Array<{ name: string; kind: string; target?: string }> = [],
    extra: Record<string, unknown> = {},
    s = role === "parent" ? parent : child,
  ) => msg(s, { type: "hello", role, channels, ...extra });
  const helloP = (src = false, extra: Record<string, unknown> = {}, s = parent) =>
    hello("parent", src ? [{ name: "source", kind: "source" }] : [], extra, s);
  const helloC = (
    ch: Array<{ name: string; kind: string; target?: string }> = [],
    extra: Record<string, unknown> = {},
    s = child,
  ) => hello("child", ch, extra, s);
  const status = (s: WS, phase: string, error?: string) =>
    msg(s, { type: "status", phase, ...(error ? { error } : {}) });
  const proc = (
    s: WS,
    process: string,
    processState: string,
    extra: Record<string, unknown> = {},
  ) => msg(s, { type: "process-state", process, processState, ...extra });
  const out = (s: WS, process: string, text: string) =>
    msg(s, { type: "process-output", process, data: b64(text) });
  const term = (c: number, rev: number, busy = c, cmd = 0) =>
    msg(child, {
      type: "terminal-state",
      terminalCount: c,
      terminalBusy: busy,
      terminalRevision: rev,
      commandCount: cmd,
    });
  const replyHTTP = (
    s: WS,
    streamId: unknown,
    code = 200,
    extra: Record<string, unknown> = {},
    end = true,
  ) => {
    msg(s, { type: "http-response", streamId, status: code, ...extra });
    if (end) msg(s, { type: "stream-end", streamId });
  };
  const replyOp = (
    s: WS,
    operationId: unknown,
    action?: unknown,
    extra: Record<string, unknown> = {},
  ) => msg(s, { type: "operation-response", operationId, ...(action ? { action } : {}), ...extra });
  const req = (
    ch: string,
    path: string,
    r = R(`http://${ch}${path}`),
    guard?: Guard,
    access?: string,
    originScoped?: boolean,
  ) => hub.request("attempt", ch, r, path, guard, access, originScoped);
  const appReq = (ch: string, path: string, r = R(`https://app.test${path}`), guard = admit) =>
    hub.requestBrowserApp("attempt", ch, r, path, guard);
  const pOp = (id: string, action: string, extra: Record<string, unknown> = {}, guard?: Guard) =>
    hub.parentOperation("attempt", { operationId: id, action, ...extra }, guard);
  const cOp = (id: string, action: string, extra: Record<string, unknown> = {}) =>
    hub.childOperation("attempt", { operationId: id, action, ...extra });
  const cReq = (id: string, action: string, extra: Record<string, unknown> = {}, guard?: Guard) =>
    hub.childRequest("attempt", { operationId: id, action, ...extra }, guard);
  const lastId = (role: "parent" | "child" = "child") =>
    sent[role].findLast((v) => v.type === "http-request")?.streamId;
  const setNow = (v: number) => {
    now = v;
  };
  return {
    hub,
    parent,
    child,
    sent,
    phases,
    msg,
    hello,
    helloP,
    helloC,
    status,
    proc,
    out,
    term,
    replyHTTP,
    replyOp,
    req,
    appReq,
    pOp,
    cOp,
    cReq,
    lastId,
    setNow,
  };
}

async function withHub<T>(opts: HubOpts, fn: (f: ReturnType<typeof createHub>) => Promise<T> | T) {
  const f = createHub(opts);
  try {
    return await fn(f);
  } finally {
    f.hub.revoke("attempt");
  }
}

async function runHeldGuard(
  start: (guard: Guard) => Promise<unknown>,
  onEntered: () => void | Promise<void>,
  onDeny?: () => boolean,
) {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const joined = Promise.withResolvers<void>();
  const p = start(async (send) => {
    entered.resolve();
    await release.promise;
    try {
      if (onDeny?.()) throw new Error("private authority denied");
      send();
    } finally {
      joined.resolve();
    }
  }).then(
    () => "sent",
    (e: Error) => e.message,
  );
  try {
    await entered.promise;
    await onEntered();
    release.resolve();
    await joined.promise;
    return await p;
  } finally {
    release.resolve();
    await joined.promise.catch(() => {});
    await p;
  }
}

function appSocketFx() {
  const f = createHub({ c: true, actor: "original-actor" });
  const hello = (target = "http://127.0.0.1:3000") =>
    f.helloC([{ name: "app", kind: "app", target }]);
  hello();
  const identity = { generation: 1, actorUID: "original-actor", target: "http://127.0.0.1:3000" };
  const abort = new AbortController();
  const open = (guard = admit, headers?: HeadersInit) =>
    f.hub.openBrowserAppSocket(
      "attempt",
      "app",
      R("http://browser.internal/events?owned=1", {
        signal: abort.signal,
        ...(headers ? { headers } : {}),
      }),
      "/events?owned=1",
      identity,
      guard,
    );
  const ready = () => {
    const sid = f.sent.child.find((v) => v.type === "websocket-open")?.streamId;
    f.msg(f.child, { type: "websocket-ready", streamId: sid });
    return sid as string;
  };
  const endAuth = (ended: string) => {
    if (ended === "actor") f.hub.allow("attempt", 1, "parent", "child", "other-actor");
    if (ended === "generation") f.hub.allow("attempt", 2, "parent", "child", "original-actor");
    if (ended === "target") hello("http://127.0.0.1:3999");
    if (ended === "child") {
      f.hub.close(f.child);
      f.hub.open(connSock("child"));
    }
    if (ended === "cancel") abort.abort();
    if (ended === "stop") f.hub.stop("attempt");
    if (ended === "suspend") f.hub.suspend("attempt");
  };
  return { ...f, sent: f.sent.child, hello, identity, abort, open, ready, endAuth };
}

test.each("denied actor generation target child cancel stop suspend".split(" "))(
  "Browser App WS: held opening cannot dispatch after %s",
  async (ended) => {
    const f = appSocketFx();
    try {
      const res = await runHeldGuard(
        (g) => f.open(g, { authorization: "Bearer isolated-app" }),
        () => f.endAuth(ended),
        () => ended === "denied",
      );
      expect(res).not.toBe("sent");
      expect(f.sent.filter((v) => v.type === "websocket-open")).toEqual([]);
    } finally {
      f.hub.revoke("attempt");
    }
  },
);

test.each("actor generation target child cancel stop suspend".split(" "))(
  "Browser App WS: held data send cannot outlive %s",
  async (ended) => {
    const f = appSocketFx();
    let sendGuard: Guard | undefined;
    const opened = f.open(
      async (send) => {
        if (sendGuard) await sendGuard(send);
        else send();
      },
      { authorization: "Bearer isolated-app" },
    );
    f.ready();
    try {
      const sock = await opened;
      const res = await runHeldGuard(
        (g) => {
          sendGuard = g;
          return sock.send(1, Buffer.from("never replay"));
        },
        () => f.endAuth(ended),
      );
      expect(res).not.toBe("sent");
      expect(f.sent.filter((v) => v.type === "websocket-message")).toEqual([]);
      expect(f.hub.attended("attempt")).toBe(false);
    } finally {
      f.hub.revoke("attempt");
    }
  },
);

test("Browser App WS: sends recheck authority, copy buffers, survive re-allow, and enforce isolation", async () => {
  const f = appSocketFx();
  let checks = 0,
    permit = true;
  const opened = f.open(async (send) => {
    checks++;
    await Bun.sleep(0);
    if (!permit) throw new Error("private revoked");
    send();
  });
  await Bun.sleep(0);
  while (!f.sent.some((v) => v.type === "websocket-open")) await Bun.sleep(1);
  const sid = f.ready();
  try {
    const sock = await opened;
    f.hub.allow("attempt", 1, "parent", "child", "original-actor");
    const buf = Buffer.from([0, 255, 2]);
    const send = sock.send(2, buf);
    buf.fill(9);
    await send;
    expect(f.sent.at(-1)).toMatchObject({
      type: "websocket-message",
      streamId: sid,
      messageType: 2,
      data: "AP8C",
    });
    permit = false;
    await expect(sock.send(1, Buffer.from("denied"))).rejects.toThrow();
    expect(checks).toBe(3);
    expect(f.sent.filter((v) => v.type === "websocket-message")).toHaveLength(1);
    expect(f.hub.attended("attempt")).toBe(false);
    expect(JSON.stringify(f.sent)).not.toContain("private");

    const hdr = { headers: { authorization: "Bearer isolated-app" } };
    for (const ch of ["source", "ide", "app-undeclared"]) {
      const n = f.sent.length;
      const p = f.hub.openBrowserAppSocket(
        "attempt",
        ch,
        R("http://browser.internal/", hdr),
        "/",
        f.identity,
        admit,
      );
      await expect(p).rejects.toThrow("declared App");
      expect(f.sent).toHaveLength(n);
    }

    const req = R(`https://kabiro.test/runtime/${AID}/app/hmr`, {
      headers: {
        authorization: "Bearer kabiro-private",
        cookie: "kabiro.session_token=kabiro-cookie; app_session=owned",
        "sec-websocket-protocol": "owned-hmr",
      },
    });
    f.hub.open(browserSock("app", { path: "/hmr", ...appRuntimeSocketContext(req, "/hmr") }));
    const fr = f.sent.findLast((v) => v.type === "websocket-open");
    expect(fr).not.toHaveProperty("appAuthorization");
    expect(fr?.headers).not.toHaveProperty("authorization");
    expect(JSON.stringify(fr)).not.toMatch(/kabiro-private|kabiro-cookie/);
  } finally {
    f.hub.revoke("attempt");
  }
});

test.each("frame queue backpressure dropped".split(" "))(
  "Browser App WS: bounds %s input",
  async (bound) => {
    const f = appSocketFx();
    const gate = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    let checks = 0;
    const opened = f.open(async (send) => {
      if (++checks > 1 && bound === "queue") {
        entered.resolve();
        await gate.promise;
      }
      send();
    });
    f.ready();
    try {
      const sock = await opened;
      if (bound === "backpressure") f.child.getBufferedAmount = () => (1 << 20) + 1;
      if (bound === "dropped") f.child.send = () => 0;
      const sending = sock.send(2, Buffer.alloc(bound === "frame" ? (64 << 10) + 1 : 0));
      void sending.catch(() => {});
      if (bound === "queue") {
        await entered.promise;
        const queued = Array.from({ length: 16 }, () => sock.send(1, Buffer.from("queued")));
        for (const p of queued) void p.catch(() => {});
        gate.resolve();
        expect(
          (await Promise.allSettled([sending, ...queued])).every((r) => r.status === "rejected"),
        ).toBe(true);
      } else await expect(sending).rejects.toThrow();
      expect(f.sent.filter((v) => v.type === "websocket-message")).toEqual([]);
      sock.close();
    } finally {
      gate.resolve();
      f.hub.revoke("attempt");
    }
  },
);

test.each("frame queue total invalid-type".split(" "))(
  "Browser App WS: bounds %s output",
  async (bound) => {
    const f = appSocketFx();
    const opened = f.open();
    const sid = f.ready();
    try {
      const sock = await opened;
      const count = bound === "queue" ? 17 : bound === "total" ? 257 : 1;
      const data = b64(
        Buffer.alloc(bound === "frame" ? (64 << 10) + 1 : bound === "total" ? 64 << 10 : 0),
      );
      const reader = sock.messages.getReader();
      for (let i = 0; i < count; i++) {
        f.msg(f.child, {
          type: "websocket-message",
          streamId: sid,
          messageType: bound === "invalid-type" ? 3 : 2,
          data,
        });
        if (bound === "total" && i < 256) await reader.read();
      }
      await expect(reader.read()).rejects.toThrow("output");
      expect(f.sent.at(-1)).toMatchObject({ type: "stream-close", streamId: sid });
      expect(f.hub.attended("attempt")).toBe(false);
    } finally {
      f.hub.revoke("attempt");
    }
  },
);

test("Browser App WS: separates bounded App Authorization and rejects invalid handshake headers", async () => {
  for (const auth of [
    "Bearer isolated-app",
    `Bearer ${"x".repeat((16 << 10) - 7)}`,
    `Basic ${"é".repeat(((16 << 10) - 6) / 2)}`,
  ]) {
    const f = appSocketFx();
    try {
      const opening = f.open(undefined, {
        authorization: auth,
        cookie: "app_session=owned",
        "x-app": "ordinary",
        "x-kabiro-parent-token": "parent-only",
        "proxy-authorization": "Bearer kabiro-only",
        "ate-target-actor": "foreign/actor",
      });
      f.ready();
      const sock = await opening;
      const fr = f.sent.find((v) => v.type === "websocket-open");
      expect(fr?.appAuthorization).toBe(auth);
      expect(fr?.headers).toEqual({ cookie: "app_session=owned", "x-app": "ordinary" });
      await sock.send(1, Buffer.from("owned"));
      expect(f.sent.at(-1)).not.toHaveProperty("appAuthorization");
      expect(JSON.stringify(f.sent)).not.toMatch(/parent-only|kabiro-only/);
      sock.close();
    } finally {
      f.hub.revoke("attempt");
    }
  }
  for (const headers of [
    { authorization: `Bearer ${"x".repeat(16 << 10)}` },
    { authorization: `Basic ${"é".repeat(8 << 10)}` },
    { authorization: "Bearer isolated-app\r\nX-Injected: owned" },
    { authorization: "Bearer isolated\tapp" },
    { "sec-websocket-protocol": "invalid protocol" },
  ]) {
    const f = appSocketFx();
    try {
      await expect(Promise.resolve().then(() => f.open(undefined, headers))).rejects.toThrow();
      expect(f.sent).toEqual([]);
    } finally {
      f.hub.revoke("attempt");
    }
  }
});

test("Browser App WS: real loopback WebSockets carry text/binary/empty frames over Child protocol", async () => {
  const hub = new RuntimeHub(async () => {});
  const actorUID = crypto.randomUUID();
  hub.allow("attempt", 1, "parent", "child", actorUID);
  const echoed: Array<string | Buffer> = [];
  const app = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req, srv) {
      expect(new URL(req.url).pathname).toBe("/hmr");
      expect(req.headers.get("cookie")).toBe("app_session=owned");
      expect(req.headers.get("authorization")).toBe("Bearer isolated-app");
      expect(req.headers.get("x-kabiro-token")).toBeNull();
      expect(req.headers.get("ate-target-actor")).toBeNull();
      return srv.upgrade(req, { headers: { "sec-websocket-protocol": "owned-hmr" } })
        ? undefined
        : new Response(null, { status: 400 });
    },
    websocket: {
      message(s, m) {
        echoed.push(m);
        s.send(m);
      },
    },
  });
  const connected = Promise.withResolvers<void>();
  const bridge = Bun.serve<RuntimeSocketData>({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req, srv) =>
      srv.upgrade(req, {
        data: { kind: "connector", role: "child", attemptID: "attempt", generation: 1 },
      })
        ? undefined
        : new Response(null, { status: 400 }),
    websocket: {
      open: (s) => hub.open(s),
      message(s, m) {
        hub.message(s, m);
        if (JSON.parse(String(m)).type === "hello") connected.resolve();
      },
      close: (s) => hub.close(s),
    },
  });
  const child = new WebSocket(`ws://127.0.0.1:${bridge.port}`);
  const apps = new Map<string, Bun.WebSocket>();
  const sendC = (v: unknown) => child.send(JSON.stringify(v));
  child.addEventListener("open", () =>
    sendC({
      type: "hello",
      role: "child",
      channels: [{ name: "app", kind: "app", target: `http://127.0.0.1:${app.port}` }],
    }),
  );
  child.addEventListener("message", (event) => {
    const fr = JSON.parse(String(event.data));
    if (fr.type === "websocket-open") {
      expect(fr.headers).not.toHaveProperty("authorization");
      const up = new LoopbackWS(`ws://127.0.0.1:${app.port}${fr.path}`, {
        protocols: [fr.protocol],
        headers: {
          ...fr.headers,
          ...(fr.appAuthorization ? { authorization: fr.appAuthorization } : {}),
        },
      });
      up.binaryType = "arraybuffer";
      apps.set(fr.streamId, up);
      up.addEventListener("open", () =>
        sendC({ type: "websocket-ready", streamId: fr.streamId, protocol: up.protocol }),
      );
      up.addEventListener("message", (e) =>
        sendC({
          type: "websocket-message",
          streamId: fr.streamId,
          messageType: typeof e.data === "string" ? 1 : 2,
          data: b64(Buffer.from(e.data)),
        }),
      );
    } else if (fr.type === "websocket-message") {
      const buf = Buffer.from(fr.data, "base64");
      apps.get(fr.streamId)?.send(fr.messageType === 1 ? buf.toString() : buf);
    } else if (fr.type === "stream-close") {
      apps.get(fr.streamId)?.close();
      apps.delete(fr.streamId);
    }
  });
  try {
    await connected.promise;
    const req = R("http://browser.internal/hmr", {
      headers: {
        authorization: "Bearer isolated-app",
        cookie: "app_session=owned",
        "sec-websocket-protocol": "owned-hmr",
        "x-kabiro-token": "no",
        "ate-target-actor": "foreign/actor",
      },
    });
    const sock = await hub.openBrowserAppSocket(
      "attempt",
      "app",
      req,
      "/hmr",
      { actorUID, generation: 1, target: `http://127.0.0.1:${app.port}` },
      admit,
    );
    expect(sock.protocol).toBe("owned-hmr");
    const reader = sock.messages.getReader();
    for (const [mt, data] of [
      [1, Buffer.from("hmr")],
      [2, Buffer.from([0, 255, 3])],
      [1, Buffer.alloc(0)],
    ] as const) {
      await sock.send(mt, data);
      const res = await reader.read();
      expect(res.value?.messageType).toBe(mt);
      expect(Buffer.from(res.value?.data ?? [])).toEqual(data);
    }
    expect(echoed).toHaveLength(3);
    hub.stop("attempt");
    await expect(reader.read()).rejects.toThrow("authority ended");
    await expect(sock.send(1, Buffer.from("late"))).rejects.toThrow();
    expect(echoed).toHaveLength(3);
  } finally {
    hub.revoke("attempt");
    child.close();
    for (const s of apps.values()) s.close();
    await bridge.stop(true);
    await app.stop(true);
  }
});

test.each([
  ["source", "http://source.internal", "read", 60_000],
  ["agent", "http://source.internal", "info", 60_000],
] as const)("Connector: first-response budget for %s %s %s is %dms", (ch, origin, op, ms) =>
  withHub({ p: true, c: true }, async (f) => {
    f.helloP(true);
    const timer = spyOn(globalThis, "setTimeout");
    try {
      const res = f.req(
        ch,
        `/v1/workspaces/${AID}/${op}`,
        R(origin, { method: "POST", body: "{}" }),
      );
      await Bun.sleep(0);
      const role = ch === "source" ? "parent" : "child";
      const deadline = timer.mock.calls.at(-1)?.[1];
      f.replyHTTP(role === "parent" ? f.parent : f.child, f.lastId(role), 200);
      expect(await (await res).text()).toBe("");
      expect(deadline).toBe(ms);
    } finally {
      timer.mockRestore();
    }
  }),
);

test.each([true, false])(
  "Connector: failed Parent preserves only advertised Source HTTP (adv=%s)",
  (adv) =>
    withHub({ p: true }, async (f) => {
      f.helloP(adv);
      f.status(f.parent, "failed", "original bootstrap failed");
      expect(f.hub.ready("attempt")).toBe(false);
      expect(f.hub.sourceConnected("attempt")).toBe(adv);
      for (const a of ["workspace-git", "browser-open", "skills-install"])
        await expect(f.pOp(a, a)).rejects.toThrow("terminal state");
      if (adv) {
        const read = f.req("source", "/v1/workspaces/owned/read");
        f.replyHTTP(f.parent, f.lastId("parent"), 200);
        expect((await read).status).toBe(200);
      } else {
        expect((await f.req("source", "/v1/workspaces/owned/read")).status).toBe(503);
      }
      f.status(f.parent, "stopped");
      expect(f.hub.sourceConnected("attempt")).toBe(false);
      expect((await f.req("source", "/v1/workspaces/owned/read")).status).toBe(503);
    }),
);

test("Connector: Parent failure fences delayed op, Source HTTP strips creds, reconnect rebinds epoch", async () => {
  await withHub({ p: true }, async (f) => {
    const gate = Promise.withResolvers<void>();
    const op = f.pOp("delayed-git", "workspace-git", {}, async (send) => {
      await gate.promise;
      send();
    });
    f.status(f.parent, "failed", "original failure");
    gate.resolve();
    await expect(op).rejects.toThrow("terminal state");
    expect(f.sent.parent).toHaveLength(0);
  });

  await withHub({ p: true, c: true }, async (f) => {
    expect(f.hub.sourceConnected("attempt")).toBe(false);
    expect((await f.req("source", "/")).status).toBe(503);
    f.helloP(true, { sourceEpoch: 2 });
    expect(f.hub.sourceConnected("attempt")).toBe(true);
    expect(f.hub.sourceEpoch("attempt")).toBe(2);
    const req = R("http://source/", {
      method: "POST",
      headers: {
        authorization: "Bearer browser-secret",
        cookie: "session=private",
        "X-Kabiro-Writer-Epoch": "1",
        "X-Kabiro-Source-Epoch": "999",
      },
      body: '{"path":"private.txt"}',
    });
    const p1 = f.req("source", "/v1/workspaces/workspace/read", req);
    await Bun.sleep(0);
    const fr = f.sent.parent.find((v) => v.type === "http-request");
    expect(fr?.headers).toEqual({});
    expect(Buffer.from(String(fr?.["data"]), "base64").toString()).toBe('{"path":"private.txt"}');
    f.msg(f.child, { type: "http-response", streamId: fr?.streamId, status: 201 });
    f.msg(f.parent, { type: "http-response", streamId: fr?.streamId, status: 200 });
    const res = await p1;
    expect(res.status).toBe(200);
    await res.body?.cancel();
    expect(f.sent.parent.filter((v) => v.type === "stream-close").map((v) => v.streamId)).toEqual([
      fr?.streamId,
    ]);
    f.status(f.parent, "failed");
    expect(f.hub.sourceConnected("attempt")).toBe(true);
    expect(f.hub.ready("attempt")).toBe(false);

    const sent2: Frame[] = [];
    const second = connSock("parent", "attempt", sent2);
    f.hub.close(f.parent);
    f.hub.open(second);
    expect(f.hub.sourceConnected("attempt")).toBe(false);
    f.helloP(true, {}, f.parent);
    expect(f.hub.sourceConnected("attempt")).toBe(false);
    f.helloP(true, { sourceEpoch: 5 }, second);
    expect(f.hub.sourceConnected("attempt")).toBe(true);
    expect(f.hub.sourceEpoch("attempt")).toBe(5);
    const p2 = f.req("source", "/v1/workspaces/workspace/events");
    await Bun.sleep(0);
    const fr2 = sent2.find((v) => v.type === "http-request");
    f.msg(f.parent, { type: "http-response", streamId: fr2?.streamId, status: 201 });
    f.msg(second, { type: "http-response", streamId: fr2?.streamId, status: 200 });
    expect((await p2).status).toBe(200);
    f.helloP(false, {}, second);
    expect(f.hub.sourceConnected("attempt")).toBe(false);
    expect(f.hub.sourceEpoch("attempt")).toBeUndefined();
    f.helloP(true, { sourceEpoch: 0 }, second);
    expect(f.hub.sourceEpoch("attempt")).toBeUndefined();
  });
});

test.each(["parent", "child"] as const)(
  "Connector: %s disconnect isolates its own ops and HTTP",
  (closed) =>
    withHub({ p: true, c: true }, async (f) => {
      f.helloP(true);
      f.helloC();
      const settle = <T>(p: Promise<T>) =>
        p.then(
          () => "completed",
          (e: Error) => e.message,
        );
      const ops = {
        parent: settle(f.pOp("git", "workspace-git")),
        child: settle(f.cOp("child-work", "process-start")),
      };
      const reqs = {
        parent: settle(f.req("source", "/v1/workspaces/workspace/read")),
        child: settle(f.req("app", "/")),
      };
      const live = closed === "parent" ? "child" : "parent";
      f.hub.close(closed === "parent" ? f.parent : f.child);
      expect(f.hub.ready("attempt")).toBe(false);
      const sock = live === "parent" ? f.parent : f.child;
      const opFr = f.sent[live].find((v) => v.type === "operation-request");
      f.replyOp(sock, opFr?.operationId, opFr?.action);
      f.replyHTTP(sock, f.lastId(live), 200);
      expect(await ops[closed]).toBe("Runtime channel disconnected");
      expect(await reqs[closed]).toBe("Runtime channel disconnected");
      expect(await ops[live]).toBe("completed");
      expect(await reqs[live]).toBe("completed");
    }),
);

test("Connector: backpressure RPCs, child commands, op errors/dedupe, and authorize revocation", async () => {
  await withHub({ p: true, c: true }, async (f) => {
    f.parent.send = () => -1;
    f.child.send = () => -1;
    const cr = f.cReq("queued-chunk", "file-upload-chunk", { data: "large chunk" });
    queueMicrotask(() =>
      f.replyOp(f.child, "queued-chunk", "file-upload-chunk", { data: "accepted queued bytes" }),
    );
    expect(await cr).toBe("accepted queued bytes");
    const po = f.pOp("queued-parent", "git-prepare-commit");
    queueMicrotask(() =>
      f.replyOp(f.parent, "queued-parent", "git-prepare-commit", {
        data: "accepted queued parent",
      }),
    );
    expect((await po).data).toBe("accepted queued parent");
  });

  await withHub({ p: true, c: true }, async (f) => {
    f.helloC([
      { name: "app", kind: "app" },
      { name: "app-worker", kind: "app" },
      { name: "ide", kind: "ide" },
    ]);
    expect(f.hub.hasAppChannel("attempt", "app-worker")).toBe(true);
    expect(f.hub.hasAppChannel("attempt", "ide")).toBe(false);
    const readOp = f.cReq("command-read-1", "command-read", { data: '{"id":"command-1"}' });
    expect(f.sent.child.at(-1)).toMatchObject({ action: "command-read" });
    f.replyOp(f.child, "command-read-1", "command-read", { data: '{"state":"running"}' });
    expect(await readOp).toBe('{"state":"running"}');
    const n = f.sent.child.length;
    const deny = f.cReq("command-start-1", "command-start", {}, async () => {
      throw new Error("Workspace access removed");
    });
    await expect(deny).rejects.toThrow("Workspace access removed");
    expect(f.sent.child).toHaveLength(n);

    const first = f.cOp("op-1", "process-restart", { process: "app-worker" });
    await expect(f.cOp("op-1", "process-restart", { process: "app-worker" })).rejects.toThrow(
      "already pending",
    );
    f.replyOp(f.child, "op-1");
    await expect(first).resolves.toBeUndefined();
  });

  for (const fail of ["throw", "refuse"] as const) {
    await withHub({ c: true }, async (f) => {
      f.child.send = () => {
        if (fail === "throw") throw new Error("socket closed during send");
        return 0;
      };
      const err = fail === "throw" ? "socket closed during send" : "could not be sent";
      await expect(f.cOp(fail, "process-start")).rejects.toThrow(err);
    });
    await Promise.resolve();
  }

  const hub = new RuntimeHub(async () => {});
  const hash = (v: string) => `hash:${v}`;
  hub.allow("attempt", 1, hash("parent-token"), hash("child-token"));
  const hdrs = {
    authorization: "Bearer parent-token",
    "x-kabiro-connector-role": "parent",
    "x-kabiro-runtime-attempt": "attempt",
    "x-kabiro-runtime-generation": "1",
  };
  const auth = () =>
    hub.authorize(R("http://kabiro/internal/runtime-connect", { headers: hdrs }), hash);
  expect(auth()).not.toBeNull();
  expect(hub.stop("attempt")).toBe(false);
  expect(auth()).toBeNull();
});

test("Connector: readiness, recovery, superseding, terminal status, setup ownership, appRunning", async () => {
  for (const last of ["parent", "child"] as const) {
    await withHub({}, (f) => {
      const first = last === "parent" ? "child" : "parent";
      f.hub.open(first === "parent" ? f.parent : f.child);
      f.hello(first);
      expect(f.phases).toEqual([]);
      f.hub.open(last === "parent" ? f.parent : f.child);
      f.hello(last);
      expect(f.phases).toEqual(["ready"]);
    });
  }

  await withHub({ p: true, c: true }, (f) => {
    const appRuns: string[] = [];
    f.hub.onAppRunning((id, app) => appRuns.push(`${id}:${app}`));
    expect(f.hub.connected("attempt")).toBe(true);
    f.helloP();
    for (const s of ["running", "running", "stopped", "running"]) f.proc(f.child, "app", s);
    expect(appRuns).toEqual(["attempt:app", "attempt:app"]);
    f.out(f.child, "app", "Waiting for HTTP readiness\n");
    expect(f.hub.processes("attempt")).toEqual([
      { name: "app", state: "running", output: "Waiting for HTTP readiness\n" },
    ]);
    expect(f.phases).toEqual([]);
    expect(f.hub.ready("attempt")).toBe(false);
    f.helloC();
    expect(f.phases).toEqual(["ready"]);
    expect(f.hub.ready("attempt")).toBe(true);
    f.hub.close(f.child);
    expect(f.hub.ready("attempt")).toBe(false);
    f.hub.open(f.child);
    f.helloP();
    expect(f.phases.at(-1)).toBe("reconnecting");
    expect(f.hub.ready("attempt")).toBe(false);
    f.helloC();
    expect(f.phases.at(-1)).toBe("ready");
    f.status(f.child, "failed", "App startup failed");
    expect(f.hub.ready("attempt")).toBe(false);
    f.hub.revoke("attempt");
    expect(f.hub.processes("attempt")).toEqual([]);
  });

  await withHub({ p: true, c: true }, (f) => {
    f.status(f.parent, "stopped");
    f.hub.close(f.parent);
    expect(f.phases).toEqual(["stopped"]);
    f.hub.close(f.child);
    f.hub.open(connSock("child"));
    const before = [...f.phases];
    f.helloC([], {}, f.child);
    f.status(f.child, "failed", "old socket");
    expect(f.phases).toEqual(before);
  });

  for (const lost of ["parent", "child", "both"] as const) {
    await withHub({ p: true, c: true }, (f) => {
      f.helloP();
      f.helloC();
      if (lost !== "child") f.hub.close(f.parent);
      if (lost !== "parent") f.hub.close(f.child);
      expect(f.phases).not.toContain("disconnected");
      expect(f.phases).toContain("reconnecting");
      if (lost !== "child") {
        f.hub.open(f.parent);
        f.helloP();
      }
      if (lost !== "parent") {
        f.hub.open(f.child);
        f.helloC();
      }
      expect(f.hub.connected("attempt")).toBe(true);
      expect(f.phases.at(-1)).toBe("ready");
    });
  }

  await withHub({ p: true }, async (f) => {
    const closed: Array<{ socket: string; code: number }> = [];
    const stale = connSock("child", "attempt", undefined, (code = 1000) => {
      closed.push({ socket: "stale", code });
      f.hub.close(stale);
    });
    const fresh = connSock("child", "attempt", undefined, (code = 1000) =>
      closed.push({ socket: "fresh", code }),
    );
    f.hub.open(stale);
    f.helloP();
    f.helloC([], {}, stale);
    const pending = f.cOp("stale-op", "process-start");
    f.hub.open(fresh);
    await expect(pending).rejects.toThrow("Runtime channel superseded");
    expect(closed).toEqual([{ socket: "stale", code: 1000 }]);
    expect(f.phases).not.toContain("reconnecting");
    expect(f.hub.connected("attempt")).toBe(true);
    expect(f.hub.ready("attempt")).toBe(false);
    f.helloC([], {}, fresh);
    expect(f.hub.ready("attempt")).toBe(true);
    expect(f.phases.at(-1)).toBe("ready");
  });

  for (const st of ["running", "stopped", "failed"] as const) {
    await withHub({ p: true, c: true }, (f) => {
      const apps: string[] = [];
      f.hub.onAppRunning((_a, app) => apps.push(app));
      const exitCode = st === "running" ? undefined : st === "failed" ? 7 : 0;
      const meta = {
        processLabel: "Project setup",
        startedAt: "2026-11-23T12:00:00Z",
        ...(exitCode === undefined ? {} : { exitCode }),
      };
      f.proc(f.parent, "setup", st, meta);
      f.out(f.parent, "setup", "Optional setup output [REDACTED]\n");
      const exp = {
        name: "setup",
        label: "Project setup",
        state: st,
        startedAt: meta.startedAt,
        ...(exitCode === undefined ? {} : { exitCode }),
        output: "Optional setup output [REDACTED]\n",
      };
      expect(f.hub.processes("attempt")).toEqual([exp]);
      expect(f.hub.ready("attempt")).toBe(false);
      f.helloP();
      f.helloC([{ name: "app", kind: "app" }]);
      expect(f.hub.processes("attempt")).toEqual([exp]);
      expect(f.hub.ready("attempt")).toBe(true);
      expect(f.phases).toEqual(["ready"]);
      expect(apps).toEqual([]);
      expect(f.hub.hasAppChannel("attempt", "setup")).toBe(false);
      f.proc(f.child, "app", "running");
      expect(apps).toEqual(["app"]);
    });
  }

  await withHub({ p: true, c: true }, (f) => {
    f.proc(f.parent, "setup", "running");
    f.out(f.parent, "setup", "owned setup\n");
    for (const [prod, p] of [
      [f.child, "setup"],
      [f.parent, "app"],
      [f.parent, "setup-extra"],
    ] as const) {
      f.proc(prod, p, "failed");
      f.out(prod, p, "owned setup\n");
    }
    expect(f.hub.processes("attempt")).toMatchObject([
      { name: "setup", state: "running", output: "owned setup\n" },
    ]);
    f.hub.close(f.child);
    const rChild = connSock("child");
    f.hub.open(rChild);
    f.helloC([], {}, rChild);
    expect(f.hub.processes("attempt")).toHaveLength(1);
    f.hub.close(f.parent);
    expect(f.hub.processes("attempt")).toEqual([]);
    const rParent = connSock("parent");
    f.hub.open(rParent);
    f.proc(f.parent, "setup", "running");
    f.out(f.parent, "setup", "owned setup\n");
    expect(f.hub.processes("attempt")).toEqual([]);
    for (let i = 0; i < 64; i++) f.proc(rChild, `app-worker-${i}`, "running");
    f.proc(rParent, "setup", "running");
    const chunk = "setup output [REDACTED]\n".repeat(1_500);
    for (let i = 0; i < 3; i++) f.out(rParent, "setup", chunk);
    const procs = f.hub.processes("attempt");
    const setup = procs.find((p) => p.name === "setup");
    expect(procs.length).toBeLessThanOrEqual(16);
    expect(setup?.output.length).toBeGreaterThan(0);
    expect(setup?.output.length).toBeLessThanOrEqual(32 << 10);
    expect(setup?.output).toMatch(/^(setup output \[REDACTED\]\n)+$/);
    f.hub.revoke("attempt");
    f.out(rParent, "setup", "late\n");
    expect(f.hub.processes("attempt")).toEqual([]);
  });
});

test.each(["throw", "reject"])(
  "Hub status observer: %s cannot crash process or leak payload",
  async (fail) => {
    const ch = Bun.spawn(
      [
        process.execPath,
        "-e",
        `const { RuntimeHub } = await import(${JSON.stringify(new URL("./hub.ts", import.meta.url).href)});
let closed = 0;
const hub = new RuntimeHub(${fail === "throw" ? "" : "async "}() => { throw new Error("private-driver-payload"); });
const s = role => ({ data: {kind: "connector", role, attemptID: "a", generation: 1}, send: () => 1, close: () => { closed++; } });
hub.allow("a", 1, "p", "c");
const p = s("parent"), c = s("child"); hub.open(p); hub.open(c); hub.message(c, JSON.stringify({type: "hello", role: "child"}));
await Bun.sleep(30); console.log(JSON.stringify({alive: true, closed})); hub.revoke("a");`,
      ],
      { env: process.env, stdout: "pipe", stderr: "pipe", stdin: "ignore" },
    );
    const [stdout, stderr, code] = await Promise.all([
      new Response(ch.stdout).text(),
      new Response(ch.stderr).text(),
      ch.exited,
    ]);
    expect(code).toBe(0);
    expect(JSON.parse(stdout.trim())).toEqual({ alive: true, closed: 0 });
    expect(stderr).not.toContain("private-driver-payload");
  },
);

test("Hub status observer: retries terminal/readiness safely, cancels on revoke, isolates old failures", async () => {
  const t1 = (async () => {
    const phases: string[] = [];
    const done = Promise.withResolvers<void>();
    await withHub(
      {
        p: true,
        actor: "",
        onStatus: async (_id, phase) => {
          phases.push(phase);
          if (phases.length === 1) throw new Error("unavailable");
          done.resolve();
        },
      },
      async (f) => {
        f.status(f.parent, "stopped");
        f.hub.close(f.parent);
        await done.promise;
        expect(phases).toEqual(["stopped", "stopped"]);
      },
    );
  })();
  const t2 = (async () => {
    let calls = 0,
      closes = 0;
    const done = Promise.withResolvers<void>();
    await withHub(
      {
        actor: "",
        onStatus: async (_id, phase) => {
          expect(phase).toBe("ready");
          if (++calls === 1) throw new Error("unavailable");
          done.resolve();
        },
      },
      async (f) => {
        const p = connSock("parent", "attempt", undefined, () => closes++);
        const c = connSock("child", "attempt", undefined, () => closes++);
        f.hub.open(p);
        f.hub.open(c);
        f.helloP(false, {}, p);
        f.helloC([], {}, c);
        await done.promise;
        expect(calls).toBe(2);
        expect(f.hub.connected("attempt")).toBe(true);
        expect(closes).toBe(0);
      },
    );
  })();
  const t3 = (async () => {
    let revokedCalls = 0,
      ready4 = 0,
      repCloses = 0;
    const orig = Promise.withResolvers<void>();
    const f3 = createHub({
      p: true,
      actor: "",
      onStatus: async () => {
        revokedCalls++;
        throw new Error("unavailable");
      },
    });
    f3.status(f3.parent, "stopped");
    await Bun.sleep(0);
    f3.hub.revoke("attempt");
    await withHub(
      {
        p: true,
        c: true,
        actor: "",
        onStatus: async (_id, phase) => {
          if (phase === "ready" && ready4++ === 0) await orig.promise;
        },
      },
      async (f4) => {
        const r4 = connSock("child", "attempt", undefined, () => repCloses++);
        try {
          f4.helloP();
          f4.helloC();
          f4.hub.close(f4.child);
          f4.hub.open(r4);
          f4.helloC([], {}, r4);
          orig.reject(new Error("Old observation failed"));
          await Bun.sleep(1_100);
          expect(revokedCalls).toBe(1);
          expect(ready4).toBe(2);
          expect(repCloses).toBe(0);
          expect(f4.hub.connected("attempt")).toBe(true);
        } finally {
          orig.resolve();
        }
      },
    );
  })();
  await Promise.all([t1, t2, t3]);
});

test("Hub status observer: bounds retries with exponential backoff and disposeAttempt wakes waiters", async () => {
  const scheduledDelays: number[] = [];
  const callbacks: Array<() => void> = [];
  let calls = 0;
  const timerSpy = spyOn(globalThis, "setTimeout").mockImplementation(((
    fn: () => void,
    ms?: number,
  ) => {
    scheduledDelays.push(ms ?? 0);
    callbacks.push(fn);
    return { unref() {} } as unknown as Timer;
  }) as unknown as typeof setTimeout);
  const errorSpy = spyOn(console, "error").mockImplementation(() => {});
  try {
    await withHub(
      {
        p: true,
        actor: "",
        onStatus: async () => {
          calls++;
          throw new Error("db down");
        },
      },
      async (f) => {
        f.status(f.parent, "stopped");
        // Drain up to 15 iterations to ensure retries terminate after 10 retries.
        for (let i = 0; i < 15; i++) {
          await Promise.resolve();
          await Promise.resolve();
          const next = callbacks.shift();
          if (!next) break;
          next();
        }
        expect(calls).toBe(11);
        expect(scheduledDelays).toEqual([
          1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000, 30_000, 30_000, 30_000,
        ]);
      },
    );
  } finally {
    timerSpy.mockRestore();
    errorSpy.mockRestore();
  }

  await withHub({ p: true, c: true }, async (f) => {
    let woken = false;
    const waiter = f.hub.waitForUpdate("attempt", 60_000).then(() => {
      woken = true;
    });
    f.hub.revoke("attempt");
    await waiter;
    expect(woken).toBe(true);
    expect(f.hub.connected("attempt")).toBe(false);
    expect(f.hub.processes("attempt")).toEqual([]);
  });
});

test("Idle admission: commands, terminals, freshness, quiet/IDE grace, and HTTP read vs write", async () => {
  await withHub({ p: true, c: true }, (f) => {
    f.helloC([], { terminalCount: 0, terminalBusy: 0, terminalRevision: 1, commandCount: 1 });
    const seen: string[] = [];
    const unsub = f.hub.onCommandState((id, data) => seen.push(`${id}:${data}`));
    try {
      f.setNow(10_000);
      expect(f.hub.attended("attempt")).toBe(false);
      expect(f.hub.claimIdle("attempt", 100)).toBe(false);
      f.msg(f.child, { type: "command-state", commandCount: -1, data: "{}" });
      expect(f.hub.claimIdle("attempt", 100)).toBe(false);
      f.msg(f.child, { type: "command-state", commandCount: 0, data: '{"state":"exited"}' });
      expect(seen.at(-1)).toBe('attempt:{"state":"exited"}');
      expect(f.hub.claimIdle("attempt", 100)).toBe(true);
    } finally {
      unsub();
    }
  });

  await withHub({ p: true, c: true }, async (f) => {
    const idle = (a = 100) => f.hub.claimIdle("attempt", a);
    f.setNow(1000);
    expect(idle()).toBe(false);
    f.term(1, 1);
    f.setNow(2000);
    expect(idle()).toBe(false);
    f.term(0, 0);
    expect(idle()).toBe(false);
    f.term(1, 2, 0);
    f.setNow(20_000);
    expect(idle()).toBe(false);
    f.term(1, 2, 0);
    expect(idle()).toBe(false);
    f.setNow(21_000);
    f.term(1, 2, 1);
    expect(idle()).toBe(false);
    f.term(0, 3, 0);
    f.setNow(41_000);
    expect(idle()).toBe(false);
    f.term(0, 3, 0);
    const view = f.hub.processEvents.subscribe("attempt", "viewer", new AbortController().signal);
    expect(idle()).toBe(true);
    expect(f.hub.use("attempt")).toBe(false);
    await view.body?.cancel();
    expect((await f.req("app", "/")).status).toBe(503);
    await expect(f.cOp("late", "process-start")).rejects.toThrow("stopping");
    f.hub.releaseIdle("attempt");
    expect(idle()).toBe(false);
    f.setNow(42_000);
    expect(f.hub.use("attempt")).toBe(true);
    expect(idle()).toBe(false);
    f.setNow(42_200);
    expect(idle()).toBe(true);
    f.hub.releaseIdle("attempt");
    f.term(1, 3, 0);
    expect(idle()).toBe(false);
  });

  await withHub({ p: true, c: true }, async (f) => {
    f.term(0, 1);
    const ide = browserSock("ide");
    let read: Promise<Response> | undefined;
    let write: Promise<Response> | undefined;
    try {
      f.setNow(2_000);
      f.term(0, 1);
      expect(f.hub.claimIdle("attempt", 10_000, 3_000)).toBe(false);
      f.hub.open(ide);
      expect(f.hub.attended("attempt")).toBe(true);
      f.setNow(5_000);
      f.term(0, 1);
      expect(f.hub.claimIdle("attempt", 10_000, 3_000)).toBe(false);
      f.hub.close(ide);
      expect(f.hub.attended("attempt")).toBe(false);
      expect(f.hub.claimIdle("attempt", 10_000, 3_000)).toBe(true);
      f.hub.releaseIdle("attempt");
      read = f.req("app", "/events");
      void read.catch(() => {});
      f.setNow(16_000);
      f.term(0, 1);
      expect(f.hub.claimIdle("attempt", 100)).toBe(true);
      f.hub.releaseIdle("attempt");
      write = f.req("app", "/save", R("http://app/save", { method: "POST", body: "work" }));
      void write.catch(() => {});
      await Bun.sleep(0);
      f.setNow(20_000);
      f.term(0, 1);
      expect(f.hub.claimIdle("attempt", 100)).toBe(false);
    } finally {
      f.hub.revoke("attempt");
      await Promise.allSettled([...(read ? [read] : []), ...(write ? [write] : [])]);
    }
  });
});

test.each([true, false])(
  "Idle admission: rejects operations and HTTP during idle claim (Source=%s)",
  (source) =>
    withHub({ p: true, c: true }, async (f) => {
      if (source) f.helloP(true);
      f.term(0, 1);
      f.helloC([], { commandCount: 0, terminalCount: 0, terminalBusy: 0, terminalRevision: 1 });
      f.setNow(1000);
      expect(f.hub.claimIdle("attempt", 100)).toBe(true);
      for (const a of ["process-start", "command-start"])
        await expect(f.cOp(a, a)).rejects.toThrow("stopping");
      await expect(f.pOp("git", "workspace-git")).rejects.toThrow("Runtime is stopping");
      const prefix = `/v1/workspaces/${AID}`;
      for (const [ch, origin, method, path] of [
        ["app", "http://source.internal", "POST", `${prefix}/read`],
        ["source", "http://source.internal", "POST", `${prefix}/write`],
        ["source", "http://source.internal", "POST", `${prefix}/read`],
        ["source", "http://source.internal", "POST", `${prefix}/fence`],
      ] as const)
        expect((await f.req(ch, path, R(origin, { method }))).status).toBe(503);
      expect(f.sent.parent).toHaveLength(0);
      expect(f.hub.use("attempt")).toBe(false);
      // Fresh connector reattach clears idleClaimed so transient drops never wedge the attempt.
      f.hub.open(f.parent);
      expect(f.hub.use("attempt")).toBe(true);
    }),
);

test("Revocation blocks streaming request, closes only revoked sockets and live HTTP responses", () =>
  withHub({ p: true, c: true }, async (f) => {
    let bc!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({
      start: (c) => {
        bc = c;
      },
    });
    let permitted = true;
    const closed: string[] = [];
    const blocked = f.req(
      "app",
      "/action",
      R("http://kabiro/action", { method: "POST", body }),
      async (send) => {
        if (!permitted) throw new Error("Runtime access revoked");
        send();
      },
      "revoked",
    );
    for (const ch of ["ide", "terminal", "app"])
      for (const tok of ["revoked", "retained"]) {
        const s = browserSock(ch, { accessToken: tok });
        s.close = () => closed.push(`${tok}:${ch}`);
        f.hub.open(s);
      }
    const revHTTP = f.req("app", "/events", R("http://kabiro/events"), undefined, "revoked");
    const retHTTP = f.req("app", "/events", R("http://kabiro/events"), undefined, "retained");
    const [revId, retId] = f.sent.child
      .filter((v) => v.type === "http-request")
      .map((v) => v.streamId);
    f.replyHTTP(f.child, revId, 200, {}, false);
    f.replyHTTP(f.child, retId, 200, {}, false);
    const revRead = (await revHTTP).text().then(
      () => undefined,
      (e: unknown) => e,
    );
    const retRead = (await retHTTP).text();
    permitted = false;
    f.hub.revokeAccess("revoked");
    bc.close();
    await expect(blocked).rejects.toThrow("Runtime access revoked");
    expect(closed.sort()).toEqual(["revoked:app", "revoked:ide", "revoked:terminal"]);
    expect(f.sent.child.some((v) => v.type === "stop")).toBe(false);
    expect(await revRead).toMatchObject({ message: "Runtime access revoked" });
    f.msg(f.child, { type: "stream-data", streamId: retId, data: b64("still connected") });
    f.msg(f.child, { type: "stream-end", streamId: retId });
    expect(await retRead).toBe("still connected");
    expect(f.hub.connected("attempt")).toBe(true);
  }));

test.each(["terminal", "language", "ssh"])(
  "Writer boundary: %s rechecks authority in order",
  async (ch) => {
    const hub = new RuntimeHub(async () => {});
    const sent: string[] = [];
    hub.open = () => sent.push("open");
    hub.message = (_s, raw) => sent.push(String(raw));
    hub.close = () => {};
    const first = Promise.withResolvers<void>();
    let allowed = true,
      calls = 0;
    const closed: number[] = [];
    const sock = browserSock(
      ch,
      { attemptID: crypto.randomUUID(), path: "/owned" },
      undefined,
      closed,
    );
    const boundary = createRuntimeWriterBoundary(hub, async (_d, send) => {
      if (++calls === 1) await first.promise;
      if (!allowed) throw new Error("Revoked writer");
      send();
    });
    boundary.open(sock);
    boundary.message(sock, "one");
    boundary.message(sock, "two");
    expect(sent).toEqual([]);
    first.resolve();
    await Bun.sleep(5);
    expect(sent).toEqual(["open", "one", "two"]);
    allowed = false;
    boundary.message(sock, "must not send");
    await Bun.sleep(5);
    expect(sent).toEqual(["open", "one", "two"]);
    expect(closed).toEqual([1008]);
    boundary.close(sock);
    boundary.message(sock, "closed input");
    expect(calls).toBe(4);
  },
);

test("RuntimeProcessEvents coalesces, reconciles slow readers, and bounds subscriptions", async () => {
  let reads = 0,
    output = "first";
  const events = new RuntimeProcessEvents(() => {
    reads++;
    return [{ name: "app", state: "running", output }];
  });
  const cancel = new AbortController();
  const reader = events.subscribe("attempt-a", "viewer-a", cancel.signal).body?.getReader();
  if (!reader) throw new Error("Missing stream body");
  const dec = (v: Uint8Array | undefined) => new TextDecoder().decode(v);
  expect(dec((await reader.read()).value)).toContain('"output":"first"');
  await Bun.sleep(65);
  expect(reads).toBe(1);
  for (let i = 0; i < 100; i++) {
    output = String(i);
    events.changed("attempt-a");
  }
  expect(dec((await reader.read()).value)).toContain('"output":"99"');
  expect(reads).toBe(2);
  events.changed("attempt-b");
  await Bun.sleep(65);
  expect(reads).toBe(2);
  output = "queued";
  events.changed("attempt-a");
  await Bun.sleep(65);
  for (let i = 0; i < 100; i++) {
    output = `slow-${i}`;
    events.changed("attempt-a");
  }
  await Bun.sleep(65);
  expect(reads).toBe(3);
  expect(dec((await reader.read()).value)).toContain('"output":"queued"');
  expect(dec((await reader.read()).value)).toContain('"output":"slow-99"');
  expect(reads).toBe(4);
  cancel.abort();
  expect((await reader.read()).done).toBe(true);

  const bounded = new RuntimeProcessEvents((): RuntimeProcessSnapshot[] => [
    { name: "app", state: "running", output: "bounded" },
  ]);
  const streams = Array.from({ length: 8 }, (_, i) =>
    bounded.subscribe("attempt-a", `viewer-${i}`, new AbortController().signal),
  );
  expect(() => bounded.subscribe("attempt-a", "overflow", new AbortController().signal)).toThrow(
    "limit reached",
  );
  await streams[0]?.body?.cancel();
  const rep = bounded
    .subscribe("attempt-a", "replacement", new AbortController().signal)
    .body?.getReader();
  const other = bounded
    .subscribe("attempt-b", "other", new AbortController().signal)
    .body?.getReader();
  if (!rep || !other) throw new Error("Missing readers");
  await rep.read();
  await other.read();
  bounded.revokeAccess("replacement");
  expect((await rep.read()).done).toBe(true);
  bounded.closeAttempt("attempt-a");
  bounded.changed("attempt-b");
  expect(dec((await other.read()).value)).toContain("bounded");
  bounded.closeAttempt("attempt-b");
  expect((await other.read()).done).toBe(true);
});

const parentOp = {
  operationId: "owned-commit",
  action: "git-prepare-commit",
  expectedSha: "a".repeat(40),
};
const replyParentOp = (f: ReturnType<typeof createHub>, action = parentOp.action, s = f.parent) =>
  f.replyOp(s, parentOp.operationId, action, { commitSha: "b".repeat(40) });

test("Parent ops: coalesces reordered fields, rejects conflicts, ignores wrong action/parent", async () => {
  await withHub({ p: true }, async (f) => {
    let guards = 0;
    const first = f.hub.parentOperation("attempt", parentOp);
    const reordered = {
      expectedSha: parentOp.expectedSha,
      action: parentOp.action,
      operationId: parentOp.operationId,
    };
    const second = f.hub.parentOperation("attempt", reordered, async (send) => {
      guards++;
      send();
    });
    expect(f.sent.parent).toHaveLength(1);
    let settled = false;
    void first.then(() => {
      settled = true;
    });
    replyParentOp(f, "git-push");
    replyParentOp(f, parentOp.action, connSock("parent"));
    await Bun.sleep(0);
    expect(settled).toBe(false);
    replyParentOp(f);
    expect(await first).toEqual({ commitSHA: "b".repeat(40) });
    expect(await second).toEqual({ commitSHA: "b".repeat(40) });
    expect(guards).toBe(0);
  });

  for (const conflict of ["action", "payload", "attempt"] as const) {
    await withHub({ p: true }, async (f) => {
      try {
        const first = f.hub.parentOperation("attempt", parentOp);
        if (conflict === "attempt") f.hub.open(connSock("parent", "other"));
        const changed = {
          ...parentOp,
          ...(conflict === "action"
            ? { action: "git-push" }
            : conflict === "payload"
              ? { expectedSha: "c".repeat(40) }
              : {}),
        };
        const p = f.hub.parentOperation(conflict === "attempt" ? "other" : "attempt", changed);
        await expect(p).rejects.toThrow("conflicting input");
        expect(f.sent.parent).toHaveLength(1);
        replyParentOp(f);
        expect(await first).toEqual({ commitSHA: "b".repeat(40) });
      } finally {
        f.hub.revoke("other");
      }
    });
  }
});

test.each(["suspend", "revoke", "parent replacement"] as const)(
  "Parent ops: held guard blocked after %s",
  (boundary) =>
    withHub({ p: true }, async (f) => {
      const res = await runHeldGuard(
        (g) => f.hub.parentOperation("attempt", parentOp, g),
        () => {
          if (boundary === "suspend") f.hub.suspend("attempt");
          if (boundary === "revoke") f.hub.revoke("attempt");
          if (boundary === "parent replacement") {
            f.hub.close(f.parent);
            f.hub.open(connSock("parent"));
          }
        },
      );
      expect(res).not.toBe("sent");
      expect(f.sent.parent).toHaveLength(0);
    }),
);

test(
  "Parent ops: held renewal guard cannot dispatch after acknowledgement deadline",
  () =>
    withHub({ p: true }, async (f) => {
      const release = Promise.withResolvers<void>();
      const joined = Promise.withResolvers<void>();
      const res = f.hub
        .parentOperation("attempt", { ...parentOp, action: "browser-renew" }, async (send) => {
          await release.promise;
          try {
            send();
          } finally {
            joined.resolve();
          }
        })
        .then(
          () => "sent",
          (e: Error) => e.message,
        );
      try {
        expect(await res).toBe("Runtime parent operation timed out");
        release.resolve();
        await joined.promise;
        expect(f.sent.parent).toHaveLength(0);
      } finally {
        release.resolve();
        await joined.promise;
        await res;
      }
    }),
  15_000,
);

test("Edge headers, cookies, and socket-context isolation helpers", async () => {
  const path = `/runtime/${AID}/preview/app`;
  const h = new Headers();
  for (const c of [
    "kabiro.session_token=spoof; Domain=localhost; Path=/",
    "__Secure-better-auth.session_token=spoof; Secure; Path=/",
    "theia-connection-token=spoof; Path=/",
    "kabiro_runtime_access=forged; Path=/",
    "starter.session_token=app; Domain=localhost; Path=/; HttpOnly; SameSite=Lax",
    "theme=light; Expires=Wed, 21 Oct 2026 07:28:00 GMT; Path=/",
  ])
    h.append("set-cookie", c);
  const sc = scopeAppCookies;
  expect(sc(new Response("App", { headers: h }), path).headers.getSetCookie()).toEqual([
    `starter.session_token=app; HttpOnly; Path=${path}; SameSite=None; Secure; Partitioned`,
    `theme=light; Expires=Wed, 21 Oct 2026 07:28:00 GMT; Path=${path}; SameSite=None; Secure; Partitioned`,
  ]);
  expect(sc(new Response(null, { headers: h }), path, true).headers.getSetCookie()).toEqual([
    "starter.session_token=app; HttpOnly; Path=/; SameSite=None; Secure; Partitioned",
    "theme=light; Expires=Wed, 21 Oct 2026 07:28:00 GMT; Path=/; SameSite=None; Secure; Partitioned",
  ]);
  expect(() => sc(new Response(), "/")).toThrow("scoped");
  const logout =
    "starter.session_token=; Max-Age=0; HttpOnly; Domain=other.test; Path=/; SameSite=Strict; samesite=Lax; SECURE; partitioned";
  expect(
    sc(
      new Response(null, { headers: { "set-cookie": logout } }),
      `/runtime/${AID}/app`,
    ).headers.getSetCookie(),
  ).toEqual([
    `starter.session_token=; Max-Age=0; HttpOnly; Path=/runtime/${AID}/app; SameSite=None; Secure; Partitioned`,
  ]);

  const host = `${AHEX}-app.runtime.localhost:3000`;
  const ah = appRuntimeHeaders;
  const localReq = R(`http://${host}${path}/api/auth/sign-in/email`, {
    headers: {
      origin: `http://${host}`,
      authorization: "Bearer infrastructure",
      cookie:
        "kabiro_runtime_access=secret; kabiro.session_token=secret; __Secure-better-auth.session_token=secret; starter.session_token=app-session; theme=light",
      "x-forwarded-host": "evil.test",
      "x-forwarded-prefix": "/bad",
      "x-forwarded-proto": "https",
    },
  });
  expect(ah(localReq, "/api/auth/sign-in/email")).toEqual({
    "x-forwarded-host": host,
    "x-forwarded-prefix": path,
    "x-forwarded-proto": "http",
    origin: `http://${host}`,
    cookie: "starter.session_token=app-session; theme=light",
  });
  expect(
    ah(
      R("http://kabiro.test/api/secret", {
        headers: { cookie: "secret=value", "x-forwarded-host": "evil.test" },
      }),
      "/secret",
    ),
  ).toEqual({});
  expect(() => ah(R(`http://${host}/runtime/${AID}/wrong/api`), "/api")).toThrow("scoped");

  const prevBase = process.env["KABIRO_BASE_URL"];
  process.env["KABIRO_BASE_URL"] = "https://kabiro.example.com";
  try {
    const pubHost = `${AHEX}-app.runtime.kabiro.example.com`;
    const pubReq = R(`http://${pubHost}${path}/api/auth/sign-in/email`, {
      headers: {
        origin: `https://${pubHost}`,
        "x-forwarded-host": "untrusted.example",
        "x-forwarded-proto": "http",
        cookie: "starter.session_token=owned-app-session; kabiro_runtime_access=private",
      },
    });
    expect(ah(pubReq, "/api/auth/sign-in/email")).toEqual({
      "x-forwarded-host": pubHost,
      "x-forwarded-prefix": path,
      "x-forwarded-proto": "https",
      origin: `https://${pubHost}`,
      cookie: "starter.session_token=owned-app-session",
    });
    const apiURL = `http://${AHEX}app-api.runtime.kabiro.example.com/runtime/${AID}/preview/app-api/v1/forms`;
    for (const ok of [`https://${AHEX}app-admin.runtime.kabiro.example.com`, `https://${pubHost}`])
      expect(ah(R(apiURL, { headers: { origin: ok } }), "/v1/forms", true)).toMatchObject({
        origin: ok,
      });
    const foreign = [
      "https://01994a7d000070008000000000000002-app.runtime.kabiro.example.com",
      `https://${AHEX}-ide.runtime.kabiro.example.com`,
      "https://kabiro.example.com",
      "https://evil.example",
    ];
    for (const bad of foreign)
      expect(
        ah(R(apiURL, { headers: { origin: bad } }), "/v1/forms", true)["origin"],
      ).toBeUndefined();
  } finally {
    if (prevBase === undefined) delete process.env["KABIRO_BASE_URL"];
    else process.env["KABIRO_BASE_URL"] = prevBase;
  }

  expect(
    safeRuntimeHeaders(
      new Headers({
        authorization: "Bearer s",
        cookie: "kabiro.session_token=s",
        origin: "http://127.0.0.1:3000",
        host: "runtime.localhost:3000",
        connection: "upgrade",
        "sec-websocket-extensions": "permessage-deflate",
        upgrade: "websocket",
        "sec-websocket-key": "k",
        accept: "text/html",
        "user-agent": "browser",
      }),
    ),
  ).toEqual({ accept: "text/html", "user-agent": "browser" });
  const th = new Headers({
    cookie:
      "kabiro_runtime_access=r; theia-connection-token=theia-token_123; kabiro.session_token=s",
  });
  expect(theiaConnectionToken(th)).toBe("theia-token_123");
  expect(safeRuntimeHeaders(th)).toEqual({});
  expect(
    theiaConnectionToken(
      new Headers({ cookie: "theia-connection-token=bad%0d%0aX-Kabiro-Secret" }),
    ),
  ).toBeUndefined();
  const st = scopeTheiaConnectionCookie(
    new Response("IDE", {
      headers: {
        "set-cookie": "theia-connection-token=theia-token_123; Path=/; HttpOnly; SameSite=Strict",
      },
    }),
    "/runtime/attempt/ide/",
  );
  expect(st.headers.get("set-cookie")).toBe(
    "theia-connection-token=theia-token_123; Path=/runtime/attempt/ide/; HttpOnly; SameSite=None; Secure; Partitioned",
  );
  expect(await st.text()).toBe("IDE");

  const fHost = `${AHEX}app-forms.runtime.kabiro.example`;
  for (const wsPath of [
    "/?token=hmr",
    "/@vite/client?token=hmr&route=%2Fforms%2F",
    "https://app.internal/@vite/client?token=hmr&route=%2Fforms%2F",
  ]) {
    const u = new URL(wsPath, "https://app.internal");
    const req = R(`https://${fHost}/runtime/${AID}/preview/app-forms${u.pathname}${u.search}`, {
      headers: spoofedHdrs(`https://${fHost}`, {
        "sec-websocket-protocol": "vite-hmr",
        "sec-websocket-key": "private-key",
      }),
    });
    expect(appRuntimeSocketContext(req, wsPath, true)).toEqual({
      protocol: "vite-hmr",
      headers: {
        "x-forwarded-host": fHost,
        "x-forwarded-proto": "https",
        "x-forwarded-prefix": "",
        origin: `https://${fHost}`,
        cookie: "starter.session_token=app",
      },
    });
  }
  const pCtx = appRuntimeSocketContext(
    R(`http://${host}/runtime/${AID}/app/?token=hmr`, {
      headers: {
        cookie: "kabiro_runtime_access=secret; starter.session_token=app",
        "sec-websocket-protocol": "vite-hmr",
        authorization: "Bearer secret",
      },
    }),
    "/?token=hmr",
  );
  expect(pCtx.protocol).toBe("vite-hmr");
  expect(pCtx.headers["cookie"]).toBe("starter.session_token=app");
  expect(pCtx.headers["x-forwarded-prefix"]).toBe(`/runtime/${AID}/app`);
  expect(pCtx.headers["sec-websocket-protocol"]).toBeUndefined();
  expect(pCtx.headers["authorization"]).toBeUndefined();
});

test("Terminal attachment readiness, channel isolation, wrong-connector/attempt fencing, input bound", () => {
  const setup = (ch = "terminal") => {
    const f = createHub({ c: true });
    const rx: string[] = [];
    const closed: number[] = [];
    const browser = browserSock(ch, { path: "/terminal-one" }, rx, closed);
    f.hub.open(browser);
    return { ...f, browser, rx, closed, sid: f.sent.child[0]?.streamId };
  };

  const t = setup();
  expect(t.rx).toEqual([]);
  t.hub.message(t.browser, JSON.stringify({ type: "resize", columns: 100, rows: 30 }));
  expect(t.sent.child).toHaveLength(1);
  t.msg(t.child, { type: "websocket-ready", streamId: t.sid });
  expect(t.rx).toEqual(['{"type":"terminal-ready"}']);
  expect(t.sent.child.at(-1)).toMatchObject({ type: "websocket-message", streamId: t.sid });
  t.msg(t.child, { type: "websocket-ready", streamId: t.sid });
  t.msg(connSock("parent"), {
    type: "websocket-message",
    streamId: t.sid,
    messageType: 1,
    data: b64("wrong connector output"),
  });
  expect(t.rx).toHaveLength(1);
  t.hub.revoke("attempt");

  for (const ch of ["ide", "app"]) {
    const s = setup(ch);
    s.msg(s.child, { type: "websocket-ready", streamId: s.sid });
    expect(s.rx).toEqual([]);
    s.hub.revoke("attempt");
  }

  for (const type of ["websocket-ready", "websocket-message", "stream-close", "stream-error"]) {
    const s = setup();
    const other = connSock("child", "other");
    s.hub.open(other);
    const raw = { type, streamId: s.sid, messageType: 1, data: b64("wrong attempt output") };
    s.msg(other, raw);
    expect(s.rx).toEqual([]);
    expect(s.closed).toEqual([]);
    s.msg(s.child, { type: "websocket-ready", streamId: s.sid });
    expect(s.rx).toEqual(['{"type":"terminal-ready"}']);
    s.rx.length = 0;
    s.hub.close(s.child);
    s.hub.open(connSock("child"));
    s.msg(s.child, raw);
    expect(s.rx).toEqual([]);
    expect(s.closed).toEqual([1012]);
    s.hub.revoke("attempt");
    s.hub.revoke("other");
  }

  const bounded = setup();
  for (let i = 0; i < 17; i++) bounded.hub.message(bounded.browser, Buffer.from("input"));
  expect(bounded.sent.child).toHaveLength(1);
  expect(bounded.closed).toEqual([1009]);
  bounded.hub.revoke("attempt");
});

function appFx() {
  const f = createHub({ c: true });
  f.helloC(
    [
      { name: "app", kind: "app" },
      { name: "agent", kind: "agent" },
    ],
    { terminalCount: 0, terminalBusy: 0, terminalRevision: 1, commandCount: 0 },
  );
  return { ...f, finish: () => f.replyHTTP(f.child, f.lastId(), 204) };
}

test.each([false, true])(
  "HTTP streaming: App forwards public base and scopes cookies (originScoped=%s)",
  (originScoped) =>
    withHub({ c: true }, async (f) => {
      const host = `${AHEX}app-forms.runtime.kabiro.example`;
      const prefix = `/runtime/${AID}/preview/app-forms`;
      const path = "/?route=%2Fforms%2F&revision=1";
      f.helloC([{ name: "app-forms", kind: "app" }]);
      const req = R(`https://${host}${prefix}${path}`, { headers: spoofedHdrs(`https://${host}`) });
      const p = f.req("app-forms", path, req, undefined, undefined, originScoped);
      f.replyHTTP(f.child, f.sent.child[0]?.streamId, 302, {
        headers: { location: "/home" },
        cookies: [
          "starter.session_token=owned; Domain=foreign.test; Path=/private; HttpOnly",
          "theme=light; Expires=Wed, 21 Oct 2037 07:28:00 GMT; Path=/",
          "old_session=; Max-Age=0; Path=/old",
          "kabiro_runtime_access=forged; Path=/",
          "__Host-session=forged; Path=/; Secure",
        ],
      });
      const res = await p;
      expect(f.sent.child[0]).toMatchObject({
        type: "http-request",
        channel: "app-forms",
        path,
        headers: {
          "x-forwarded-host": host,
          "x-forwarded-proto": "https",
          "x-forwarded-prefix": originScoped ? "" : prefix,
          origin: `https://${host}`,
          cookie: "starter.session_token=app",
        },
      });
      expect(Object.keys(f.sent.child[0]?.headers ?? {}).sort()).toEqual([
        "cookie",
        "origin",
        "x-forwarded-host",
        "x-forwarded-prefix",
        "x-forwarded-proto",
      ]);
      const scope = `Path=${originScoped ? "/" : prefix}; SameSite=None; Secure; Partitioned`;
      expect(res.status).toBe(302);
      expect(res.headers.get("location")).toBe("/home");
      expect(res.headers.getSetCookie()).toEqual([
        `starter.session_token=owned; HttpOnly; ${scope}`,
        `theme=light; Expires=Wed, 21 Oct 2037 07:28:00 GMT; ${scope}`,
        `old_session=; Max-Age=0; ${scope}`,
      ]);
      expect(f.sent.child[0]).not.toHaveProperty("cookies");
      expect(await res.text()).toBe("");
    }),
);

test("HTTP streaming: isolated Browser App creds, hop-by-hop stripping, bounds, and channels", async () => {
  const f = appFx();
  try {
    let guarded = false;
    const req = R("https://app.test/login", {
      headers: {
        authorization: "Bearer browser-app",
        cookie: "app_session=owned",
        origin: "https://app.test",
        accept: "application/json",
        connection: "keep-alive, x-hop",
        "x-hop": "must-not-forward",
        "keep-alive": "timeout=5",
        "proxy-authorization": "Bearer infrastructure",
        "proxy-connection": "keep-alive",
        forwarded: "host=foreign.test",
        "x-forwarded-host": "foreign.test",
        "x-forwarded-for": "127.0.0.1",
        "x-kabiro-runtime-attempt": "other",
        "ate-target-actor": "other/actor",
        host: "foreign.test",
      },
    });
    const p = f.appReq("app", "/login", req, async (send) => {
      expect(f.sent.child).toHaveLength(0);
      guarded = true;
      send();
    });
    const fr = f.sent.child[0];
    expect(guarded).toBe(true);
    expect(fr).toMatchObject({
      type: "http-request",
      channel: "app",
      path: "/login",
      appAuthorization: "Bearer browser-app",
    });
    expect(fr?.headers).toEqual({
      accept: "application/json",
      cookie: "app_session=owned",
      origin: "https://app.test",
    });
    f.replyHTTP(f.child, fr?.streamId, 200, {
      cookies: ["app_session=renewed; Path=/private; HttpOnly"],
    });
    const res = await p;
    expect(res.headers.getSetCookie()).toEqual(["app_session=renewed; Path=/private; HttpOnly"]);
    expect(await res.text()).toBe("");

    const cHdrs = {
      connection: "Authorization, Cookie",
      authorization: "Bearer browser-app",
      cookie: "app_session=owned",
    };
    const cp = f.appReq("app", "/", R("https://app.test/", { headers: cHdrs }));
    expect(f.sent.child.at(-1)?.headers).toEqual({});
    expect(f.sent.child.at(-1)).not.toHaveProperty("appAuthorization");
    f.finish();
    expect((await cp).status).toBe(204);

    const kHdrs = {
      authorization: "Bearer kabiro-secret",
      cookie: "kabiro.session_token=private; app_session=owned",
    };
    for (const pathname of ["/login", `/runtime/${AID}/app/login`]) {
      const rp = f.req("app", "/login", R(`https://kabiro.test${pathname}`, { headers: kHdrs }));
      const last = f.sent.child.at(-1);
      expect(last).not.toHaveProperty("appAuthorization");
      expect(last?.headers).not.toHaveProperty("authorization");
      expect(JSON.stringify(last)).not.toMatch(/kabiro-secret|private/);
      f.finish();
      expect((await rp).status).toBe(204);
    }

    const before = f.sent.child.length;
    for (const ch of ["source", "agent", "ide", "app-undeclared"])
      await expect(f.appReq(ch, "/")).rejects.toThrow("current declared App");
    const bigReq = R("https://app.test/", { method: "POST", body: "x".repeat((1 << 20) + 1) });
    const tooBig = await f.appReq("app", "/", bigReq, async () => {
      throw new Error("Oversized body reached admission");
    });
    expect(tooBig.status).toBe(413);
    expect(f.sent.child).toHaveLength(before);

    for (const headers of [
      { authorization: `Bearer ${"x".repeat((16 << 10) - 7)}` },
      { authorization: `Basic ${"é".repeat(((16 << 10) - 6) / 2)}` },
      { cookie: "x".repeat((64 << 10) - 6) },
      Object.fromEntries(Array.from({ length: 128 }, (_, n) => [`x-app-${n}`, "owned"])),
    ] as Record<string, string>[]) {
      const bp = f.appReq("app", "/", R("https://app.test/", { headers }));
      expect(f.sent.child.at(-1)?.appAuthorization).toBe(headers["authorization"]);
      f.finish();
      expect((await bp).status).toBe(204);
    }
    for (const headers of [
      { authorization: `Bearer ${"x".repeat(16 << 10)}` },
      { authorization: `Basic ${"é".repeat(8 << 10)}` },
      { authorization: "Bearer browser\tapp" },
      { authorization: "Bearer browser-app\u001f" },
      { cookie: "x".repeat(64 << 10) },
      Object.fromEntries(Array.from({ length: 129 }, (_, n) => [`x-app-${n}`, "owned"])),
    ] as Record<string, string>[]) {
      const n = f.sent.child.filter((v) => v.type === "http-request").length;
      await expect(f.appReq("app", "/", R("https://app.test/", { headers }))).rejects.toThrow(
        "Invalid Browser App",
      );
      expect(f.sent.child.filter((v) => v.type === "http-request")).toHaveLength(n);
      expect(f.sent.child.at(-1)?.type).toBe("stream-close");
    }
  } finally {
    f.hub.revoke("attempt");
  }

  for (const state of ["unready replacement", "stopped", "failed"]) {
    const f2 = appFx();
    try {
      if (state === "unready replacement") {
        f2.hub.close(f2.child);
        f2.hub.open(connSock("child"));
      } else f2.status(f2.child, state);
      await expect(f2.appReq("app", "/")).rejects.toThrow("current declared App");
      expect(f2.sent.child.some((v) => v.type === "http-request")).toBe(false);
    } finally {
      f2.hub.revoke("attempt");
    }
  }
});

test.each([
  "abort",
  "suspend",
  "revoke",
  "replacement",
  "withdrawn",
  "owner revoked",
  "idle",
  "terminal status",
])("HTTP streaming: isolated Browser App held guard cannot dispatch after %s", async (boundary) => {
  const f = appFx();
  f.hub.open(f.parent);
  const abort = new AbortController();
  let denied = false;
  const req = R("https://app.test/", {
    signal: abort.signal,
    headers: { authorization: "Bearer browser-app", cookie: "app_session=owned" },
  });
  try {
    const res = await runHeldGuard(
      (g) => f.appReq("app", "/", req, g),
      () => {
        if (boundary === "abort") abort.abort();
        if (boundary === "suspend") f.hub.suspend("attempt");
        if (boundary === "revoke") f.hub.revoke("attempt");
        if (boundary === "replacement") {
          f.hub.close(f.child);
          f.hub.open(connSock("child"));
        }
        if (boundary === "withdrawn") f.helloC([]);
        if (boundary === "owner revoked") denied = true;
        if (boundary === "terminal status") f.status(f.child, "stopped");
        if (boundary === "idle") {
          f.setNow(1000);
          expect(f.hub.claimIdle("attempt", 100)).toBe(true);
        }
      },
      () => denied,
    );
    expect(res).not.toBe("sent");
    expect(f.sent.child.some((v) => v.type === "http-request")).toBe(false);
  } finally {
    f.hub.revoke("attempt");
  }
});

test("HTTP streaming: response cookies bounds/rejections, SSE, cancel, slow consumer, HEAD, replacement, guard", async () => {
  await withHub({ c: true }, async (f) => {
    const validCookies: Array<string[] | undefined> = [
      undefined,
      [],
      Array.from({ length: 128 }, (_, i) => `cookie${i}=owned`),
      [`large=${"x".repeat((64 << 10) - 6)}`],
      [`first=${"x".repeat((32 << 10) - 6)}`, `other=${"x".repeat((32 << 10) - 6)}`],
      [`large=${"é".repeat(((64 << 10) - 6) / 2)}`],
      ["session=first; Path=/first", "session=other; Path=/other"],
      ["session=owned;\tPath=/"],
    ];
    for (const cookies of validCookies) {
      const p = f.req("app", "/", R("https://app.test/", { method: "HEAD" }));
      f.replyHTTP(f.child, f.lastId(), 204, { headers: { "content-type": "text/plain" }, cookies });
      const res = await p;
      expect(res.headers.getSetCookie()).toEqual([...(cookies ?? [])]);
      expect(res.headers.get("content-type")).toBe("text/plain");
      expect(res.body).toBeNull();
    }

    const flat = f.req("app", "/", R("https://app.test/"));
    f.replyHTTP(f.child, f.lastId(), 200, {
      headers: { "Set-Cookie": "session=first" },
      cookies: ["session=first", "theme=light"],
    });
    const flatRes = await flat;
    expect(flatRes.headers.getSetCookie()).toEqual(["session=first", "theme=light"]);
    expect(await flatRes.text()).toBe("");

    const badCookies = [
      null,
      "session=owned",
      { session: "owned" },
      1,
      ["session=owned", 1],
      [["session=owned"]],
      [null],
      [{ session: "owned" }],
      [""],
      Array.from({ length: 129 }, () => "session=owned"),
      [`large=${"x".repeat(64 << 10)}`],
      [`first=${"x".repeat(32 << 10)}`, `other=${"x".repeat(32 << 10)}`],
      [`large=${"é".repeat(32 << 10)}`],
      ["session=owned\r\nSet-Cookie: forged=owned"],
      ["session=owned\nforged=owned"],
      ["session=owned\0"],
      ["session=owned\u001f"],
      ["session=owned\u007f"],
      ["session=owned\u0100"],
    ];
    for (const bad of badCookies) {
      const req = f.req("app", "/", R("https://app.test/")).catch((e: unknown) => e);
      const sid = f.lastId();
      expect(() =>
        f.msg(f.child, { type: "http-response", streamId: sid, status: 200, cookies: bad }),
      ).not.toThrow();
      expect(await req).toEqual(new Error("Invalid runtime response"));
      expect(f.sent.child.at(-1)).toMatchObject({ type: "stream-close", streamId: sid });
    }

    let resolved: Response | undefined;
    const sse = f.req("app", "/events", R("http://kabiro/events"));
    void sse.then((v) => {
      resolved = v;
    });
    const sseId = f.lastId();
    f.replyHTTP(f.child, sseId, 200, { headers: { "content-type": "text/event-stream" } }, false);
    f.msg(f.child, { type: "stream-data", streamId: sseId, data: b64("data: first\n\n") });
    await Bun.sleep(0);
    const streamed = resolved !== undefined;
    f.msg(f.child, { type: "stream-end", streamId: sseId });
    expect(streamed).toBe(true);
    expect(await (await sse).text()).toBe("data: first\n\n");

    const cReq = f.req("app", "/events", R("http://kabiro/events"));
    const cId = f.lastId();
    f.replyHTTP(f.child, cId, 200, { headers: {} }, false);
    await (await cReq).body?.cancel();
    expect(f.sent.child.at(-1)).toMatchObject({ type: "stream-close", streamId: cId });

    const sReq = f.req("app", "/events", R("http://kabiro/events"));
    const sId = f.lastId();
    f.replyHTTP(f.child, sId, 200, { headers: {} }, false);
    const sRes = await sReq;
    const chunk = b64(Buffer.alloc(32 << 10));
    for (let i = 0; i < 33; i++)
      f.msg(f.child, { type: "stream-data", streamId: sId, data: chunk });
    await expect(sRes.text()).rejects.toThrow("too slow");
    expect(f.sent.child.at(-1)).toMatchObject({ type: "stream-close", streamId: sId });

    const hReq = f.req("app", "/", R("http://kabiro/", { method: "HEAD" }));
    f.replyHTTP(f.child, f.lastId(), 200, { headers: {} });
    expect((await hReq).body).toBeNull();
  });

  const fRep = appFx();
  let bc!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start: (c) => {
      bc = c;
    },
  });
  const repRes = fRep.appReq("app", "/", R("https://app.test/", { method: "POST", body }));
  try {
    fRep.hub.close(fRep.child);
    const rep = connSock("child", "attempt", fRep.sent.child);
    fRep.hub.open(rep);
    fRep.helloC([{ name: "app", kind: "app" }], {}, rep);
    bc.close();
    await expect(repRes).rejects.toThrow("connection changed");
    expect(fRep.sent.child.some((v) => v.type === "http-request")).toBe(false);
  } finally {
    fRep.hub.revoke("attempt");
    await repRes.catch(() => undefined);
  }

  for (const fail of ["abort", "suspend"] as const) {
    await withHub({ c: true }, async (f) => {
      const abort = new AbortController();
      const req = R("http://kabiro/prompt", { method: "POST", body: "{}", signal: abort.signal });
      const res = await runHeldGuard(
        (g) => f.req("agent", "/prompt", req, g),
        () => {
          if (fail === "abort") abort.abort();
          else f.hub.suspend("attempt");
        },
      );
      expect(res).not.toBe("sent");
      expect(f.sent.child.some((v) => v.type === "http-request")).toBe(false);
    });
  }
});

test.each([
  {
    name: "parent then child connect, ready, and close emits connected/ready/disconnected",
    run: (f: ReturnType<typeof createHub>) => {
      f.hub.open(f.parent);
      f.helloP(true);
      f.hub.open(f.child);
      f.helloC();
      f.hub.close(f.child);
    },
    expected: [
      "attempt:source-ready",
      "attempt:connected",
      "attempt:ready",
      "attempt:disconnected",
    ],
  },
  {
    name: "child then parent connect, ready, and revoke emits connected/ready/disconnected",
    run: (f: ReturnType<typeof createHub>) => {
      f.hub.open(f.child);
      f.helloC();
      f.hub.open(f.parent);
      f.helloP(true);
      f.hub.revoke("attempt");
    },
    expected: ["attempt:connected", "attempt:ready", "attempt:disconnected"],
  },
  {
    name: "throwing listener never blocks sibling connectivity listeners",
    run: (f: ReturnType<typeof createHub>) => {
      f.hub.onConnectivityChange(() => {
        throw new Error("advisory listener error");
      });
      f.hub.open(f.parent);
      f.hub.open(f.child);
    },
    expected: ["attempt:connected"],
  },
])("Hub connectivity bridge: $name", ({ run, expected }) =>
  withHub({}, (f) => {
    const events: string[] = [];
    const unsubscribe = f.hub.onConnectivityChange((attemptID, event) => {
      events.push(`${attemptID}:${event}`);
    });
    run(f);
    unsubscribe();
    f.hub.open(connSock("parent"));
    f.hub.open(connSock("child"));
    expect(events).toEqual([...expected]);
  }),
);

test("child live hello refresh updates appChannels, appTargets, processes, and SSE subscribers without dropping WS", () =>
  withHub({ p: true, c: true, actor: "actor-live" }, async (f) => {
    const closeSpy = spyOn(f.child, "close");
    f.helloP(true);
    f.helloC(
      [
        { name: "app", kind: "app", target: "http://127.0.0.1:4300" },
        { name: "app-old", kind: "app", target: "http://127.0.0.1:4301" },
      ],
      { terminalCount: 1, terminalBusy: 0, terminalRevision: 2, commandCount: 0 },
    );
    f.proc(f.child, "app", "running");
    f.proc(f.child, "app-old", "running");
    expect(f.hub.appChannels("attempt").sort()).toEqual(["app", "app-old"]);

    const abort = new AbortController();
    const sse = f.hub.processEvents.subscribe("attempt", "viewer", abort.signal);
    const reader = sse.body?.getReader();
    if (!reader) throw new Error("SSE stream missing");
    const firstChunk = new TextDecoder().decode((await reader.read()).value);
    expect(firstChunk).toContain('"name":"app"');
    expect(firstChunk).toContain('"name":"app-old"');

    // Subsequent hello on the ALREADY-connected child WS refreshes channels & targets live!
    f.helloC([
      { name: "app", kind: "app", target: "http://127.0.0.1:4400" },
      { name: "app-admin", kind: "app", target: "http://127.0.0.1:4401" },
    ]);

    expect(closeSpy).not.toHaveBeenCalled();
    expect(f.hub.connected("attempt")).toBe(true);
    expect(f.hub.ready("attempt")).toBe(true);
    expect(f.hub.appChannels("attempt").sort()).toEqual(["app", "app-admin"]);
    expect(f.hub.hasAppChannel("attempt", "app-old")).toBe(false);
    expect(f.hub.hasAppChannel("attempt", "app-admin")).toBe(true);
    // Running process for retained app stays, dropped app-old is pruned.
    expect(f.hub.processes("attempt").map((p) => p.name)).toEqual(["app"]);

    const nextChunk = new TextDecoder().decode((await reader.read()).value);
    expect(nextChunk).toContain('"name":"app"');
    expect(nextChunk).not.toContain('"name":"app-old"');
    abort.abort();

    // Custom timeoutMS on childOperation is honored.
    await expect(
      f.hub.childOperation("attempt", { operationId: "op-short", action: "runtime-reload" }, 25),
    ).rejects.toThrow("Runtime child operation timed out");
  }));
