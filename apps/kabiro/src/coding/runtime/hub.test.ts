import { expect, spyOn, test } from "bun:test";
import type { ServerWebSocket } from "bun";
import {
  appRuntimeSocketContext,
  RuntimeHub,
  type RuntimeSocketData,
  scopeAppCookies,
} from "./hub";
import {
  decodeBinaryFrame,
  encodeBinaryWebSocketMessage,
  RuntimeProcessEvents,
  type RuntimeProcessSnapshot,
  safeRuntimeHeaders,
} from "./hub-frames";

const b64 = (v: string | Buffer) => Buffer.from(v).toString("base64");
const dec = (v: Uint8Array | undefined) => new TextDecoder().decode(v);
const R = (url: string, init?: RequestInit) => new Request(url, init);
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
      if (typeof raw === "string") sink?.push(JSON.parse(raw));
      else {
        const frame = decodeBinaryFrame(raw);
        if (!frame) throw new Error("Unexpected non-protocol binary frame");
        sink?.push({
          type: frame.type,
          ...(frame.type === "process-output"
            ? { process: frame.process }
            : { streamId: frame.streamId }),
          ...(frame.type === "websocket-message" ? { messageType: frame.messageType } : {}),
          data: Buffer.from(frame.payload).toString("base64"),
        });
      }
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

function createHub(
  opts: {
    onStatus?: (id: string, phase: string) => Promise<void>;
    p?: boolean;
    c?: boolean;
    actor?: string;
  } = {},
) {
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
  const helloP = (src = false, s = parent) =>
    msg(s, {
      type: "hello",
      role: "parent",
      channels: src ? [{ name: "source", kind: "source" }] : [],
    });
  const helloC = (
    channels: Array<{ name: string; kind: string; target?: string }> = [],
    extra: Record<string, unknown> = {},
    s = child,
  ) => msg(s, { type: "hello", role: "child", channels, ...extra });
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
  const lastId = (role: "parent" | "child" = "child") =>
    sent[role].findLast((v) => v.type === "http-request")?.streamId;
  return {
    hub,
    parent,
    child,
    sent,
    phases,
    msg,
    helloP,
    helloC,
    status,
    proc,
    out,
    term,
    replyHTTP,
    replyOp,
    lastId,
    setNow: (v: number) => {
      now = v;
    },
  };
}

test("connector authorization enforces role, generation, token hash, and actor UID", () => {
  const { hub } = createHub({ actor: "actor-1" });
  const mkReq = (overrides: Record<string, string | null> = {}) => {
    const h = new Headers({
      authorization: "Bearer tok-parent",
      "x-kabiro-connector-role": "parent",
      "x-kabiro-runtime-attempt": "attempt",
      "x-kabiro-runtime-generation": "1",
      "x-kabiro-runtime-actor-uid": "actor-1",
    });
    for (const [k, v] of Object.entries(overrides)) {
      if (v === null) h.delete(k);
      else h.set(k, v);
    }
    return R("https://kabiro.test/internal/runtime-connect", { headers: h });
  };
  const hash = (t: string) => t.replace(/^tok-/, "");

  expect(hub.authorize(mkReq(), hash)).toEqual({
    kind: "connector",
    role: "parent",
    attemptID: "attempt",
    generation: 1,
  });
  expect(
    hub.authorize(
      mkReq({ authorization: "Bearer tok-child", "x-kabiro-connector-role": "child" }),
      hash,
    ),
  ).toMatchObject({ role: "child" });
  for (const bad of [
    { authorization: "Bearer wrong" },
    { "x-kabiro-connector-role": "unknown" },
    { "x-kabiro-runtime-generation": "2" },
    { "x-kabiro-runtime-actor-uid": "actor-2" },
    { "x-kabiro-runtime-attempt": null },
  ])
    expect(hub.authorize(mkReq(bad), hash)).toBeNull();
});

test("connector lifecycle emits ready, source-ready, connectivity changes, and supersedes cleanly", async () => {
  const events: Array<[string, string]> = [];
  const f = createHub({ actor: "actor-1" });
  f.hub.onConnectivityChange((id, ev) => events.push([id, ev]));

  f.hub.open(f.parent);
  f.helloP(true);
  expect(f.hub.sourceConnected("attempt")).toBe(true);
  expect(f.hub.ready("attempt")).toBe(false);

  f.hub.open(f.child);
  f.helloC([{ name: "app", kind: "app", target: "http://127.0.0.1:3000" }]);
  expect(f.hub.ready("attempt")).toBe(true);
  expect(f.hub.appChannels("attempt")).toEqual(["app"]);
  await Bun.sleep(10);
  expect(events).toEqual([
    ["attempt", "source-ready"],
    ["attempt", "connected"],
    ["attempt", "ready"],
  ]);
  expect(f.phases).toContain("ready");

  // Failed parent still serves retained source until disconnected.
  f.status(f.parent, "failed", "setup failed");
  expect(f.hub.sourceConnected("attempt")).toBe(true);
  expect(f.hub.ready("attempt")).toBe(false);

  // Superseding parent closes the previous socket and fails pending ops.
  let closedOld = 0;
  const oldP = connSock("parent", "attempt", [], () => closedOld++);
  f.hub.open(oldP);
  const nextP = connSock("parent", "attempt");
  f.hub.open(nextP);
  expect(closedOld).toBe(1);
  f.hub.revoke("attempt");
});

