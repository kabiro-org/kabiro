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
  "Ephemeral proxied HTTP responses only. Counts and metadata exclude cookie values, credentials, and bodies. Truncated history is unknown.";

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

interface BrowserHttpObservation {
  sequence: number;
  observedAt: string;
  app: string;
  method: string;
  path: string;
  status: number;
  contentType: string | null;
  setCookieCount: number;
  corsOrigin: string | null;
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
  const h = new Headers();
  for (const [k, vals] of Object.entries(raw ?? {})) for (const v of vals) h.append(k, v);
  return h;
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

export function createBrowserHttpObserver(
  _apps: ReadonlyArray<{ name: string; target: string }> = [],
) {
  let sequence = 0;
  const ring: BrowserHttpObservation[] = [];
  return {
    observe(app: string, request: Request, path: string, response: Response) {
      const ct = response.headers.get("content-type")?.split(";", 1)[0]?.trim() || null;
      const acao = response.headers.get("access-control-allow-origin")?.trim() || null;
      const corsOrigin = !acao
        ? null
        : acao === "*" || acao === "null" || /^https?:\/\/[^,\s]+$/.test(acao)
          ? acao.slice(0, 128)
          : "redacted-or-invalid";
      const record: BrowserHttpObservation = {
        sequence: ++sequence,
        observedAt: new Date().toISOString(),
        app,
        method: ALLOWED_HTTP_METHODS.has(request.method) ? request.method : "OTHER",
        path: boundedHttpPath(path),
        status: response.status,
        contentType: ct ? ct.slice(0, 128) : null,
        setCookieCount: response.headers.getSetCookie().length,
        corsOrigin,
      };
      if (ring.length >= HTTP_HISTORY_SIZE) ring.shift();
      ring.push(record);
    },
    page(app: string, after: number): BrowserHttpObservationPage {
      const observations: BrowserHttpObservation[] = [];
      const historyTruncated = ring.length > 0 && (ring[0]?.sequence ?? 0) > after + 1;
      let [total, more, nextAfter] = [0, false, after];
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
  let [confirmed, closed, retryable] = [false, false, true];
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

  async function forwardRelayFrame(frame: BrowserFrame) {
    if (!frame.id || !frame.app || !config.apps.includes(frame.app) || active.size >= 32)
      throw new Error("Native Browser relay scope is invalid");
    const { id, app } = frame;
    const controller = new AbortController();
    active.set(id, controller);
    try {
      const target = validateLocalAppPath(frame.path, "Native Browser App path is invalid");
      if (frame.type === "app-socket-open") {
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
      } else {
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
        if (response.body)
          await readBoundedStream(
            response.body,
            controller,
            (v) => v.byteLength,
            "Native Browser App response exceeds its bound",
            (v) => {
              for (let off = 0; off < v.byteLength; off += 32 << 10)
                transmit(
                  encodeBinaryStreamFrame(
                    BIN_APP_DATA,
                    id,
                    v.subarray(off, off + (32 << 10)),
                    ID_ERR,
                  ),
                );
            },
          );
        controller.signal.throwIfAborted();
        send({ type: "app-end", id });
      }
    } catch {
      if (!closed && !controller.signal.aborted) send({ type: "relay-error", id });
    } finally {
      controller.abort("Native Browser relay ended");
      active.delete(id);
    }
  }

  function handleBinaryAppFrame(data: ArrayBuffer | ArrayBufferView) {
    const raw =
      data instanceof ArrayBuffer
        ? new Uint8Array(data)
        : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    const sock =
      confirmed && raw.byteLength <= MAX_FRAME
        ? decodeBinarySocketFrame(raw, BIN_APP_SOCKET)
        : null;
    if (!sock) throw new Error("Native Browser frame is invalid");
    const cur = appSockets.get(sock.id);
    if (!cur) return;
    if (sock.payload.byteLength > 64 << 10)
      throw new Error("Native Browser App WebSocket frame is invalid");
    cur.sending = cur.sending
      .then(async () => {
        cur.controller.signal.throwIfAborted();
        await cur.socket.send(sock.messageType, sock.payload);
      })
      .catch(() => {
        if (cur.controller.signal.aborted || closed) return;
        cur.controller.abort("Native Browser App WebSocket send failed");
        try {
          send({ type: "relay-error", id: sock.id });
        } catch {
          end();
        }
      });
  }

  function handleTextBrowserFrame(data: unknown) {
    if (typeof data !== "string" || Buffer.byteLength(data) > MAX_FRAME)
      throw new Error("Native Browser frame is invalid");
    const frame = JSON.parse(data) as BrowserFrame;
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
    if (frame.type === "relay-cancel" && frame.id)
      active.get(frame.id)?.abort("Original Browser request ended");
    else if (FORWARDABLE.has(frame.type))
      void forwardRelayFrame(frame).catch(() =>
        end("Native Browser relay scope was not confirmed"),
      );
    else throw new Error("Unsupported Native Browser frame");
  }

  socket.addEventListener("message", (event) => {
    retryable = false;
    try {
      if (event.data instanceof ArrayBuffer || ArrayBuffer.isView(event.data))
        handleBinaryAppFrame(event.data);
      else handleTextBrowserFrame(event.data);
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
      const response = await fetch(new URL("/operation", httpBaseURL), {
        method: "POST",
        headers: { ...authHeaders, "content-type": "application/json" },
        body: JSON.stringify({ type: "operation-request", ...operation }),
        tls,
        signal: combineSignal(operation.action === "browser-call" ? 60_000 : 45_000, callSignal),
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
      const response = await fetch(new URL("/recording", httpBaseURL), {
        method: "GET",
        headers: authHeaders,
        tls,
        signal: combineSignal(45_000, callSignal),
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
      return { body: response.body, contentLength };
    },
    async downloadRecording(maxBytes: number, callSignal?: AbortSignal) {
      const { body } = await this.openRecordingStream(maxBytes, callSignal);
      const chunks: Uint8Array[] = [];
      await readBoundedStream(
        body,
        new AbortController(),
        (v) => v.byteLength,
        "Native Browser recording exceeds its bound",
        (v) => chunks.push(v),
        maxBytes,
      );
      return Buffer.concat(chunks);
    },
    close: end,
  };
}
