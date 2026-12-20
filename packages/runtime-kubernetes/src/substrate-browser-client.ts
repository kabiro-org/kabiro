import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import {
  decodeBinarySocketFrame,
  decodeStrictBase64,
  encodeBinarySocketFrame,
  encodeBinaryStreamFrame,
  validateLocalAppPath,
} from "./frame-transport";
import { routerURLSchema } from "./substrate-control";
import { substrateDigestImageSchema } from "./substrate-project-template";

const MAX_FRAME = 4 << 20;
const PROTOCOL = "kabiro-native-browser-v1";
const FORWARDABLE = new Set(["app-request", "app-socket-open"]);
const CONNECT_RETRY_DELAYS_MS = [50, 100, 200, 500] as const;
const BIN_APP_DATA = 0x02;
const BIN_APP_SOCKET = 0x03;
const ID_ERR = "Native Browser binary stream ID is invalid";
const HTTP_HISTORY_SIZE = 64;
const HTTP_PAGE_SIZE = 8;
const HTTP_PAGE_MAX_BYTES = 24 << 10;
const ALLOWED_HTTP_METHODS = new Set(["GET", "HEAD", "OPTIONS", "POST", "PUT", "PATCH", "DELETE"]);
const HTTP_LIMITS_NOTICE =
  "Ephemeral proxied HTTP responses only. Attributes do not prove browser cookie acceptance, an exhaustive write audit or traffic outside this browser. Omitted cookies and truncated history are unknown.";

export class SubstrateBrowserOperationError extends Error {
  constructor(
    readonly action: string,
    message: string,
  ) {
    super(message);
  }
}
class RetryableBrowserConnectError extends Error {}

const NativeWebSocket = WebSocket as typeof WebSocket & {
  new (url: string | URL, options: Bun.WebSocketOptions): Bun.WebSocket;
};

interface BrowserFrame {
  type: string;
  id?: string;
  app?: string;
  method?: string;
  path?: string;
  headers?: Record<string, string[]>;
  data?: string;
  messageType?: 1 | 2;
  protocol?: string;
  error?: string;
}

export interface BrowserCookieAttributes {
  name: string;
  path: string;
  domain: string;
  httpOnly: boolean;
  secure: boolean;
  sameSite: string;
  partitioned: boolean;
  maxAge: number;
  expiresAt?: string;
  valid: boolean;
  unparsedAttributes: boolean;
}

export interface BrowserCORSAttributes {
  appAllowOrigin: string;
  browserAllowOrigin: string;
  allowCredentials: string;
  varyOrigin: boolean;
  allowOriginHeaders: number;
  browserOriginHeaders: number;
  credentialHeaders: number;
}

interface BrowserHttpObservation {
  sequence: number;
  observedAt: string;
  app: string;
  method: string;
  path: string;
  requestOrigin: string;
  status: number;
  cors: BrowserCORSAttributes;
  cookies: BrowserCookieAttributes[];
  omittedCookieHeaders: number;
}

export interface BrowserHttpObservationPage {
  observations: BrowserHttpObservation[];
  nextAfter: number;
  historyTruncated: boolean;
  more: boolean;
  limits: string;
}

export const substrateBrowserInstallationSchema = z.strictObject({
  image: substrateDigestImageSchema,
  routerURL: routerURLSchema,
  caFile: z.string().startsWith("/"),
  credentialFile: z.string().startsWith("/"),
});
export type SubstrateBrowserInstallation = z.infer<typeof substrateBrowserInstallationSchema>;

