import { readFile } from "node:fs/promises";
import { z } from "zod";
import {
  createPendingRpcMap,
  decodeStrictBase64,
  forEachBase64Chunk,
  validateLocalAppPath,
} from "./frame-transport";

const maximumFrameBytes = 4 << 20;
const protocol = "kabiro-native-browser-v1";
const maxConnectAttempts = 5;
const connectRetryDelayMS = 500;
const browserCallTimeoutMS = 60_000;
const FORWARDABLE_FRAME_TYPES = new Set(["app-request", "inspection-request", "app-socket-open"]);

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

const headersInput = z
  .record(z.string(), z.array(z.string().max(16 << 10)).max(128))
  .refine(
    (headers) =>
      Object.keys(headers).length <= 128 &&
      Buffer.byteLength(JSON.stringify(headers)) <= 64 << 10 &&
      Object.entries(headers).every(
        ([name, values]) =>
          /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name) &&
          values.every((value) => !/[\r\n\0]/.test(value)),
      ),
  );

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
  scope: scopeInput.optional(),
  app: z.string().optional(),
  method: z.string().optional(),
  path: z
    .string()
    .max(16 << 10)
    .optional(),
  headers: headersInput.optional(),
  data: z.string().optional(),
  messageType: z.union([z.literal(1), z.literal(2)]).optional(),
  protocol: z.string().max(128).optional(),
  error: z.string().max(1024).optional(),
});
type BrowserFrame = z.infer<typeof frameInput>;

