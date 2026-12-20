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
        const f = decodeBinaryFrame(raw);
        if (!f) throw new Error("Unexpected non-protocol binary frame");
        sink?.push({
          type: f.type,
          ...(f.type === "process-output" ? { process: f.process } : { streamId: f.streamId }),
          ...(f.type === "websocket-message" ? { messageType: f.messageType } : {}),
          data: Buffer.from(f.payload).toString("base64"),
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
  const [parent, child] = [
    connSock("parent", "attempt", sent.parent),
    connSock("child", "attempt", sent.child),
  ];
  if (opts.actor !== undefined) hub.allow("attempt", 1, "parent", "child", opts.actor || undefined);
  if (opts.p) hub.open(parent);
  if (opts.c) hub.open(child);
  const msg = (s: WS, p: Record<string, unknown>) => hub.message(s, JSON.stringify(p));
  return {
    hub,
    parent,
    child,
    sent,
    phases,
    msg,
    setNow: (v: number) => {
      now = v;
    },
    helloP: (src = false, s = parent) =>
      msg(s, {
        type: "hello",
        role: "parent",
        channels: src ? [{ name: "source", kind: "source" }] : [],
      }),
    helloC: (
      channels: Array<{ name: string; kind: string; target?: string }> = [],
      extra: Record<string, unknown> = {},
      s = child,
    ) => msg(s, { type: "hello", role: "child", channels, ...extra }),
    status: (s: WS, phase: string, error?: string) =>
      msg(s, { type: "status", phase, ...(error ? { error } : {}) }),
    proc: (s: WS, process: string, processState: string, extra: Record<string, unknown> = {}) =>
      msg(s, { type: "process-state", process, processState, ...extra }),
    out: (s: WS, process: string, text: string) =>
      msg(s, { type: "process-output", process, data: b64(text) }),
    term: (c: number, rev: number, busy = c, cmd = 0) =>
      msg(child, {
        type: "terminal-state",
        terminalCount: c,
        terminalBusy: busy,
        terminalRevision: rev,
        commandCount: cmd,
      }),
    replyHTTP: (
      s: WS,
      streamId: unknown,
      code = 200,
      extra: Record<string, unknown> = {},
      end = true,
    ) => {
      msg(s, { type: "http-response", streamId, status: code, ...extra });
      if (end) msg(s, { type: "stream-end", streamId });
    },
    replyOp: (s: WS, operationId: unknown, action?: unknown, extra: Record<string, unknown> = {}) =>
      msg(s, { type: "operation-response", operationId, ...(action ? { action } : {}), ...extra }),
    lastId: (role: "parent" | "child" = "child") =>
      sent[role].findLast((v) => v.type === "http-request")?.streamId,
  };
}

test("connector authorization, lifecycle, superseding, and status error handling", async () => {
  const { hub } = createHub({ actor: "actor-1" });
  const mkReq = (ov: Record<string, string | null> = {}) => {
    const h = new Headers({
      authorization: "Bearer tok-parent",
      "x-kabiro-connector-role": "parent",
      "x-kabiro-runtime-attempt": "attempt",
      "x-kabiro-runtime-generation": "1",
      "x-kabiro-runtime-actor-uid": "actor-1",
    });
    for (const [k, v] of Object.entries(ov))
      if (v === null) h.delete(k);
      else h.set(k, v);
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

  const events: Array<[string, string]> = [];
  const f = createHub({ actor: "actor-1" });
  f.hub.onConnectivityChange((id, ev) => events.push([id, ev]));
  f.hub.open(f.parent);
  f.helloP(true);
  expect([f.hub.sourceConnected("attempt"), f.hub.ready("attempt")]).toEqual([true, false]);
  f.hub.open(f.child);
  f.helloC([{ name: "app", kind: "app", target: "http://127.0.0.1:3000" }]);
  expect([f.hub.ready("attempt"), f.hub.appChannels("attempt")]).toEqual([true, ["app"]]);
  await Bun.sleep(10);
  expect(events).toEqual([
    ["attempt", "source-ready"],
    ["attempt", "connected"],
    ["attempt", "ready"],
  ]);
  f.status(f.parent, "failed", "setup failed");
  expect([f.hub.sourceConnected("attempt"), f.hub.ready("attempt")]).toEqual([true, false]);
  let closedOld = 0;
  f.hub.open(connSock("parent", "attempt", [], () => closedOld++));
  f.hub.open(connSock("parent", "attempt"));
  expect(closedOld).toBe(1);
  f.hub.revoke("attempt");

  const errSpy = spyOn(console, "error").mockImplementation(() => {});
  let calls = 0;
  const fe = createHub({
    p: true,
    c: true,
    actor: "a1",
    onStatus: async () => {
      calls++;
      throw new Error("db unavailable");
    },
  });
  try {
    fe.helloP();
    fe.helloC();
    await Bun.sleep(30);
    expect([calls, errSpy.mock.calls.length]).toEqual([1, 1]);
  } finally {
    errSpy.mockRestore();
    fe.hub.revoke("attempt");
  }
});

test("process snapshots, output truncation, SSE deltas, and onAppRunning", async () => {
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
  expect(
    f.hub.processes("attempt").find((p) => p.name === "setup")?.output.length,
  ).toBeLessThanOrEqual(32 << 10);

  const sse = f.hub.processEvents.subscribe("attempt", "tok-1", new AbortController().signal);
  const reader = sse.body?.getReader();
  if (!reader) throw new Error("Missing SSE body");
  expect(dec((await reader.read()).value)).toContain("event: snapshot");
  f.out(f.child, "app", "listening on :3000\n");
  const d1 = dec((await reader.read()).value);
  expect([
    d1.includes('"outputAppend":"listening on :3000\\n"'),
    d1.includes('"name":"setup"'),
  ]).toEqual([true, false]);
  f.out(f.parent, "setup", "tail-line\n");
  const d2 = dec((await reader.read()).value);
  expect([d2.includes('"outputAppend":"tail-line\\n"'), d2.length < 256]).toEqual([true, true]);
  f.proc(f.child, "app", "stopped", { exitCode: 0 });
  const d3 = dec((await reader.read()).value);
  expect([
    d3.includes('"state":"stopped"'),
    d3.includes('"exitCode":0'),
    d3.includes("listening"),
  ]).toEqual([true, true, false]);
  f.hub.revokeAccess("tok-1");
  expect((await reader.read()).done).toBe(true);
  f.hub.revoke("attempt");
});

test("HTTP binary streaming, cookie scoping, abort, Browser App sockets, operations, and idle bounds", async () => {
  const f = createHub({ p: true, c: true, actor: "a1" });
  f.helloP(true);
  f.helloC([{ name: "app", kind: "app", target: "http://127.0.0.1:3000" }], {
    terminalCount: 0,
    terminalBusy: 0,
    terminalRevision: 1,
    commandCount: 0,
  });

  const srcP = f.hub.request(
    "attempt",
    "source",
    R("http://source/v1/stat", { method: "POST", body: "{}" }),
    "/v1/stat",
  );
  await Bun.sleep(1);
  const srcId = f.lastId("parent");
  f.replyHTTP(f.parent, srcId, 200, { headers: { "content-type": "application/json" } }, false);
  f.hub.message(
    f.parent,
    new Uint8Array([
      0x01,
      String(srcId).length,
      ...Buffer.from(String(srcId)),
      ...Buffer.from('{"ok":true}'),
    ]),
  );
  f.msg(f.parent, { type: "stream-end", streamId: srcId });
  expect(await (await srcP).json()).toEqual({ ok: true });

  const appP = f.hub.request(
    "attempt",
    "app",
    R(`https://kabiro.test/runtime/${AID}/app/login`),
    "/login",
    "acc-1",
  );
  f.replyHTTP(f.child, f.lastId("child"), 200, {
    cookies: ["session=ok; Path=/; HttpOnly", "kabiro_runtime_access=evil; Path=/"],
  });
  expect((await appP).headers.getSetCookie()).toEqual([
    `session=ok; HttpOnly; Path=/runtime/${AID}/app; SameSite=None; Secure; Partitioned`,
  ]);

  const ac = new AbortController();
  const abortP = f.hub.request(
    "attempt",
    "app",
    R("http://app/slow", { signal: ac.signal }),
    "/slow",
  );
  ac.abort();
  await expect(abortP).rejects.toThrow("cancelled");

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
  const hdr = new Uint8Array([0x01, String(bundleId).length, ...Buffer.from(String(bundleId))]);
  const chunkFrame = new Uint8Array(hdr.byteLength + (64 << 10));
  chunkFrame.set(hdr, 0);
  chunkFrame.fill(0x61, hdr.byteLength);
  for (let i = 0; i < 32; i++) f.hub.message(f.child, chunkFrame);
  f.msg(f.child, { type: "stream-end", streamId: bundleId });
  expect((await (await bundleP).arrayBuffer()).byteLength).toBe(2 << 20);

  const bHttp = f.hub.requestBrowserApp(
    "attempt",
    "app",
    R("https://app.test/api", {
      headers: { authorization: "Bearer isolated-app", "x-kabiro-drop": "1" },
    }),
    "/api",
  );
  const sentHttp = f.sent.child.at(-1);
  expect([sentHttp?.appAuthorization, sentHttp?.headers?.["x-kabiro-drop"]]).toEqual([
    "Bearer isolated-app",
    undefined,
  ]);
  f.replyHTTP(f.child, sentHttp?.streamId, 200);
  expect((await bHttp).status).toBe(200);

  const openP = f.hub.openBrowserAppSocket(
    "attempt",
    "app",
    R("https://app.test/ws", { headers: { "sec-websocket-protocol": "chat" } }),
    "/ws",
  );
  const sid = String(f.sent.child.at(-1)?.streamId);
  f.msg(f.child, { type: "websocket-ready", streamId: sid, protocol: "chat" });
  const sock = await openP;
  await sock.send(1, Buffer.from("ping"));
  expect(f.sent.child.at(-1)).toMatchObject({ type: "websocket-message", data: b64("ping") });
  f.hub.message(f.child, encodeBinaryWebSocketMessage(sid, 1, Buffer.from("pong")));
  const reader = sock.messages.getReader();
  expect(dec((await reader.read()).value?.data)).toBe("pong");
  sock.close();

  const p1 = f.hub.parentOperation("attempt", { operationId: "op-1", action: "git-push" });
  expect(f.hub.parentOperation("attempt", { operationId: "op-1", action: "git-push" })).toBe(p1);
  await expect(
    f.hub.parentOperation("attempt", { operationId: "op-1", action: "different" }),
  ).rejects.toThrow("conflicting");
  f.replyOp(f.parent, "op-1", "git-push", { commitSha: "abc", remoteSha: "def", data: "ok" });
  expect(await p1).toEqual({ commitSHA: "abc", remoteSHA: "def", data: "ok" });

  const cErr = f.hub.childRequest("attempt", { operationId: "cop-1", action: "exec" });
  f.replyOp(f.child, "cop-1", undefined, { error: "failed" });
  await expect(cErr).rejects.toThrow("failed");

  expect(f.hub.isIdle("attempt", 10_000, 5_000)).toBe(false);
  f.setNow(6_000);
  expect(f.hub.isIdle("attempt", 10_000, 5_000)).toBe(true);
  f.setNow(20_000);
  expect(f.hub.isIdle("attempt", 10_000, 5_000)).toBe(false);
  f.term(0, 1, 0, 0);
  expect(f.hub.isIdle("attempt", 10_000, 5_000)).toBe(true);
  const rx: string[] = [];
  const bs = browserSock("terminal", { accessToken: "t1" }, rx);
  f.hub.open(bs);
  f.hub.message(bs, "ls\n");
  f.msg(f.child, { type: "websocket-ready", streamId: String(f.sent.child.at(-1)?.streamId) });
  expect([rx[0]?.includes("terminal-ready"), f.hub.attended("attempt")]).toEqual([true, true]);
  f.hub.close(bs);
  expect([f.hub.attended("attempt"), f.hub.use("attempt")]).toEqual([false, true]);
  f.hub.stop("attempt");
  f.hub.revoke("attempt");
});

test("header, cookie, and binary frame helpers preserve security boundaries", () => {
  expect(
    safeRuntimeHeaders(
      new Headers({ authorization: "Bearer secret", cookie: "a=1", "x-app": "ok" }),
    ),
  ).toEqual({ "x-app": "ok" });
  const req = R(`https://${AHEX}-app.runtime.kabiro.test/runtime/${AID}/app/page`, {
    headers: {
      origin: `https://${AHEX}-app.runtime.kabiro.test`,
      cookie: "kabiro_runtime_access=secret; app_sid=123",
      "sec-websocket-protocol": "graphql-ws, fallback",
    },
  });
  const ctx = appRuntimeSocketContext(req, "/page", true);
  expect([
    ctx.protocol,
    ctx.headers["cookie"],
    ctx.headers["x-forwarded-prefix"],
    ctx.headers["origin"],
  ]).toEqual(["graphql-ws", "app_sid=123", "", `https://${AHEX}-app.runtime.kabiro.test`]);

  const h = new Headers();
  h.append("set-cookie", "a=1; Domain=evil.test; Path=/x");
  h.append("set-cookie", "__Host-kabiro_session=drop; Path=/");
  expect(
    scopeAppCookies(
      new Response(null, { headers: h }),
      `/runtime/${AID}/app`,
    ).headers.getSetCookie(),
  ).toEqual([`a=1; Path=/runtime/${AID}/app; SameSite=None; Secure; Partitioned`]);
  expect([
    decodeBinaryFrame(encodeBinaryWebSocketMessage("s1", 2, Uint8Array.from([1, 2, 3]))),
    decodeBinaryFrame(Uint8Array.from([0x04, 3, 97, 112, 112, 104, 105])),
    decodeBinaryFrame(new Uint8Array([0x01])),
    new RuntimeProcessEvents(() => [] as RuntimeProcessSnapshot[]).hasView("x"),
  ]).toEqual([
    {
      type: "websocket-message",
      streamId: "s1",
      messageType: 2,
      payload: Uint8Array.from([1, 2, 3]),
    },
    { type: "process-output", process: "app", payload: Uint8Array.from([104, 105]) },
    null,
    false,
  ]);
});