test("observeStatus logs once without retry storm when callback rejects", async () => {
  const errSpy = spyOn(console, "error").mockImplementation(() => {});
  let calls = 0;
  const f = createHub({
    p: true,
    c: true,
    actor: "a1",
    onStatus: async () => {
      calls++;
      throw new Error("db unavailable");
    },
  });
  try {
    f.helloP();
    f.helloC();
    await Bun.sleep(30);
    expect(calls).toBe(1);
    expect(errSpy).toHaveBeenCalledTimes(1);
  } finally {
    errSpy.mockRestore();
    f.hub.revoke("attempt");
  }
});

test("process snapshots, output truncation, SSE events, and onAppRunning work", async () => {
  const started: Array<[string, string]> = [];
  const f = createHub({ p: true, c: true, actor: "a1" });
  f.hub.onAppRunning((id, app) => started.push([id, app]));
  f.helloP();
  f.helloC([{ name: "app", kind: "app" }]);
  f.proc(f.parent, "setup", "running");
  f.out(f.parent, "setup", `${"x".repeat(20_000)}\nsecond\n${"y".repeat(20_000)}`);
  f.proc(f.child, "app", "running", { processLabel: "Web", startedAt: "2026-11-20T00:00:00Z" });
  f.proc(f.child, "app", "running");
  expect(started).toEqual([["attempt", "app"]]);

  const procs = f.hub.processes("attempt");
  expect(procs.find((p) => p.name === "setup")?.output.length).toBeLessThanOrEqual(32 << 10);
  expect(procs.find((p) => p.name === "app")).toMatchObject({ state: "running", label: "Web" });

  const abort = new AbortController();
  const sse = f.hub.processEvents.subscribe("attempt", "tok-1", abort.signal);
  const reader = sse.body?.getReader();
  const first = dec((await reader?.read())?.value);
  expect(first).toContain("event: snapshot");
  expect(first).toContain('"name":"app"');

  // Incremental output emits a small delta instead of resending the 32 KiB setup buffer.
  f.out(f.child, "app", "listening on :3000\n");
  const delta1 = dec((await reader?.read())?.value);
  expect(delta1).toContain("event: delta");
  expect(delta1).toContain('"outputAppend":"listening on :3000\\n"');
  expect(delta1).not.toContain('"name":"setup"');

  // Sliding-window output past 32 KiB still emits only the appended tail chunk.
  f.out(f.parent, "setup", "tail-line\n");
  const delta2 = dec((await reader?.read())?.value);
  expect(delta2).toContain("event: delta");
  expect(delta2).toContain('"outputAppend":"tail-line\\n"');
  expect(delta2.length).toBeLessThan(256);

  // State change without output change omits output entirely.
  f.proc(f.child, "app", "stopped", { exitCode: 0 });
  const delta3 = dec((await reader?.read())?.value);
  expect(delta3).toContain("event: delta");
  expect(delta3).toContain('"state":"stopped"');
  expect(delta3).toContain('"exitCode":0');
  expect(delta3).not.toContain("listening on :3000");

  f.hub.revokeAccess("tok-1");
  expect((await reader?.read())?.done).toBe(true);
  f.hub.revoke("attempt");
});

