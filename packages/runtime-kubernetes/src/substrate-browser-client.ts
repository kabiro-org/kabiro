import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import {
  createPendingRpcMap,
  decodeBinarySocketFrame,
  decodeBinaryStreamFrame,
  decodeStrictBase64,
  encodeBinarySocketFrame,
  encodeBinaryStreamFrame,
  validateLocalAppPath,
} from "./frame-transport";

const MAX_FRAME = 4 << 20;
const PROTOCOL = "kabiro-native-browser-v1";
const FORWARDABLE = new Set(["app-request", "inspection-request", "app-socket-open"]);
const CONNECT_RETRY_DELAYS_MS = [50, 100, 200, 500] as const;
const BIN_VNC_DATA = 0x01;
const BIN_APP_DATA = 0x02;
const BIN_APP_SOCKET = 0x03;
const ID_ERR = "Native Browser binary stream ID is invalid";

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

const scopeInput = z.object({
  sessionId: z.uuid(),
  turnId: z.uuid(),
  agentSessionId: z.string().startsWith("ses").max(200),
  ownerId: z.string().regex(/^[a-f0-9]{64}$/),
});

const frameInput = z.object({
  type: z.string(),
  id: z.uuid().optional(),
  actorUID: z.uuid().optional(),
  sessionID: z.uuid().optional(),
  operation: z
    .object({
      type: z.literal("operation-response"),
      operationId: z.uuid(),
      action: z.string(),
      data: z.string().optional(),
      error: z.string().max(1024).optional(),
    })
    .optional(),
  app: z.string().optional(),
  method: z.string().optional(),
  path: z
    .string()
    .max(16 << 10)
    .optional(),
  headers: z.record(z.string(), z.array(z.string())).optional(),
  data: z.string().optional(),
  messageType: z.union([z.literal(1), z.literal(2)]).optional(),
  protocol: z.string().max(128).optional(),
  error: z.string().max(1024).optional(),
});
type BrowserFrame = z.infer<typeof frameInput>;

const configurationInput = z.strictObject({
  routerURL: z.url().refine((v) => {
    const u = new URL(v);
    return (
      u.protocol === "wss:" &&
      !u.username &&
      !u.password &&
      u.pathname === "/" &&
      !u.search &&
      !u.hash
    );
  }),
  caFile: z.string().startsWith("/"),
  credentialFile: z.string().startsWith("/"),
  atespace: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
  actorName: z.string(),
  actorUID: z.uuid(),
  runtimeAttemptId: z.uuid(),
  generation: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  scope: scopeInput,
  token: z.string().regex(/^[a-f0-9]{64}$/),
  apps: z
    .array(z.string().regex(/^[a-z][a-z0-9-]{0,31}$/))
    .min(1)
    .max(8),
});

export type SubstrateBrowserConfiguration = z.infer<typeof configurationInput>;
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
  inspect(app: string, signal: AbortSignal): Promise<unknown>;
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