const configurationInput = z.strictObject({
  routerURL: z.url().refine((value) => {
    const u = new URL(value);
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
export type SubstrateBrowserAppSocket = {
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

const sameScope = (
  expected: SubstrateBrowserConfiguration["scope"],
  value: z.infer<typeof scopeInput> | undefined,
) =>
  Boolean(
    value && Object.entries(expected).every(([k, v]) => value[k as keyof typeof value] === v),
  );

function buildRequestHeaders(raw: Record<string, string[]> | undefined): Headers {
  const headers = new Headers();
  for (const [name, values] of Object.entries(raw ?? {}))
    for (const value of values) headers.append(name, value);
  return headers;
}

function extractValidatedResponseHeaders(response: Response): Record<string, string[]> {
  const returned: Record<string, string[]> = {};
  for (const [name, value] of response.headers) if (name !== "set-cookie") returned[name] = [value];
  const cookies = response.headers.getSetCookie();
  if (cookies.length) returned["set-cookie"] = cookies;
  if (!headersInput.safeParse(returned).success)
    throw new Error("Native Browser App headers exceed their bound");
  return returned;
}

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

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  const cancelErr = () =>
    new Error("Native Browser request was cancelled; do not replay unknown operations");
  if (signal.aborted) return Promise.reject(cancelErr());
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(cancelErr());
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

// Standard native Router ingress targets Actor port 80. Bun owns mTLS and
// WebSocket I/O with bounded initial connect retry across router propagation.
export async function connectSubstrateBrowser(
  input: SubstrateBrowserConfiguration,
  relay: SubstrateBrowserRelay,
  signal?: AbortSignal,
  beforeConnect: (connect: () => void) => Promise<void> = async (connect) => connect(),
) {
  const config = configurationInput.parse(input);
  const sessionHex = config.scope.sessionId.replaceAll("-", "");
  if (
    config.actorName !== `browser-${sessionHex}` &&
    !/^preview-browser-[a-f0-9]{32}$/.test(config.actorName)
  )
    throw new Error("Native Browser name does not match its immutable Session");
  signal?.throwIfAborted();
  const [ca, credential] = await Promise.all([
    readFile(config.caFile),
    readFile(config.credentialFile),
  ]);
  const admission = new AbortController();
  const live = signal ? AbortSignal.any([signal, admission.signal]) : admission.signal;
  let pending: ReturnType<typeof openNativeBrowserSocketWithRetry> | undefined;
  try {
    await beforeConnect(() => {
      live.throwIfAborted();
      if (pending) throw new Error("Native Browser connection was already dispatched");
      pending = openNativeBrowserSocketWithRetry(config, relay, ca, credential, live);
      void pending.catch(() => {});
    });
    if (!pending) throw new Error("Native Browser connection was not admitted");
    return await pending;
  } catch (cause) {
    admission.abort(cause);
    await pending?.catch(() => {});
    throw cause;
  }
}

async function openNativeBrowserSocketWithRetry(
  config: SubstrateBrowserConfiguration,
  relay: SubstrateBrowserRelay,
  ca: Buffer,
  credential: Buffer,
  signal: AbortSignal,
) {
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxConnectAttempts; attempt++) {
    try {
      return await openNativeBrowserSocket(config, relay, ca, credential, signal);
    } catch (cause) {
      if (!(cause instanceof RetryableBrowserConnectError) || signal.aborted) throw cause;
      lastError = new Error(cause.message);
      if (attempt >= maxConnectAttempts) throw lastError;
      await sleepAbortable(connectRetryDelayMS, signal);
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new Error("Native Browser TLS connection was not confirmed");
}

async function openNativeBrowserSocket(
  config: SubstrateBrowserConfiguration,
  relay: SubstrateBrowserRelay,
  ca: Buffer,
  credential: Buffer,
  signal: AbortSignal,
) {
  const socket = new NativeWebSocket(new URL("/internal/kabiro-browser", config.routerURL), {
    protocols: [protocol],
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
  let confirmed = false,
    closed = false,
    sawMessage = false,
    protocolMismatch = false,
    timedOut = false;
  const ready = Promise.withResolvers<void>();
  const pending = createPendingRpcMap<{ data?: string }, { action: string }>();
  const active = new Map<string, AbortController>();
  const appSockets = new Map<
    string,
    {
      controller: AbortController;
      socket: SubstrateBrowserAppSocket;
      queued: number;
      bytes: number;
      sending: Promise<void>;
    }
  >();
  const seen = new Set<string>();
  const vncStreams = new Map<
    string,
    {
      ready: ReturnType<typeof Promise.withResolvers<void>>;
      onData: (chunk: Uint8Array) => void;
      onClose: (reason?: string) => void;
    }
  >();

  const end = (reason = "Native Browser connection ended; do not replay unknown operations") => {
    if (closed) return;
    closed = true;
    clearTimeout(connectTimer);
    signal.removeEventListener("abort", aborted);
    socket.terminate();
    const retryable =
      !confirmed && !sawMessage && !protocolMismatch && !timedOut && !signal.aborted;
    ready.reject(retryable ? new RetryableBrowserConnectError(reason) : new Error(reason));
    for (const controller of active.values()) controller.abort(reason);
    active.clear();
    appSockets.clear();
    for (const stream of vncStreams.values()) {
      stream.ready.reject(new Error(reason));
      stream.onClose(reason);
    }
    vncStreams.clear();
    pending.failAll(new Error(reason));
  };
  const aborted = () =>
    end("Native Browser request was cancelled; do not replay unknown operations");
  signal.addEventListener("abort", aborted, { once: true });
  const connectTimer = setTimeout(() => {
    timedOut = true;
    end("Native Browser identity was not confirmed");
  }, 25_000);

  const send = (frame: unknown) => {
    const encoded = JSON.stringify(frame);
    const bytes = Buffer.byteLength(encoded);
    if (
      closed ||
      !confirmed ||
      socket.readyState !== WebSocket.OPEN ||
      bytes > maximumFrameBytes ||
      socket.bufferedAmount + bytes > maximumFrameBytes
    )
      throw new Error("Native Browser frame could not be sent");
    socket.send(encoded);
  };

  async function forwardAppSocket(
    frame: BrowserFrame,
    frameId: string,
    app: string,
    controller: AbortController,
  ) {
    const target = validateLocalAppPath(frame.path, "Native Browser App path is invalid");
    const upstream = await relay.openAppSocket(
      app,
      new Request(target, {
        headers: buildRequestHeaders(frame.headers),
        signal: controller.signal,
      }),
      frame.path ?? "/",
    );
    const close = () => upstream.close();
    controller.signal.addEventListener("abort", close, { once: true });
    try {
      controller.signal.throwIfAborted();
      appSockets.set(frameId, {
        controller,
        socket: upstream,
        queued: 0,
        bytes: 0,
        sending: Promise.resolve(),
      });
      send({ type: "app-socket-ready", id: frameId, protocol: upstream.protocol });
      await readBoundedStream(
        upstream.messages,
        controller,
        (v) => v.data.byteLength,
        "Native Browser App WebSocket output exceeds its bound",
        (v) => {
          if (![1, 2].includes(v.messageType) || v.data.byteLength > 64 << 10)
            throw new Error("Native Browser App WebSocket output exceeds its bound");
          send({
            type: "app-socket-message",
            id: frameId,
            messageType: v.messageType,
            data: Buffer.from(v.data).toString("base64"),
          });
        },
      );
      controller.signal.throwIfAborted();
      send({ type: "app-socket-close", id: frameId });
    } finally {
      appSockets.delete(frameId);
      controller.signal.removeEventListener("abort", close);
      upstream.close();
    }
  }

  async function forwardAppRequest(
    frame: BrowserFrame,
    frameId: string,
    app: string,
    controller: AbortController,
  ) {
    const invalidMethod =
      !frame.method ||
      !/^[A-Z]{1,32}$/.test(frame.method) ||
      frame.method === "CONNECT" ||
      frame.method === "TRACE";
    const hasUpgrade = Boolean(frame.headers?.["Upgrade"] || frame.headers?.["upgrade"]);
    if (invalidMethod || hasUpgrade || !frame.method || !frame.path)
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
        headers: buildRequestHeaders(frame.headers),
        signal: controller.signal,
        ...(frame.method === "GET" || frame.method === "HEAD" ? {} : { body: bytes }),
      }),
      frame.path,
    );
    controller.signal.throwIfAborted();
    send({
      type: "app-head",
      id: frameId,
      status: response.status,
      headers: extractValidatedResponseHeaders(response),
    });
    if (response.body) {
      await readBoundedStream(
        response.body,
        controller,
        (v) => v.byteLength,
        "Native Browser App response exceeds its bound",
        (v) =>
          forEachBase64Chunk(v, 32 << 10, (data) => send({ type: "app-data", id: frameId, data })),
      );
    }
    controller.signal.throwIfAborted();
    send({ type: "app-end", id: frameId });
  }

  async function forwardRelayFrame(frame: BrowserFrame) {
    if (
      !frame.id ||
      !frame.app ||
      !sameScope(config.scope, frame.scope) ||
      !config.apps.includes(frame.app) ||
      active.size >= 32 ||
      seen.has(frame.id) ||
      seen.size >= 16384
    )
      throw new Error("Native Browser relay scope is invalid");
    const { id: frameId, app } = frame;
    seen.add(frameId);
    const controller = new AbortController();
    active.set(frameId, controller);
    try {
      if (frame.type === "inspection-request") {
        const context = await relay.inspect(app, controller.signal);
        controller.signal.throwIfAborted();
        send({ type: "inspection-context", id: frameId, context });
      } else if (frame.type === "app-socket-open") {
        await forwardAppSocket(frame, frameId, app, controller);
      } else {
        await forwardAppRequest(frame, frameId, app, controller);
      }
    } catch {
      if (!closed && !controller.signal.aborted) send({ type: "relay-error", id: frameId });
    } finally {
      controller.abort("Native Browser relay ended");
      active.delete(frameId);
    }
  }

  function handleAppSocketMessage(frame: BrowserFrame, frameId: string) {
    const current = appSockets.get(frameId);
    // A cancelled stream may still have frames in flight. Never revive it.
    if (!current) {
      if (!seen.has(frameId)) throw new Error("Unknown Native Browser App WebSocket");
      return;
    }
    if (!sameScope(config.scope, frame.scope))
      throw new Error("Native Browser relay scope changed");
    if (!frame.messageType) throw new Error("Native Browser App WebSocket frame is invalid");
    const data = decodeStrictBase64(
      frame.data,
      64 << 10,
      "Native Browser App WebSocket frame is invalid",
    );
    const messageType = frame.messageType;
    current.queued++;
    current.bytes += data.length;
    if (current.queued > 16 || current.bytes > 1 << 20) {
      current.controller.abort("Native Browser App WebSocket input exceeds its bound");
      send({ type: "relay-error", id: frameId });
      return;
    }
    current.sending = current.sending
      .then(async () => {
        current.controller.signal.throwIfAborted();
        await current.socket.send(messageType, data);
      })
      .catch(() => {
        if (current.controller.signal.aborted || closed) return;
        current.controller.abort("Native Browser App WebSocket send was not admitted");
        try {
          send({ type: "relay-error", id: frameId });
        } catch {
          end();
        }
      })
      .finally(() => {
        current.queued--;
        current.bytes -= data.length;
      });
  }

  function handleVncFrame(frame: BrowserFrame, frameId: string): boolean {
    const stream = vncStreams.get(frameId);
    if (frame.type === "vnc-ready") {
      stream?.ready.resolve();
      return true;
    }
    if (frame.type === "vnc-data") {
      if (stream && frame.data) stream.onData(Buffer.from(frame.data, "base64"));
      return true;
    }
    if (frame.type === "vnc-close") {
      if (stream) {
        vncStreams.delete(frameId);
        stream.ready.reject(new Error(frame.error ?? "VNC session closed"));
        stream.onClose(frame.error);
      }
      return true;
    }
    return false;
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
    if (frame.type === "app-socket-message" && frame.id) {
      handleAppSocketMessage(frame, frame.id);
      return;
    }
    if (frame.id && handleVncFrame(frame, frame.id)) return;
    if (FORWARDABLE_FRAME_TYPES.has(frame.type)) {
      void forwardRelayFrame(frame).catch(() =>
        end("Native Browser relay scope was not confirmed"),
      );
      return;
    }
    throw new Error("Unsupported Native Browser frame");
  }

  socket.addEventListener("open", () => {
    if (socket.protocol !== protocol) {
      protocolMismatch = true;
      end("Native Browser protocol was not confirmed");
    }
  });
  socket.addEventListener("message", (event) => {
    sawMessage = true;
    try {
      if (typeof event.data !== "string" || Buffer.byteLength(event.data) > maximumFrameBytes)
        throw new Error("Native Browser frame is invalid");
      const frame = frameInput.parse(JSON.parse(event.data));
      if (!confirmed) {
        if (
          frame.type !== "browser-connected" ||
          frame.actorUID !== config.actorUID ||
          frame.sessionID !== config.scope.sessionId ||
          socket.protocol !== protocol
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
  if (signal.aborted) aborted();
  await ready.promise;

  return {
    async operation(
      operation: SubstrateBrowserOperation,
      beforeSend: (send: () => void) => Promise<void>,
    ) {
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
        operation.action === "browser-call" ? browserCallTimeoutMS : 25_000,
        "Native Browser operation timed out; do not replay it",
      );
      let dispatched = false;
      void entry.promise.catch(() => {});
      try {
        await beforeSend(() => {
          if (pending.get(operation.operationId) !== entry || closed || dispatched)
            throw new Error("Native Browser operation is no longer pending");
          dispatched = true;
          send({
            type: "operation-request",
            operation: { type: "operation-request", ...operation },
          });
        });
        if (!dispatched) throw new Error("Native Browser dispatch was not admitted");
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
          forEachBase64Chunk(chunk, 48 << 10, (data) => send({ type: "vnc-data", id, data }));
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