test("HTTP requests stream binary and base64 chunks, scope cookies, and cancel on abort", async () => {
  const f = createHub({ p: true, c: true, actor: "a1" });
  f.helloP(true);
  f.helloC([{ name: "app", kind: "app" }]);

  // Source channel routes to parent
  const srcP = f.hub.request(
    "attempt",
    "source",
    R("http://source/v1/stat", { method: "POST", body: "{}" }),
    "/v1/stat",
  );
  await Bun.sleep(1);
  const srcId = f.lastId("parent");
  f.replyHTTP(f.parent, srcId, 200, { headers: { "content-type": "application/json" } }, false);
  const binChunk = new Uint8Array([
    0x01,
    String(srcId).length,
    ...Buffer.from(String(srcId)),
    ...Buffer.from('{"ok":true}'),
  ]);
  f.hub.message(f.parent, binChunk);
  f.msg(f.parent, { type: "stream-end", streamId: srcId });
  expect(await (await srcP).json()).toEqual({ ok: true });

  // App channel scopes Set-Cookie and supports token revocation
  const appReq = R(`https://kabiro.test/runtime/${AID}/app/login`);
  const appP = f.hub.request("attempt", "app", appReq, "/login", "acc-1");
  const appId = f.lastId("child");
  f.replyHTTP(f.child, appId, 200, {
    cookies: ["session=ok; Path=/; HttpOnly", "kabiro_runtime_access=evil; Path=/"],
  });
  const appRes = await appP;
  expect(appRes.headers.getSetCookie()).toEqual([
    `session=ok; HttpOnly; Path=/runtime/${AID}/app; SameSite=None; Secure; Partitioned`,
  ]);

  // Abort cancels pending HTTP stream
  const ac = new AbortController();
  const abortP = f.hub.request(
    "attempt",
    "app",
    R("http://app/slow", { signal: ac.signal }),
    "/slow",
  );
  ac.abort();
  await expect(abortP).rejects.toThrow("cancelled");

  // Streaming >1 MiB bundle (e.g. unminified Vite/Next dev chunk) buffers cleanly under 4 MiB highWaterMark
  const bundleP = f.hub.request(
    "attempt",
    "app",
    R(`https://kabiro.test/runtime/${AID}/app/assets/vendor.js`, {
      headers: { "sec-fetch-mode": "navigate" },
    }),
    "/assets/vendor.js",
  );
  const bundleId = f.lastId("child");
  expect(f.hub.attended("attempt")).toBe(true);
  f.replyHTTP(f.child, bundleId, 200, { headers: { "content-type": "text/javascript" } }, false);
  const chunkPayload = new Uint8Array(64 << 10).fill(0x61);
  const chunkHeader = new Uint8Array([
    0x01,
    String(bundleId).length,
    ...Buffer.from(String(bundleId)),
  ]);
  const chunkFrame = new Uint8Array(chunkHeader.byteLength + chunkPayload.byteLength);
  chunkFrame.set(chunkHeader, 0);
  chunkFrame.set(chunkPayload, chunkHeader.byteLength);
  for (let i = 0; i < 32; i++) f.hub.message(f.child, chunkFrame); // 2 MiB buffered before reading
  f.msg(f.child, { type: "stream-end", streamId: bundleId });
  const bundleRes = await bundleP;
  expect((await bundleRes.arrayBuffer()).byteLength).toBe(2 << 20);
  expect(f.hub.attended("attempt")).toBe(false);
  f.hub.revoke("attempt");
});

test("Browser App HTTP and WebSocket forward frames, enforce limits, and close on authority change", async () => {
  const f = createHub({ p: true, c: true, actor: "actor-1" });
  f.helloP();
  f.helloC([{ name: "app", kind: "app", target: "http://127.0.0.1:3000" }]);

  const httpP = f.hub.requestBrowserApp(
    "attempt",
    "app",
    R("https://app.test/api", {
      headers: { authorization: "Bearer isolated-app", "x-kabiro-drop": "1" },
    }),
    "/api",
  );
  const sentHttp = f.sent.child.at(-1);
  expect(sentHttp?.appAuthorization).toBe("Bearer isolated-app");
  expect(sentHttp?.headers?.["x-kabiro-drop"]).toBeUndefined();
  f.replyHTTP(f.child, sentHttp?.streamId, 200);
  expect((await httpP).status).toBe(200);

  const openP = f.hub.openBrowserAppSocket(
    "attempt",
    "app",
    R("https://app.test/ws", { headers: { "sec-websocket-protocol": "chat" } }),
    "/ws",
  );
  const sid = String(f.sent.child.at(-1)?.streamId);
  f.msg(f.child, { type: "websocket-ready", streamId: sid, protocol: "chat" });
  const sock = await openP;
  expect(sock.protocol).toBe("chat");

  await sock.send(1, Buffer.from("ping"));
  expect(f.sent.child.at(-1)).toMatchObject({ type: "websocket-message", data: b64("ping") });

  f.hub.message(f.child, encodeBinaryWebSocketMessage(sid, 1, Buffer.from("pong")));
  const reader = sock.messages.getReader();
  expect(dec((await reader.read()).value?.data)).toBe("pong");

  // Stopping attempt closes active Browser App sockets
  f.hub.stop("attempt");
  await expect(reader.read()).rejects.toThrow("ended");
  f.hub.revoke("attempt");
});

