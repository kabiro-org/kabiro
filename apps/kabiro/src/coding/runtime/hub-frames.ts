import { validateLocalAppPath } from "#runtime-kubernetes/frame-transport";
import { kabiroRequestURL } from "../../platform/server/http";

export { RuntimeParentOperationError } from "#domain/runtime";

export type RuntimeProcessSnapshot = {
  name: string;
  label?: string;
  state: "starting" | "running" | "stopping" | "stopped" | "failed";
  output: string;
  startedAt?: string;
  exitCode?: number;
};

type ProcessSub = { attemptID: string; accessToken: string; changed(): void; close(): void };

const enc = new TextEncoder();
const dec = new TextDecoder();

export class RuntimeProcessEvents {
  readonly #subs = new Set<ProcessSub>();
  constructor(private readonly read: (attemptID: string) => RuntimeProcessSnapshot[]) {}

  subscribe(attemptID: string, accessToken: string, signal: AbortSignal) {
    if (
      this.#subs.size >= 128 ||
      [...this.#subs].filter((e) => e.attemptID === attemptID).length >= 8
    )
      throw new Error("Process event subscription limit reached");
    let sub: ProcessSub | undefined;
    let dirty = true;
    let ended = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let keepalive: ReturnType<typeof setInterval> | undefined;
    let ctrl: ReadableStreamDefaultController<Uint8Array>;
    const send = () => {
      timer = undefined;
      if (ended || !dirty || (ctrl.desiredSize ?? 0) <= 0) return;
      dirty = false;
      const payload = JSON.stringify({ processes: this.read(attemptID).slice(0, 16) });
      ctrl.enqueue(enc.encode(`event: snapshot\ndata: ${payload}\n\n`));
    };
    const cleanup = () => {
      ended = true;
      clearTimeout(timer);
      clearInterval(keepalive);
      signal.removeEventListener("abort", close);
      if (sub) this.#subs.delete(sub);
    };
    const close = () => {
      if (ended) return;
      cleanup();
      ctrl.close();
    };
    const body = new ReadableStream<Uint8Array>({
      start: (target) => {
        ctrl = target;
        sub = {
          attemptID,
          accessToken,
          close,
          changed: () => {
            dirty = true;
            if (!timer && !ended) timer = setTimeout(send, 50);
          },
        };
        this.#subs.add(sub);
        signal.addEventListener("abort", close, { once: true });
        if (signal.aborted) return close();
        send();
        keepalive = setInterval(() => {
          if (!ended && (ctrl.desiredSize ?? 0) > 0) ctrl.enqueue(enc.encode(": keepalive\n\n"));
        }, 30_000);
        keepalive.unref();
      },
      pull: send,
      cancel: cleanup,
    });
    return new Response(body, {
      headers: {
        "content-type": "text/event-stream",
        "cache-control": "no-store",
        "x-accel-buffering": "no",
      },
    });
  }
  changed = (id: string) => {
    for (const s of this.#subs) if (s.attemptID === id) s.changed();
  };
  hasView = (id: string) => [...this.#subs].some((s) => s.attemptID === id);
  closeAttempt = (id: string) => {
    for (const s of this.#subs) if (s.attemptID === id) s.close();
  };
  revokeAccess = (tok: string) => {
    for (const s of this.#subs) if (s.accessToken === tok) s.close();
  };
}

export const HUB_PROTOCOL = "kabiro-runtime-connector-v1";
export const MAX_BROWSER_SOCKET_FRAME_BYTES = 64 << 10;
export const MAX_BROWSER_SOCKET_QUEUE_BYTES = 1 << 20;

export type BinaryConnectorFrame =
  | { readonly type: "stream-data"; readonly streamId: string; readonly payload: Uint8Array }
  | {
      readonly type: "websocket-message";
      readonly streamId: string;
      readonly messageType: 1 | 2;
      readonly payload: Uint8Array;
    };

export function encodeBinaryWebSocketMessage(
  streamId: string,
  messageType: 1 | 2,
  payload: Uint8Array,
) {
  const id = enc.encode(streamId);
  if (!id.byteLength || id.byteLength > 255) throw new Error("Invalid binary stream ID");
  const frame = new Uint8Array(3 + id.byteLength + payload.byteLength);
  frame.set([0x02, messageType === 2 ? 1 : 0, id.byteLength]);
  frame.set(id, 3);
  frame.set(payload, 3 + id.byteLength);
  return frame;
}

export function decodeBinaryFrame(raw: Uint8Array): BinaryConnectorFrame | null {
  if (raw.byteLength < 2) return null;
  if (raw[0] === 0x01) {
    const n = raw[1] ?? 0;
    return n > 0 && 2 + n <= raw.byteLength
      ? {
          type: "stream-data",
          streamId: dec.decode(raw.subarray(2, 2 + n)),
          payload: raw.subarray(2 + n),
        }
      : null;
  }
  if (raw[0] === 0x02 && raw.byteLength >= 3) {
    const [flags, n] = [raw[1], raw[2] ?? 0];
    return (flags === 0 || flags === 1) && n > 0 && 3 + n <= raw.byteLength
      ? {
          type: "websocket-message",
          streamId: dec.decode(raw.subarray(3, 3 + n)),
          messageType: flags === 1 ? 2 : 1,
          payload: raw.subarray(3 + n),
        }
      : null;
  }
  return null;
}

export type RuntimeSocketData =
  | {
      readonly kind: "connector";
      readonly role: "parent" | "child";
      readonly attemptID: string;
      readonly generation: number;
    }
  | {
      readonly kind: "browser";
      readonly attemptID: string;
      readonly channel: string;
      readonly path: string;
      readonly accessToken?: string;
      readonly headers?: Record<string, string>;
      readonly protocol?: string;
    };

export type ConnectorMessage = {
  type: string;
  role?: string;
  phase?: string;
  process?: string;
  processLabel?: string;
  processState?: string;
  startedAt?: string;
  exitCode?: number;
  terminalCount?: number;
  terminalBusy?: number;
  terminalRevision?: number;
  commandCount?: number;
  channels?: Array<{ name?: string; kind?: string; target?: string }>;
  error?: string;
  streamId?: string;
  status?: number;
  headers?: Record<string, string>;
  cookies?: string[];
  data?: string;
  messageType?: number;
  protocol?: string;
  operationId?: string;
  action?: string;
  commitSha?: string;
  remoteSha?: string;
};

export type ParentOperationResult = { commitSHA?: string; remoteSHA?: string; data?: string };
export type BrowserAppIdentity = { actorUID: string; generation: number; target: string };
export type BrowserAppFrame = { messageType: 1 | 2; data: Uint8Array };
export type ConnectorAuthority = {
  parentHash: string;
  childHash: string;
  generation: number;
  actorUID?: string;
};

export function createControlledStream<T>(cancel: () => void, strategy: QueuingStrategy<T>) {
  let controller: ReadableStreamDefaultController<T> | undefined;
  const stream = new ReadableStream<T>(
    {
      start: (v) => {
        controller = v;
      },
      cancel,
    },
    strategy,
  );
  if (!controller) throw new Error("ReadableStream controller was not initialized");
  return { stream, controller };
}

const BAD_HEADER_VALUE = /[^\t\x20-\x7e\x80-\xff]/;
const COOKIE_NAME = /^[A-Za-z0-9._~-]+$/;
const WS_PROTO = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,128}$/;
const SCOPED_APP_PATH =
  /^\/runtime\/([a-f0-9-]{36})\/(app|preview\/app(?:-[a-z][a-z0-9-]{0,26})?)$/;
const PROTECTED_COOKIE =
  /^(?:__Host-|__Secure-)?(?:kabiro[._-]|better-auth[._-]|theia-connection-token)/i;
const STRIPPED_RUNTIME_HEADERS = new Set(
  "authorization cookie connection host origin proxy-authorization sec-websocket-key sec-websocket-version sec-websocket-protocol sec-websocket-extensions upgrade x-forwarded-host x-forwarded-proto x-forwarded-prefix forwarded".split(
    " ",
  ),
);
const withHeaders = (r: Response, headers: Headers) =>
  new Response(r.body, { status: r.status, statusText: r.statusText, headers });

export function browserAppRequestHeaders(input: Headers) {
  const conn = new Set(
    input
      .get("connection")
      ?.split(",")
      .map((n) => n.trim().toLowerCase()),
  );
  const headers: Record<string, string> = {};
  let appAuthorization: string | undefined;
  let [count, bytes] = [0, 0];
  for (const [name, value] of input) {
    if (
      conn.has(name) ||
      /^(?:host|content-length|connection|keep-alive|te|trailer|transfer-encoding|upgrade|forwarded|via|x-real-ip)$/.test(
        name,
      ) ||
      /^(?:proxy-|x-forwarded-|x-kabiro-|ate-|sec-websocket-|x-original-|x-rewrite-)/.test(name)
    )
      continue;
    bytes += Buffer.byteLength(name) + Buffer.byteLength(value);
    if (++count > 128 || bytes > 64 << 10 || BAD_HEADER_VALUE.test(value))
      throw new Error("Invalid Browser App request headers");
    if (name === "authorization") {
      if (Buffer.byteLength(value) > 16 << 10 || /[^\x20-\x7e\x80-\xff]/.test(value))
        throw new Error("Invalid Browser App authorization");
      appAuthorization = value;
    } else headers[name] = value;
  }
  return { headers, ...(appAuthorization ? { appAuthorization } : {}) };
}

export function runtimeResponseHeaders(message: ConnectorMessage) {
  const headers = new Headers(message.headers);
  if (message.cookies === undefined) return headers;
  if (!Array.isArray(message.cookies) || message.cookies.length > 128)
    throw new Error("Invalid runtime response cookies");
  headers.delete("set-cookie");
  let bytes = 0;
  for (const c of message.cookies) {
    if (typeof c !== "string" || !c || c.length > 64 << 10 || BAD_HEADER_VALUE.test(c))
      throw new Error("Invalid runtime response cookies");
    bytes += Buffer.byteLength(c);
    if (bytes > 64 << 10) throw new Error("Invalid runtime response cookies");
    headers.append("set-cookie", c);
  }
  return headers;
}

export const isAppProcessName = (value: string | undefined): value is string =>
  value === "app" || /^app-[a-z][a-z0-9-]{0,26}$/.test(value ?? "");

export function safeRuntimeHeaders(headers: Headers) {
  const result: Record<string, string> = {};
  for (const [k, v] of headers) if (!STRIPPED_RUNTIME_HEADERS.has(k.toLowerCase())) result[k] = v;
  return result;
}

function isSameAttemptAppOrigin(originHeader: string, targetURL: URL, attemptID: string) {
  if (originHeader === targetURL.origin) return targetURL.origin;
  let c: URL;
  try {
    c = new URL(originHeader);
  } catch {
    return undefined;
  }
  if (c.origin !== originHeader || c.protocol !== targetURL.protocol || c.port !== targetURL.port)
    return undefined;
  const [tDot, cDot] = [targetURL.hostname.indexOf("."), c.hostname.indexOf(".")];
  const tSuffix = tDot > 0 ? targetURL.hostname.slice(tDot) : "";
  if (cDot <= 0 || !tSuffix.startsWith(".runtime.") || tSuffix !== c.hostname.slice(cDot))
    return undefined;
  const label = new RegExp(`^${attemptID.replaceAll("-", "")}(?:-app|app-[a-z][a-z0-9-]{0,26})$`);
  return label.test(targetURL.hostname.slice(0, tDot)) && label.test(c.hostname.slice(0, cDot))
    ? c.origin
    : undefined;
}

export function appRuntimeHeaders(request: Request, path: string, originScoped = false) {
  const headers = safeRuntimeHeaders(request.headers);
  const url = kabiroRequestURL(request, process.env["KABIRO_BASE_URL"]);
  const prefix = url.pathname.slice(0, url.pathname.length - new URL(path, url).pathname.length);
  if (!url.pathname.startsWith("/runtime/")) return headers;
  const match = prefix.match(SCOPED_APP_PATH);
  if (!match?.[1]) throw new Error("App runtime path is not scoped");
  headers["x-forwarded-host"] = url.host;
  headers["x-forwarded-proto"] = url.protocol.slice(0, -1);
  headers["x-forwarded-prefix"] = originScoped ? "" : prefix;
  const originHeader = request.headers.get("origin");
  const allowedOrigin = originHeader
    ? isSameAttemptAppOrigin(originHeader, url, match[1])
    : undefined;
  if (allowedOrigin) headers["origin"] = allowedOrigin;
  const cookies = request.headers
    .get("cookie")
    ?.split(";")
    .map((v) => v.trim())
    .filter((v) => {
      const name = v.slice(0, v.indexOf("="));
      return COOKIE_NAME.test(name) && !PROTECTED_COOKIE.test(name);
    });
  if (cookies?.length) headers["cookie"] = cookies.join("; ");
  return headers;
}

export function appRuntimeSocketContext(request: Request, path: string, originScoped = false) {
  const protocol = request.headers.get("sec-websocket-protocol")?.split(",")[0]?.trim();
  return {
    headers: appRuntimeHeaders(request, path, originScoped),
    ...(protocol && WS_PROTO.test(protocol) ? { protocol } : {}),
  };
}

export function theiaConnectionToken(headers: Headers) {
  const tok = headers
    .get("cookie")
    ?.split(";")
    .map((p) => p.trim())
    .find((p) => p.startsWith("theia-connection-token="))
    ?.slice(23);
  return tok && tok.length <= 256 && COOKIE_NAME.test(tok) ? tok : undefined;
}

export function scopeAppCookies(response: Response, path: string, originScoped = false) {
  if (!SCOPED_APP_PATH.test(path)) throw new Error("App cookie path is not scoped");
  const headers = new Headers(response.headers);
  const cookies = headers.getSetCookie().flatMap((v) => v.split(/,(?=\s*[A-Za-z0-9._~-]+=)/));
  headers.delete("set-cookie");
  for (const cookie of cookies) {
    const [pair, ...attrs] = cookie.split(";").map((v) => v.trim());
    if (!pair) continue;
    const name = pair.slice(0, pair.indexOf("="));
    if (!COOKIE_NAME.test(name) || /^__Host-/i.test(name) || PROTECTED_COOKIE.test(name)) continue;
    const safe = attrs.filter(
      (v) => !/^(?:domain|path|samesite|secure|partitioned)(?:\s*=|$)/i.test(v),
    );
    headers.append(
      "set-cookie",
      [
        pair,
        ...safe,
        `Path=${originScoped ? "/" : path}`,
        "SameSite=None",
        "Secure",
        "Partitioned",
      ].join("; "),
    );
  }
  return withHeaders(response, headers);
}

export function scopeTheiaConnectionCookie(response: Response, runtimePath: string) {
  const tok = response.headers
    .get("set-cookie")
    ?.match(/(?:^|,\s*)theia-connection-token=([^;]+)/)?.[1];
  if (!tok || !/^[A-Za-z0-9._~-]{1,256}$/.test(tok)) return response;
  const headers = new Headers(response.headers);
  headers.set(
    "set-cookie",
    `theia-connection-token=${tok}; Path=${runtimePath}; HttpOnly; SameSite=None; Secure; Partitioned`,
  );
  return withHeaders(response, headers);
}

export const validateBrowserAppSocketPath = (path: string) =>
  validateLocalAppPath(path, "Browser App WebSocket path is invalid");

export function parseBrowserAppSocketProtocol(headers: Headers): string {
  const protocols = headers.get("sec-websocket-protocol")?.split(",") ?? [];
  if (protocols.length > 16 || protocols.some((v) => !WS_PROTO.test(v.trim())))
    throw new Error("Browser App WebSocket protocol is invalid");
  return protocols[0]?.trim() ?? "";
}
