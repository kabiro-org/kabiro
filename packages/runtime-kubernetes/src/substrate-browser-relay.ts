import { z } from "zod";
import type {
  SubstrateBrowserAppSocket,
  SubstrateBrowserConfiguration,
  SubstrateBrowserRelay,
} from "./substrate-browser-client";

export class SubstrateBrowserOperationError extends Error {
  constructor(
    readonly action: string,
    message: string,
  ) {
    super(message);
  }
}

export const scopeInput = z.object({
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

export const frameInput = z.object({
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
  readOnly: z.boolean().optional(),
  error: z.string().max(1024).optional(),
});

export type BrowserFrame = z.infer<typeof frameInput>;

export type PendingOperation = {
  action: string;
  resolve: (value: { data?: string }) => void;
  reject: (cause: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

export type AppSocketEntry = {
  controller: AbortController;
  socket: SubstrateBrowserAppSocket;
  queued: number;
  bytes: number;
  sending: Promise<void>;
};

export type VncStreamEntry = {
  ready: ReturnType<typeof Promise.withResolvers<void>>;
  onData: (chunk: Uint8Array) => void;
  onClose: (reason?: string) => void;
};

export type BrowserConnectionState = {
  config: SubstrateBrowserConfiguration;
  relay: SubstrateBrowserRelay;
  active: Map<string, AbortController>;
  appSockets: Map<string, AppSocketEntry>;
  seen: Set<string>;
  pending: Map<string, PendingOperation>;
  vncStreams: Map<string, VncStreamEntry>;
  isClosed: () => boolean;
  send: (frame: unknown) => void;
  end: (reason?: string) => void;
};

const FORWARDABLE_FRAME_TYPES = new Set(["app-request", "inspection-request", "app-socket-open"]);

function sameScope(
  config: SubstrateBrowserConfiguration,
  value: z.infer<typeof scopeInput> | undefined,
): boolean {
  return Boolean(
    value &&
      Object.entries(config.scope).every(
        ([key, expected]) => value[key as keyof typeof value] === expected,
      ),
  );
}

function parseAppPath(path: string | undefined): URL {
  if (!path?.startsWith("/") || path.startsWith("//") || /[\r\n\0\\]/.test(path))
    throw new Error("Native Browser App path is invalid");
  const target = new URL(path, "http://browser.internal");
  if (target.origin !== "http://browser.internal" || target.hash)
    throw new Error("Native Browser App path is invalid");
  return target;
}

function parseSocketData(frame: BrowserFrame) {
  const data = Buffer.from(frame.data ?? "", "base64");
  if (
    !frame.messageType ||
    data.length > 64 << 10 ||
    data.toString("base64") !== (frame.data ?? "")
  )
    throw new Error("Native Browser App WebSocket frame is invalid");
  return { messageType: frame.messageType, data };
}

function buildRequestHeaders(rawHeaders: Record<string, string[]> | undefined): Headers {
  const headers = new Headers();
  for (const [name, values] of Object.entries(rawHeaders ?? {})) {
    for (const value of values) headers.append(name, value);
  }
  return headers;
}

function extractValidatedResponseHeaders(response: Response): Record<string, string[]> {
  const returned: Record<string, string[]> = {};
  for (const [name, value] of response.headers) {
    if (name !== "set-cookie") returned[name] = [value];
  }
  const cookies = response.headers.getSetCookie();
  if (cookies.length) returned["set-cookie"] = cookies;
  if (!headersInput.safeParse(returned).success)
    throw new Error("Native Browser App headers exceed their bound");
  return returned;
}

async function streamUpstreamSocketMessages(
  state: BrowserConnectionState,
  frameId: string,
  upstream: SubstrateBrowserAppSocket,
  controller: AbortController,
): Promise<void> {
  const reader = upstream.messages.getReader();
  const cancel = () => void reader.cancel().catch(() => {});
  controller.signal.addEventListener("abort", cancel, { once: true });
  let bytes = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      controller.signal.throwIfAborted();
      bytes += value.data.byteLength;
      if (
        ![1, 2].includes(value.messageType) ||
        value.data.byteLength > 64 << 10 ||
        bytes > 16 << 20
      )
        throw new Error("Native Browser App WebSocket output exceeds its bound");
      state.send({
        type: "app-socket-message",
        id: frameId,
        messageType: value.messageType,
        data: Buffer.from(value.data).toString("base64"),
      });
    }
  } finally {
    controller.signal.removeEventListener("abort", cancel);
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function forwardAppSocket(
  state: BrowserConnectionState,
  frame: BrowserFrame,
  frameId: string,
  app: string,
  controller: AbortController,
): Promise<void> {
  if (!frame.path) throw new Error("Native Browser App path is invalid");
  const target = parseAppPath(frame.path);
  const headers = buildRequestHeaders(frame.headers);
  const upstream = await state.relay.openAppSocket(
    app,
    new Request(target, { headers, signal: controller.signal }),
    frame.path,
  );
  const close = () => upstream.close();
  controller.signal.addEventListener("abort", close, { once: true });
  try {
    controller.signal.throwIfAborted();
    state.appSockets.set(frameId, {
      controller,
      socket: upstream,
      queued: 0,
      bytes: 0,
      sending: Promise.resolve(),
    });
    state.send({ type: "app-socket-ready", id: frameId, protocol: upstream.protocol });
    await streamUpstreamSocketMessages(state, frameId, upstream, controller);
    controller.signal.throwIfAborted();
    state.send({ type: "app-socket-close", id: frameId });
  } finally {
    state.appSockets.delete(frameId);
    controller.signal.removeEventListener("abort", close);
    upstream.close();
  }
}

async function streamAppResponseBody(
  state: BrowserConnectionState,
  frameId: string,
  body: ReadableStream<Uint8Array>,
  controller: AbortController,
): Promise<void> {
  const reader = body.getReader();
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  controller.signal.addEventListener("abort", cancel, { once: true });
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      controller.signal.throwIfAborted();
      total += value.byteLength;
      if (total > 16 << 20) throw new Error("Native Browser App response exceeds its bound");
      for (let offset = 0; offset < value.length; offset += 32 << 10) {
        state.send({
          type: "app-data",
          id: frameId,
          data: Buffer.from(value.subarray(offset, offset + (32 << 10))).toString("base64"),
        });
      }
    }
  } finally {
    controller.signal.removeEventListener("abort", cancel);
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function assertValidAppRequestFrame(frame: BrowserFrame): { method: string; path: string } {
  const invalidMethod =
    !frame.method ||
    !/^[A-Z]{1,32}$/.test(frame.method) ||
    frame.method === "CONNECT" ||
    frame.method === "TRACE";
  const invalidPath =
    !frame.path?.startsWith("/") || frame.path.startsWith("//") || /[\r\n\0\\]/.test(frame.path);
  const hasUpgrade = Boolean(frame.headers?.["Upgrade"] || frame.headers?.["upgrade"]);
  if (invalidMethod || invalidPath || hasUpgrade || !frame.method || !frame.path)
    throw new Error("Native Browser App request is invalid");
  return { method: frame.method, path: frame.path };
}

async function forwardAppRequest(
  state: BrowserConnectionState,
  frame: BrowserFrame,
  frameId: string,
  app: string,
  controller: AbortController,
): Promise<void> {
  const { method, path } = assertValidAppRequestFrame(frame);
  const target = parseAppPath(path);
  const bytes = Buffer.from(frame.data ?? "", "base64");
  if (bytes.length > 1 << 20 || bytes.toString("base64") !== (frame.data ?? ""))
    throw new Error("Native Browser App body exceeds its bound");
  const request = new Request(target, {
    method,
    headers: buildRequestHeaders(frame.headers),
    signal: controller.signal,
    ...(method === "GET" || method === "HEAD" ? {} : { body: bytes }),
  });
  const response = await state.relay.requestApp(app, request, path);
  controller.signal.throwIfAborted();
  const returned = extractValidatedResponseHeaders(response);
  state.send({ type: "app-head", id: frameId, status: response.status, headers: returned });
  if (response.body) {
    await streamAppResponseBody(state, frameId, response.body, controller);
  }
  controller.signal.throwIfAborted();
  state.send({ type: "app-end", id: frameId });
}

async function forwardRelayFrame(
  state: BrowserConnectionState,
  frame: BrowserFrame,
): Promise<void> {
  const validScope =
    Boolean(frame.id) &&
    sameScope(state.config, frame.scope) &&
    Boolean(frame.app && state.config.apps.includes(frame.app)) &&
    state.active.size < 32 &&
    !state.seen.has(frame.id ?? "") &&
    state.seen.size < 16384;
  if (!validScope || !frame.id || !frame.app)
    throw new Error("Native Browser relay scope is invalid");
  const frameId = frame.id;
  const app = frame.app;
  state.seen.add(frameId);
  const controller = new AbortController();
  state.active.set(frameId, controller);
  try {
    if (frame.type === "inspection-request") {
      const context = await state.relay.inspect(app, controller.signal);
      controller.signal.throwIfAborted();
      state.send({ type: "inspection-context", id: frameId, context });
    } else if (frame.type === "app-socket-open") {
      await forwardAppSocket(state, frame, frameId, app, controller);
    } else {
      await forwardAppRequest(state, frame, frameId, app, controller);
    }
  } catch {
    if (!state.isClosed() && !controller.signal.aborted)
      state.send({ type: "relay-error", id: frameId });
  } finally {
    controller.abort("Native Browser relay ended");
    state.active.delete(frameId);
  }
}

function handleOperationResponseFrame(
  state: BrowserConnectionState,
  operationFrame: NonNullable<BrowserFrame["operation"]>,
): void {
  const operation = state.pending.get(operationFrame.operationId);
  if (!operation || operation.action !== operationFrame.action) return;
  state.pending.delete(operationFrame.operationId);
  clearTimeout(operation.timer);
  if (operationFrame.error) {
    operation.reject(new SubstrateBrowserOperationError(operation.action, operationFrame.error));
    return;
  }
  operation.resolve(operationFrame.data === undefined ? {} : { data: operationFrame.data });
}

function handleAppSocketMessageFrame(
  state: BrowserConnectionState,
  frame: BrowserFrame,
  frameId: string,
): void {
  const current = state.appSockets.get(frameId);
  // A cancelled stream may still have frames in flight. Never revive it.
  if (!current) {
    if (!state.seen.has(frameId)) throw new Error("Unknown Native Browser App WebSocket");
    return;
  }
  if (!sameScope(state.config, frame.scope)) throw new Error("Native Browser relay scope changed");
  const value = parseSocketData(frame);
  current.queued++;
  current.bytes += value.data.length;
  if (current.queued > 16 || current.bytes > 1 << 20) {
    current.controller.abort("Native Browser App WebSocket input exceeds its bound");
    state.send({ type: "relay-error", id: frameId });
    return;
  }
  current.sending = current.sending
    .then(async () => {
      current.controller.signal.throwIfAborted();
      await current.socket.send(value.messageType, value.data);
    })
    .catch(() => {
      if (current.controller.signal.aborted || state.isClosed()) return;
      current.controller.abort("Native Browser App WebSocket send was not admitted");
      try {
        state.send({ type: "relay-error", id: frameId });
      } catch {
        state.end();
      }
    })
    .finally(() => {
      current.queued--;
      current.bytes -= value.data.length;
    });
}

function handleVncFrame(
  state: BrowserConnectionState,
  frame: BrowserFrame,
  frameId: string,
): boolean {
  if (frame.type === "vnc-ready") {
    state.vncStreams.get(frameId)?.ready.resolve();
    return true;
  }
  if (frame.type === "vnc-data") {
    const stream = state.vncStreams.get(frameId);
    if (stream && frame.data) stream.onData(Buffer.from(frame.data, "base64"));
    return true;
  }
  if (frame.type === "vnc-close") {
    const stream = state.vncStreams.get(frameId);
    if (stream) {
      state.vncStreams.delete(frameId);
      stream.ready.reject(new Error(frame.error ?? "VNC session closed"));
      stream.onClose(frame.error);
    }
    return true;
  }
  return false;
}

export function dispatchConfirmedBrowserFrame(
  state: BrowserConnectionState,
  frame: BrowserFrame,
): void {
  if (frame.type === "operation-response" && frame.operation) {
    handleOperationResponseFrame(state, frame.operation);
    return;
  }
  if (frame.type === "relay-cancel" && frame.id) {
    state.active.get(frame.id)?.abort("Original Browser request ended");
    return;
  }
  if (frame.type === "app-socket-message" && frame.id) {
    handleAppSocketMessageFrame(state, frame, frame.id);
    return;
  }
  if (frame.id && handleVncFrame(state, frame, frame.id)) return;
  if (FORWARDABLE_FRAME_TYPES.has(frame.type)) {
    void forwardRelayFrame(state, frame).catch(() =>
      state.end("Native Browser relay scope was not confirmed"),
    );
    return;
  }
  throw new Error("Unsupported Native Browser frame");
}