test("parent and child operations coalesce identical IDs, reject conflicts, and surface errors", async () => {
  const f = createHub({ p: true, c: true, actor: "a1" });
  f.helloP();
  f.helloC();

  const p1 = f.hub.parentOperation("attempt", { operationId: "op-1", action: "git-push" });
  const p2 = f.hub.parentOperation("attempt", { operationId: "op-1", action: "git-push" });
  expect(p1).toBe(p2);
  await expect(
    f.hub.parentOperation("attempt", { operationId: "op-1", action: "different" }),
  ).rejects.toThrow("conflicting");
  f.replyOp(f.parent, "op-1", "git-push", { commitSha: "abc", remoteSha: "def", data: "ok" });
  expect(await p1).toEqual({ commitSHA: "abc", remoteSHA: "def", data: "ok" });

  const cErr = f.hub.childRequest("attempt", { operationId: "cop-1", action: "exec" });
  f.replyOp(f.child, "cop-1", undefined, { error: "failed" });
  await expect(cErr).rejects.toThrow("failed");
  f.hub.revoke("attempt");
});

test("terminal activity, browser sockets, and idle check enforce bounds", () => {
  const f = createHub({ p: true, c: true, actor: "a1" });
  f.helloP();
  f.helloC([], { terminalCount: 0, terminalBusy: 0, terminalRevision: 1, commandCount: 0 });
  expect(f.hub.isIdle("attempt", 10_000, 5_000)).toBe(false);

  f.setNow(6_000);
  expect(f.hub.isIdle("attempt", 10_000, 5_000)).toBe(true);

  // Stale terminal observation (> 15s) blocks idle
  f.setNow(20_000);
  expect(f.hub.isIdle("attempt", 10_000, 5_000)).toBe(false);
  f.term(0, 1, 0, 0);
  expect(f.hub.isIdle("attempt", 10_000, 5_000)).toBe(true);

  // Active browser terminal socket uses idleMS instead of quietMS and forwards frames
  const rx: string[] = [];
  const closed: number[] = [];
  const bs = browserSock("terminal", { accessToken: "t1" }, rx, closed);
  f.hub.open(bs);
  f.hub.message(bs, "ls\n");
  const sid = String(f.sent.child.at(-1)?.streamId);
  f.msg(f.child, { type: "websocket-ready", streamId: sid });
  expect(rx[0]).toContain("terminal-ready");
  expect(f.hub.attended("attempt")).toBe(true);
  f.hub.close(bs);
  expect(f.hub.attended("attempt")).toBe(false);

  f.setNow(30_000);
  f.term(0, 1, 0, 0);
  expect(f.hub.use("attempt")).toBe(true);
  f.hub.revoke("attempt");
});

test("header, cookie, and binary frame helpers preserve security boundaries", () => {
  const safe = safeRuntimeHeaders(
    new Headers({ authorization: "Bearer secret", cookie: "a=1", "x-app": "ok" }),
  );
  expect(safe).toEqual({ "x-app": "ok" });

  const req = R(`https://${AHEX}-app.runtime.kabiro.test/runtime/${AID}/app/page`, {
    headers: {
      origin: `https://${AHEX}-app.runtime.kabiro.test`,
      cookie: "kabiro_runtime_access=secret; app_sid=123",
      "sec-websocket-protocol": "graphql-ws, fallback",
    },
  });
  const ctx = appRuntimeSocketContext(req, "/page", true);
  expect(ctx.protocol).toBe("graphql-ws");
  expect(ctx.headers["cookie"]).toBe("app_sid=123");
  expect(ctx.headers["x-forwarded-prefix"]).toBe("");
  expect(ctx.headers["origin"]).toBe(`https://${AHEX}-app.runtime.kabiro.test`);

  const h = new Headers();
  h.append("set-cookie", "a=1; Domain=evil.test; Path=/x");
  h.append("set-cookie", "__Host-kabiro_session=drop; Path=/");
  const scoped = scopeAppCookies(new Response(null, { headers: h }), `/runtime/${AID}/app`);
  expect(scoped.headers.getSetCookie()).toEqual([
    `a=1; Path=/runtime/${AID}/app; SameSite=None; Secure; Partitioned`,
  ]);

  const encoded = encodeBinaryWebSocketMessage("s1", 2, Uint8Array.from([1, 2, 3]));
  expect(decodeBinaryFrame(encoded)).toEqual({
    type: "websocket-message",
    streamId: "s1",
    messageType: 2,
    payload: Uint8Array.from([1, 2, 3]),
  });
  const procFrame = Uint8Array.from([0x04, 3, 97, 112, 112, 104, 105]);
  expect(decodeBinaryFrame(procFrame)).toEqual({
    type: "process-output",
    process: "app",
    payload: Uint8Array.from([104, 105]),
  });
  expect(decodeBinaryFrame(new Uint8Array([0x01]))).toBeNull();
  expect(new RuntimeProcessEvents(() => [] as RuntimeProcessSnapshot[]).hasView("x")).toBe(false);
});