export const substrateBrowserConfigSchema = z.strictObject({
  routerURL: routerURLSchema,
  caFile: z.string().startsWith("/"),
  credentialFile: z.string().startsWith("/"),
  atespace: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
  actorName: z.string().regex(/^browser-[a-f0-9]{32}$/),
  actorUID: z.uuid(),
  runtimeAttemptId: z.uuid(),
  generation: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  scope: z.strictObject({
    sessionId: z.uuid(),
    turnId: z.uuid(),
    agentSessionId: z.string().startsWith("ses").max(200),
    ownerId: z
      .string()
      .regex(/^(?:[a-f0-9]{64}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i),
  }),
  token: z.string().regex(/^[a-f0-9]{64}$/),
  apps: z
    .array(z.string().regex(/^[a-z][a-z0-9-]{0,31}$/))
    .min(1)
    .max(8),
});

export type SubstrateBrowserConfiguration = z.infer<typeof substrateBrowserConfigSchema>;
export type SubstrateBrowserOperation = {
  operationId: string;
  action: string;
  runtimeAttemptId: string;
  generation: number;
  data: string;
};
type SubstrateBrowserAppSocket = {
  protocol: string;
  messages: ReadableStream<{ messageType: 1 | 2; data: Uint8Array }>;
  send(messageType: 1 | 2, data: Uint8Array): Promise<void>;
  close(): void;
};
export type SubstrateBrowserRelay = {
  requestApp(app: string, request: Request, path: string): Promise<Response>;
  openAppSocket(app: string, request: Request, path: string): Promise<SubstrateBrowserAppSocket>;
};

const toHeaders = (raw?: Record<string, string[]>) => {
  const headers = new Headers();
  for (const [k, vals] of Object.entries(raw ?? {})) for (const v of vals) headers.append(k, v);
  return headers;
};

const responseHeaders = (res: Response) => {
  const out: Record<string, string[]> = {};
  for (const [k, v] of res.headers) if (k !== "set-cookie") out[k] = [v];
  const cookies = res.headers.getSetCookie();
  if (cookies.length) out["set-cookie"] = cookies;
  return out;
};

const boundedHttpPath = (raw: string) => {
  const path = raw.split(/[?#]/, 1)[0] ?? "";
  if (!path) return "/";
  return path.length > 512 || !path.startsWith("/") || /[\r\n\0]/.test(path)
    ? "[omitted invalid or oversized path]"
    : path;
};

const normalizeOrigin = (raw: string) => {
  try {
    const u = new URL(raw);
    if (
      u.protocol !== "http:" ||
      u.username ||
      u.password ||
      u.search ||
      u.hash ||
      u.pathname !== "/"
    )
      return null;
    if (raw.endsWith("/")) return null;
    return `${u.protocol}//${u.host.toLowerCase()}`;
  } catch {
    return null;
  }
};

const COOKIE_TOKEN_SEPARATORS = new Set('()<>@,;:\\"/[]?={}'.split(""));

function isCookieTokenName(name: string): boolean {
  if (!name || name.length > 128) return false;
  for (let i = 0; i < name.length; i++) {
    const code = name.charCodeAt(i);
    if (code <= 0x20 || code >= 0x7f || COOKIE_TOKEN_SEPARATORS.has(name[i] ?? "")) return false;
  }
  return true;
}

function applyCookieAttribute(
  attrs: BrowserCookieAttributes,
  segment: string,
  allowedHosts: ReadonlySet<string>,
) {
  const trimmed = segment.trim();
  if (!trimmed) return;
  const sep = trimmed.indexOf("=");
  const key = (sep === -1 ? trimmed : trimmed.slice(0, sep)).trim().toLowerCase();
  const val = sep === -1 ? "" : trimmed.slice(sep + 1).trim();
  switch (key) {
    case "httponly":
      attrs.httpOnly = true;
      return;
    case "secure":
      attrs.secure = true;
      return;
    case "partitioned":
      attrs.partitioned = true;
      return;
    case "path":
      attrs.path = val ? boundedHttpPath(val) : "";
      return;
    case "domain": {
      const bare = val.replace(/^\./, "").toLowerCase();
      attrs.domain = bare && allowedHosts.has(bare) ? val : "redacted-or-invalid";
      return;
    }
    case "samesite": {
      const lower = val.toLowerCase();
      attrs.sameSite =
        lower === "lax" || lower === "strict" || lower === "none" ? lower : "default-or-invalid";
      return;
    }
    case "max-age": {
      const parsed = /^-?\d+$/.test(val) ? Number(val) : Number.NaN;
      if (Number.isFinite(parsed)) attrs.maxAge = parsed;
      else attrs.unparsedAttributes = true;
      return;
    }
    case "expires": {
      const ts = Date.parse(val);
      if (Number.isFinite(ts))
        attrs.expiresAt = new Date(ts).toISOString().replace(/\.\d{3}Z$/, "Z");
      else attrs.unparsedAttributes = true;
      return;
    }
    default:
      attrs.unparsedAttributes = true;
  }
}

function parseCookieAttributes(
  raw: string,
  allowedHosts: ReadonlySet<string>,
): BrowserCookieAttributes | null {
  if (raw.length > 4096) return null;
  const parts = raw.split(";");
  const pair = parts[0] ?? "";
  const eq = pair.indexOf("=");
  if (eq <= 0) return null;
  const name = pair.slice(0, eq).trim();
  if (!isCookieTokenName(name)) return null;
  const attrs: BrowserCookieAttributes = {
    name,
    path: "",
    domain: "host-only",
    httpOnly: false,
    secure: false,
    sameSite: "unspecified",
    partitioned: false,
    maxAge: 0,
    valid: true,
    unparsedAttributes: false,
  };
  for (const segment of parts.slice(1)) applyCookieAttribute(attrs, segment, allowedHosts);
  return attrs;
}

const splitHeaderValues = (raw: string | null) => (raw ? raw.split(",").map((s) => s.trim()) : []);

const classifyAllowCredentials = (parts: readonly string[]) => {
  if (parts.length === 0) return "absent";
  if (parts.length > 1) return "multiple-or-invalid";
  return parts[0] === "true" ? "true" : "invalid";
};

export function createBrowserHttpObserver(apps: ReadonlyArray<{ name: string; target: string }>) {
  const allowedOrigins = new Set<string>();
  const targetToBrowserOrigin = new Map<string, string>();
  const allowedHosts = new Set<string>();
  for (const app of apps) {
    const browserOrigin = `http://${app.name}.kabiro.invalid`;
    allowedOrigins.add(browserOrigin);
    allowedHosts.add(`${app.name}.kabiro.invalid`);
    try {
      const target = new URL(app.target);
      const localOrigin = `${target.protocol}//${target.host.toLowerCase()}`;
      allowedOrigins.add(localOrigin);
      allowedHosts.add(target.hostname.toLowerCase());
      targetToBrowserOrigin.set(localOrigin, browserOrigin);
      if (target.hostname === "localhost" && target.port) {
        const loopback = `http://127.0.0.1:${target.port}`;
        allowedOrigins.add(loopback);
        allowedHosts.add("127.0.0.1");
        targetToBrowserOrigin.set(loopback, browserOrigin);
      }
    } catch {
      /* Invalid target skipped; boundary schema validates upstream. */
    }
  }
  const safeOrigin = (raw: string | null) => {
    if (!raw) return "absent";
    if (raw === "*" || raw === "null") return raw;
    const normalized = normalizeOrigin(raw);
    return normalized && allowedOrigins.has(normalized) ? normalized : "redacted-or-invalid";
  };

  function observeCors(
    rawReqOrigin: string | null,
    mappedBrowserOrigin: string | undefined,
    response: Response,
  ): BrowserCORSAttributes {
    const rawAllowOrigin = response.headers.get("access-control-allow-origin");
    const allowOriginParts = splitHeaderValues(rawAllowOrigin);
    const allowCredParts = splitHeaderValues(
      response.headers.get("access-control-allow-credentials"),
    );
    const appAllowOrigin =
      allowOriginParts.length > 1 ? "multiple-or-invalid" : safeOrigin(rawAllowOrigin);
    const rewritten =
      allowOriginParts.length === 1 &&
      Boolean(rawReqOrigin && rawAllowOrigin === rawReqOrigin && mappedBrowserOrigin);
    const varyOrigin = splitHeaderValues(response.headers.get("vary")).some(
      (v) => v.toLowerCase() === "origin",
    );
    return {
      appAllowOrigin,
      browserAllowOrigin: rewritten ? (mappedBrowserOrigin ?? appAllowOrigin) : appAllowOrigin,
      allowCredentials: classifyAllowCredentials(allowCredParts),
      varyOrigin,
      allowOriginHeaders: allowOriginParts.length,
      browserOriginHeaders: rewritten ? 1 : allowOriginParts.length,
      credentialHeaders: allowCredParts.length,
    };
  }

  let sequence = 0;
  const ring: BrowserHttpObservation[] = [];

  return {
    observe(app: string, request: Request, path: string, response: Response) {
      const rawReqOrigin = request.headers.get("origin");
      const reqOriginNorm = rawReqOrigin ? normalizeOrigin(rawReqOrigin) : null;
      const mappedBrowserOrigin = reqOriginNorm
        ? targetToBrowserOrigin.get(reqOriginNorm)
        : undefined;
      const rawCookies = response.headers.getSetCookie();
      const cookies: BrowserCookieAttributes[] = [];
      for (const raw of rawCookies.slice(0, 4)) {
        const parsed = parseCookieAttributes(raw, allowedHosts);
        if (parsed) cookies.push(parsed);
      }

      const record: BrowserHttpObservation = {
        sequence: ++sequence,
        observedAt: new Date().toISOString(),
        app,
        method: ALLOWED_HTTP_METHODS.has(request.method) ? request.method : "OTHER",
        path: boundedHttpPath(path),
        requestOrigin: mappedBrowserOrigin ?? safeOrigin(rawReqOrigin),
        status: response.status,
        cors: observeCors(rawReqOrigin, mappedBrowserOrigin, response),
        cookies,
        omittedCookieHeaders: rawCookies.length - cookies.length,
      };
      if (ring.length >= HTTP_HISTORY_SIZE) ring.shift();
      ring.push(record);
    },
    page(app: string, after: number): BrowserHttpObservationPage {
      const observations: BrowserHttpObservation[] = [];
      const historyTruncated = ring.length > 0 && (ring[0]?.sequence ?? 0) > after + 1;
      let total = 0;
      let more = false;
      let nextAfter = after;
      for (const record of ring) {
        if (record.sequence <= after || record.app !== app) continue;
        const size = Buffer.byteLength(JSON.stringify(record));
        if (observations.length === HTTP_PAGE_SIZE || total + size > HTTP_PAGE_MAX_BYTES) {
          more = true;
          break;
        }
        observations.push(record);
        total += size;
        nextAfter = record.sequence;
      }
      if (!more && sequence > nextAfter) nextAfter = sequence;
      return { observations, nextAfter, historyTruncated, more, limits: HTTP_LIMITS_NOTICE };
    },
  };
}

async function readBoundedStream<T>(
  stream: ReadableStream<T>,
  controller: AbortController,
  sizeOf: (chunk: T) => number,
  overflowMessage: string,
  onChunk: (chunk: T) => void,
  maxBytes = 16 << 20,
) {
  const reader = stream.getReader();
  const cancel = () => void reader.cancel().catch(() => {});
  controller.signal.addEventListener("abort", cancel, { once: true });
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      controller.signal.throwIfAborted();
      total += sizeOf(value);
      if (total > maxBytes) throw new Error(overflowMessage);
      onChunk(value);
    }
  } finally {
    controller.signal.removeEventListener("abort", cancel);
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export async function connectSubstrateBrowser(
  input: SubstrateBrowserConfiguration,
  relay: SubstrateBrowserRelay,
  signal?: AbortSignal,
) {
  const config = substrateBrowserConfigSchema.parse(input);
  signal?.throwIfAborted();
  const [ca, credential] = await Promise.all([
    readFile(config.caFile),
    readFile(config.credentialFile),
  ]);
  for (let attempt = 1; ; attempt++) {
    try {
      return await openNativeBrowserSocket(config, relay, ca, credential, signal);
    } catch (cause) {
      if (!(cause instanceof RetryableBrowserConnectError) || signal?.aborted) throw cause;
      if (attempt >= 5) throw new Error(cause.message);
      const retryMS = CONNECT_RETRY_DELAYS_MS[Math.min(attempt - 1, 3)] ?? 500;
      await delay(retryMS, undefined, { signal }).catch(() => {
        throw new Error("Native Browser request was cancelled; do not replay unknown operations");
      });
    }
  }
}

const operationResponseSchema = z.object({
  operationId: z.string(),
  action: z.string(),
  data: z.string().optional(),
  error: z.string().optional(),
});

async function openNativeBrowserSocket(
  config: SubstrateBrowserConfiguration,
  relay: SubstrateBrowserRelay,
  ca: Buffer,
  credential: Buffer,
  signal?: AbortSignal,
) {
  const authHeaders = {
    "ate-target-actor": `${config.atespace}/${config.actorName}`,
    Authorization: `Bearer ${config.token}`,
    "X-Kabiro-Actor-UID": config.actorUID,
    "X-Kabiro-Browser-Session": config.scope.sessionId,
  };
  const tls = {
    ca,
    cert: credential,
    key: credential,
    rejectUnauthorized: true,
    serverName: "atenet-router.ate-system.svc",
  };
  const httpBaseURL = config.routerURL.replace(/^ws(s?):/, "http$1:");
  const socket = new NativeWebSocket(new URL("/internal/kabiro-browser", config.routerURL), {
    protocols: [PROTOCOL],
    perMessageDeflate: false,
    headers: authHeaders,
    tls,
  });
  socket.binaryType = "arraybuffer";
  let confirmed = false;
  let closed = false;
  let retryable = true;
  const ready = Promise.withResolvers<void>();
  const sessionAbort = new AbortController();
  const active = new Map<string, AbortController>();
  const appSockets = new Map<
    string,
    { controller: AbortController; socket: SubstrateBrowserAppSocket; sending: Promise<void> }
  >();
  const end = (reason = "Native Browser connection ended; do not replay unknown operations") => {
    if (closed) return;
    closed = true;
    clearTimeout(connectTimer);
    signal?.removeEventListener("abort", aborted);
    sessionAbort.abort(new Error(reason));
    socket.terminate();
    ready.reject(
      retryable && !confirmed && !signal?.aborted
        ? new RetryableBrowserConnectError(reason)
        : new Error(reason),
    );
    for (const c of active.values()) c.abort(reason);
    active.clear();
    appSockets.clear();
  };
  const aborted = () =>
    end("Native Browser request was cancelled; do not replay unknown operations");
  signal?.addEventListener("abort", aborted, { once: true });
  const connectTimer = setTimeout(() => {
    retryable = false;
    end("Native Browser identity was not confirmed");
  }, 25_000);

  const transmit = (payload: string | Uint8Array) => {
    const bytes = typeof payload === "string" ? Buffer.byteLength(payload) : payload.byteLength;
    if (
      closed ||
      !confirmed ||
      socket.readyState !== WebSocket.OPEN ||
      bytes > MAX_FRAME ||
      socket.bufferedAmount + bytes > MAX_FRAME
    )
      throw new Error("Native Browser frame could not be sent");
    socket.send(payload);
  };
  const send = (frame: unknown) => transmit(JSON.stringify(frame));
  const transmitChunks = (opcode: number, id: string, data: Uint8Array, chunkSize: number) => {
    for (let off = 0; off < data.byteLength; off += chunkSize)
      transmit(encodeBinaryStreamFrame(opcode, id, data.subarray(off, off + chunkSize), ID_ERR));
  };

  async function forwardAppSocket(
    frame: BrowserFrame,
    id: string,
    app: string,
    controller: AbortController,
  ) {
    const target = validateLocalAppPath(frame.path, "Native Browser App path is invalid");
    const upstream = await relay.openAppSocket(
      app,
      new Request(target, { headers: toHeaders(frame.headers), signal: controller.signal }),
      frame.path ?? "/",
    );
    const close = () => upstream.close();
    controller.signal.addEventListener("abort", close, { once: true });
    try {
      controller.signal.throwIfAborted();
      appSockets.set(id, { controller, socket: upstream, sending: Promise.resolve() });
      send({ type: "app-socket-ready", id, protocol: upstream.protocol });
      await readBoundedStream(
        upstream.messages,
        controller,
        (v) => v.data.byteLength,
        "Native Browser App WebSocket output exceeds its bound",
        (v) => {
          if (![1, 2].includes(v.messageType) || v.data.byteLength > 64 << 10)
            throw new Error("Native Browser App WebSocket output exceeds its bound");
          transmit(encodeBinarySocketFrame(BIN_APP_SOCKET, id, v.messageType, v.data, ID_ERR));
        },
      );
      controller.signal.throwIfAborted();
      send({ type: "app-socket-close", id });
    } finally {
      appSockets.delete(id);
      controller.signal.removeEventListener("abort", close);
      upstream.close();
    }
  }

  async function forwardAppRequest(
    frame: BrowserFrame,
    id: string,
    app: string,
    controller: AbortController,
  ) {
    if (
      !frame.method ||
      !/^[A-Z]{1,32}$/.test(frame.method) ||
      frame.method === "CONNECT" ||
      frame.method === "TRACE" ||
      frame.headers?.["Upgrade"] ||
      frame.headers?.["upgrade"] ||
      !frame.path
    )
      throw new Error("Native Browser App request is invalid");
    const target = validateLocalAppPath(frame.path, "Native Browser App path is invalid");
    const bytes = decodeStrictBase64(
      frame.data,
      1 << 20,
      "Native Browser App body exceeds its bound",
    );
    const response = await relay.requestApp(
      app,
      new Request(target, {
        method: frame.method,
        headers: toHeaders(frame.headers),
        signal: controller.signal,
        ...(frame.method === "GET" || frame.method === "HEAD" ? {} : { body: bytes }),
      }),
      frame.path,
    );
    controller.signal.throwIfAborted();
    send({ type: "app-head", id, status: response.status, headers: responseHeaders(response) });
    if (response.body) {
      await readBoundedStream(
        response.body,
        controller,
        (v) => v.byteLength,
        "Native Browser App response exceeds its bound",
        (v) => transmitChunks(BIN_APP_DATA, id, v, 32 << 10),
      );
    }
    controller.signal.throwIfAborted();
    send({ type: "app-end", id });
  }

  async function forwardRelayFrame(frame: BrowserFrame) {
    if (!frame.id || !frame.app || !config.apps.includes(frame.app) || active.size >= 32)
      throw new Error("Native Browser relay scope is invalid");
    const { id, app } = frame;
    const controller = new AbortController();
    active.set(id, controller);
    try {
      if (frame.type === "app-socket-open") await forwardAppSocket(frame, id, app, controller);
      else await forwardAppRequest(frame, id, app, controller);
    } catch {
      if (!closed && !controller.signal.aborted) send({ type: "relay-error", id });
    } finally {
      controller.abort("Native Browser relay ended");
      active.delete(id);
    }
  }

  function handleAppSocketMessage(id: string, messageType: 1 | 2, data: Uint8Array) {
    const cur = appSockets.get(id);
    if (!cur) return;
    if (data.byteLength > 64 << 10)
      throw new Error("Native Browser App WebSocket frame is invalid");
    cur.sending = cur.sending
      .then(async () => {
        cur.controller.signal.throwIfAborted();
        await cur.socket.send(messageType, data);
      })
      .catch(() => {
        if (cur.controller.signal.aborted || closed) return;
        cur.controller.abort("Native Browser App WebSocket send failed");
        try {
          send({ type: "relay-error", id });
        } catch {
          end();
        }
      });
  }

  function dispatchConfirmedFrame(frame: BrowserFrame) {
    if (frame.type === "relay-cancel" && frame.id) {
      active.get(frame.id)?.abort("Original Browser request ended");
      return;
    }
    if (FORWARDABLE.has(frame.type))
      return void forwardRelayFrame(frame).catch(() =>
        end("Native Browser relay scope was not confirmed"),
      );
    throw new Error("Unsupported Native Browser frame");
  }

  function handleBinaryEvent(data: ArrayBuffer | ArrayBufferView) {
    const raw =
      data instanceof ArrayBuffer
        ? new Uint8Array(data)
        : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    if (!confirmed || raw.byteLength > MAX_FRAME)
      throw new Error("Native Browser frame is invalid");
    const sock = decodeBinarySocketFrame(raw, BIN_APP_SOCKET);
    if (!sock) throw new Error("Native Browser frame is invalid");
    handleAppSocketMessage(sock.id, sock.messageType, sock.payload);
  }

  socket.addEventListener("message", (event) => {
    retryable = false;
    try {
      if (event.data instanceof ArrayBuffer || ArrayBuffer.isView(event.data))
        return handleBinaryEvent(event.data);
      if (typeof event.data !== "string" || Buffer.byteLength(event.data) > MAX_FRAME)
        throw new Error("Native Browser frame is invalid");
      const frame = JSON.parse(event.data) as BrowserFrame;
      if (!frame || typeof frame !== "object" || typeof frame.type !== "string")
        throw new Error("Native Browser frame is invalid");
      if (!confirmed) {
        if (frame.type !== "browser-connected")
          throw new Error("Native Browser handshake was not confirmed");
        confirmed = true;
        clearTimeout(connectTimer);
        ready.resolve();
        return;
      }
      dispatchConfirmedFrame(frame);
    } catch {
      end("Native Browser response is invalid; do not replay unknown operations");
    }
  });
  socket.addEventListener("close", () => end());
  socket.addEventListener("error", () => end("Native Browser TLS connection was not confirmed"));
  if (signal?.aborted) aborted();
  await ready.promise;

  const combineSignal = (timeoutMS: number, callSignal?: AbortSignal) =>
    AbortSignal.any([
      sessionAbort.signal,
      AbortSignal.timeout(timeoutMS),
      ...(callSignal ? [callSignal] : []),
    ]);

  return {
    async operation(operation: SubstrateBrowserOperation, callSignal?: AbortSignal) {
      if (closed || !confirmed)
        throw new Error("Native Browser connection ended; do not replay unknown operations");
      const opSignal = combineSignal(
        operation.action === "browser-call" ? 60_000 : 45_000,
        callSignal,
      );
      const response = await fetch(new URL("/operation", httpBaseURL), {
        method: "POST",
        headers: { ...authHeaders, "content-type": "application/json" },
        body: JSON.stringify({ type: "operation-request", ...operation }),
        tls,
        signal: opSignal,
      });
      if (!response.ok)
        throw new Error("Native Browser operation was not confirmed; do not replay it");
      const parsed = operationResponseSchema.parse(await response.json());
      if (parsed.operationId !== operation.operationId || parsed.action !== operation.action)
        throw new Error("Native Browser response is invalid; do not replay unknown operations");
      if (parsed.error) throw new SubstrateBrowserOperationError(parsed.action, parsed.error);
      return parsed.data === undefined ? {} : { data: parsed.data };
    },
    async openRecordingStream(maxBytes: number, callSignal?: AbortSignal) {
      if (closed || !confirmed)
        throw new Error("Native Browser connection ended; do not replay unknown operations");
      const dlSignal = combineSignal(45_000, callSignal);
      const response = await fetch(new URL("/recording", httpBaseURL), {
        method: "GET",
        headers: authHeaders,
        tls,
        signal: dlSignal,
      });
      if (!response.ok || !response.body)
        throw new Error("Native Browser recording download is unavailable");
      const rawLen = response.headers.get("content-length");
      const contentLength =
        rawLen !== null && /^\d+$/.test(rawLen.trim()) ? Number(rawLen.trim()) : undefined;
      if (contentLength !== undefined && contentLength > maxBytes) {
        await response.body.cancel().catch(() => {});
        throw new Error("Native Browser recording exceeds its bound");
      }
      return {
        body: response.body,
        contentLength,
      };
    },
    async downloadRecording(maxBytes: number, callSignal?: AbortSignal) {
      if (closed || !confirmed)
        throw new Error("Native Browser connection ended; do not replay unknown operations");
      const dlController = new AbortController();
      const dlSignal = combineSignal(45_000, callSignal);
      const forwardAbort = () => dlController.abort(dlSignal.reason);
      dlSignal.addEventListener("abort", forwardAbort, { once: true });
      try {
        const response = await fetch(new URL("/recording", httpBaseURL), {
          method: "GET",
          headers: authHeaders,
          tls,
          signal: dlController.signal,
        });
        if (!response.ok || !response.body)
          throw new Error("Native Browser recording download is unavailable");
        const contentLength = Number(response.headers.get("content-length") ?? "0");
        if (contentLength > maxBytes) throw new Error("Native Browser recording exceeds its bound");
        const chunks: Uint8Array[] = [];
        await readBoundedStream(
          response.body,
          dlController,
          (v) => v.byteLength,
          "Native Browser recording exceeds its bound",
          (v) => chunks.push(v),
          maxBytes,
        );
        return Buffer.concat(chunks);
      } finally {
        dlSignal.removeEventListener("abort", forwardAbort);
      }
    },
    close: end,
  };
}