async function readBoundedStream<T>(
  stream: ReadableStream<T>,
  controller: AbortController,
  sizeOf: (chunk: T) => number,
  overflowMessage: string,
  onChunk: (chunk: T) => void,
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
      if (total > 16 << 20) throw new Error(overflowMessage);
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
  const config = configurationInput.parse(input);
  if (
    config.actorName !== `browser-${config.scope.sessionId.replaceAll("-", "")}` &&
    !/^preview-browser-[a-f0-9]{32}$/.test(config.actorName)
  )
    throw new Error("Native Browser name does not match its immutable Session");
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

async function openNativeBrowserSocket(
  config: SubstrateBrowserConfiguration,
  relay: SubstrateBrowserRelay,
  ca: Buffer,
  credential: Buffer,
  signal?: AbortSignal,
) {
  const socket = new NativeWebSocket(new URL("/internal/kabiro-browser", config.routerURL), {
    protocols: [PROTOCOL],
    perMessageDeflate: false,
    headers: {
      "ate-target-actor": `${config.atespace}/${config.actorName}`,
      Authorization: `Bearer ${config.token}`,
      "X-Kabiro-Actor-UID": config.actorUID,
      "X-Kabiro-Browser-Session": config.scope.sessionId,
    },
    tls: {
      ca,
      cert: credential,
      key: credential,
      rejectUnauthorized: true,
      serverName: "atenet-router.ate-system.svc",
    },
  });
  socket.binaryType = "arraybuffer";
  let confirmed = false;
  let closed = false;
  let sawMessage = false;
  let protocolMismatch = false;
  let timedOut = false;
  const ready = Promise.withResolvers<void>();
  const pending = createPendingRpcMap<{ data?: string }, { action: string }>();
  const active = new Map<string, AbortController>();
  const appSockets = new Map<
    string,
    { controller: AbortController; socket: SubstrateBrowserAppSocket; sending: Promise<void> }
  >();
  const vncStreams = new Map<
    string,
    {
      ready: ReturnType<typeof Promise.withResolvers<void>>;
      onData: (c: Uint8Array) => void;
      onClose: (r?: string) => void;
    }
  >();

  const end = (reason = "Native Browser connection ended; do not replay unknown operations") => {
    if (closed) return;
    closed = true;
    clearTimeout(connectTimer);
    signal?.removeEventListener("abort", aborted);
    socket.terminate();
    const retryable =
      !confirmed && !sawMessage && !protocolMismatch && !timedOut && !signal?.aborted;
    ready.reject(retryable ? new RetryableBrowserConnectError(reason) : new Error(reason));
    for (const c of active.values()) c.abort(reason);
    active.clear();
    appSockets.clear();
    for (const s of vncStreams.values()) {
      s.ready.reject(new Error(reason));
      s.onClose(reason);
    }
    vncStreams.clear();
    pending.failAll(new Error(reason));
  };
  const aborted = () =>
    end("Native Browser request was cancelled; do not replay unknown operations");
  signal?.addEventListener("abort", aborted, { once: true });
  const connectTimer = setTimeout(() => {
    timedOut = true;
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
        (v) => {
          for (let off = 0; off < v.byteLength; off += 32 << 10)
            transmit(
              encodeBinaryStreamFrame(BIN_APP_DATA, id, v.subarray(off, off + (32 << 10)), ID_ERR),
            );
        },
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
      if (frame.type === "inspection-request") {
        const context = await relay.inspect(app, controller.signal);
        controller.signal.throwIfAborted();
        send({ type: "inspection-context", id, context });
      } else if (frame.type === "app-socket-open")
        await forwardAppSocket(frame, id, app, controller);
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

  function handleVncFrame(frame: BrowserFrame, id: string) {
    const stream = vncStreams.get(id);
    if (frame.type === "vnc-ready") stream?.ready.resolve();
    else if (frame.type === "vnc-close" && stream) {
      vncStreams.delete(id);
      stream.ready.reject(new Error(frame.error ?? "VNC session closed"));
      stream.onClose(frame.error);
    } else if (frame.type === "vnc-data")
      throw new Error("Native Browser VNC data requires binary framing");
  }

  function dispatchConfirmedFrame(frame: BrowserFrame) {
    if (frame.type === "operation-response" && frame.operation) {
      const op = frame.operation;
      const entry = pending.take(op.operationId, (e) => e.meta.action === op.action);
      if (!entry) return;
      if (op.error) entry.reject(new SubstrateBrowserOperationError(op.action, op.error));
      else entry.resolve(op.data === undefined ? {} : { data: op.data });
      return;
    }
    if (frame.type === "relay-cancel" && frame.id) {
      active.get(frame.id)?.abort("Original Browser request ended");
      return;
    }
    if (frame.id && frame.type.startsWith("vnc-")) return handleVncFrame(frame, frame.id);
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
    const vnc = decodeBinaryStreamFrame(raw, BIN_VNC_DATA);
    if (vnc) return void vncStreams.get(vnc.id)?.onData(vnc.payload);
    const sock = decodeBinarySocketFrame(raw, BIN_APP_SOCKET);
    if (!sock) throw new Error("Native Browser frame is invalid");
    handleAppSocketMessage(sock.id, sock.messageType, sock.payload);
  }

  socket.addEventListener("open", () => {
    if (socket.protocol !== PROTOCOL) {
      protocolMismatch = true;
      end("Native Browser protocol was not confirmed");
    }
  });
  socket.addEventListener("message", (event) => {
    sawMessage = true;
    try {
      if (event.data instanceof ArrayBuffer || ArrayBuffer.isView(event.data))
        return handleBinaryEvent(event.data);
      if (typeof event.data !== "string" || Buffer.byteLength(event.data) > MAX_FRAME)
        throw new Error("Native Browser frame is invalid");
      const frame = frameInput.parse(JSON.parse(event.data));
      if (!confirmed) {
        if (
          frame.type !== "browser-connected" ||
          frame.actorUID !== config.actorUID ||
          frame.sessionID !== config.scope.sessionId ||
          socket.protocol !== PROTOCOL
        )
          throw new Error("Native Browser identity changed");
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

  return {
    async operation(operation: SubstrateBrowserOperation) {
      if (
        operation.runtimeAttemptId !== config.runtimeAttemptId ||
        operation.generation !== config.generation ||
        !z.uuid().safeParse(operation.operationId).success ||
        pending.has(operation.operationId)
      )
        throw new Error("Native Browser operation does not match its execution");
      const entry = pending.add(
        operation.operationId,
        { action: operation.action },
        operation.action === "browser-call" ? 60_000 : 25_000,
        "Native Browser operation timed out; do not replay it",
      );
      try {
        send({
          type: "operation-request",
          operation: { type: "operation-request", ...operation },
        });
      } catch (cause) {
        pending.cancel(
          operation.operationId,
          cause instanceof Error ? cause : new Error("Native Browser dispatch was not confirmed"),
          entry,
        );
      }
      return entry.promise;
    },
    async openVncStream(options: {
      onData: (chunk: Uint8Array) => void;
      onClose: (reason?: string) => void;
    }) {
      const id = crypto.randomUUID();
      const streamReady = Promise.withResolvers<void>();
      vncStreams.set(id, { ready: streamReady, ...options });
      const timer = setTimeout(() => {
        if (vncStreams.delete(id))
          streamReady.reject(new Error("Timed out opening virtual desktop VNC stream"));
      }, 10_000);
      try {
        send({ type: "vnc-open", id });
        await streamReady.promise;
      } catch (cause) {
        vncStreams.delete(id);
        throw cause;
      } finally {
        clearTimeout(timer);
      }
      return {
        send(chunk: Uint8Array) {
          if (closed || !vncStreams.has(id)) return;
          for (let off = 0; off < chunk.byteLength; off += 48 << 10)
            transmit(
              encodeBinaryStreamFrame(
                BIN_VNC_DATA,
                id,
                chunk.subarray(off, off + (48 << 10)),
                ID_ERR,
              ),
            );
        },
        close() {
          if (!vncStreams.delete(id) || closed) return;
          try {
            send({ type: "vnc-close", id });
          } catch {
            // Socket already closing.
          }
        },
      };
    },
    close: end,
  };
}
