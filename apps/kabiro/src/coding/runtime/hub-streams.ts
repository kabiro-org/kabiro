import type { ServerWebSocket } from "bun";
import { decodeStrictBase64 } from "#runtime-kubernetes/frame-transport";
import { readBoundedRequestBody } from "../../platform/server/http";
import {
  type BinaryConnectorFrame,
  type BrowserAppFrame,
  type BrowserAppIdentity,
  browserAppRequestHeaders,
  type ConnectorAuthority,
  type ConnectorMessage,
  createControlledStream,
  encodeBinaryWebSocketMessage,
  MAX_BROWSER_SOCKET_FRAME_BYTES,
  MAX_BROWSER_SOCKET_QUEUE_BYTES,
  parseBrowserAppSocketProtocol,
  type RuntimeProcessEvents,
  type RuntimeSocketData,
  runtimeResponseHeaders,
  scopeAppCookies,
  validateBrowserAppSocketPath,
} from "./hub-frames";

type WS = ServerWebSocket<RuntimeSocketData>;
export type StreamHost = {
  readonly processEvents: RuntimeProcessEvents;
  connector(id: string, role: "parent" | "child"): WS | undefined;
  authority(id: string): ConnectorAuthority | undefined;
  appTarget(id: string, ch: string): string | undefined;
  isIdleClaimed(id: string): boolean;
  sourceConnected(id: string): boolean;
  touch(id: string): void;
  requireBrowserAppChannel(id: string, ch: string): void;
};
const wsTextDecoder = new TextDecoder();
async function readRuntimeHttpBody(request: Request, channel: string): Promise<Buffer | Response> {
  const maxBytes = channel === "source" ? 4 << 20 : 1 << 20;
  const bounded = await readBoundedRequestBody(request, {
    maxBytes,
    timeoutMs: 30_000,
    signal: request.signal,
  });
  if (bounded.ok) return Buffer.from(bounded.bytes);
  if (bounded.reason === "missing") return Buffer.alloc(0);
  return new Response(
    bounded.reason === "too-large" ? "Request body is too large" : "Request body timed out",
    { status: bounded.reason === "too-large" ? 413 : 408 },
  );
}

const STREAM_IDLE_MS = 60_000;

type StreamBase = { attemptID: string; connector: WS };
type SocketStream = StreamBase & {
  kind: "socket";
  socket: WS;
  ready: boolean;
  pending: BrowserAppFrame[];
};
type AppStream = StreamBase & {
  kind: "app";
  channel: string;
  target: string;
  protocol: string;
  ready: boolean;
  bytes: number;
  controller: ReadableStreamDefaultController<BrowserAppFrame>;
  finishReady(protocol?: string, error?: Error): void;
  detach(): void;
};
type HTTPStream = StreamBase & {
  accessToken?: string;
  controller: ReadableStreamDefaultController<Uint8Array>;
  body: ReadableStream<Uint8Array>;
  head: boolean;
  keepsAwake: boolean;
  appPath?: string;
  originScopedCookies?: boolean;
  streaming: boolean;
  headerTimeoutMS: number;
  lastActivityAt: number;
  resolve(response: Response): void;
  reject(error: Error): void;
  timer: Timer;
  onTimeout(): void;
  detach(): void;
};

const sendStreamClose = (connector: WS, streamId: string) => {
  try {
    connector.send(JSON.stringify({ type: "stream-close", streamId }));
  } catch {
    /* Release is final; ignore closed transport. */
  }
};

export class RuntimeStreamManager {
  readonly #channels: StreamHost;
  readonly #browsers = new Map<string, SocketStream | AppStream>();
  readonly #browserStreams = new Map<WS, string>();
  readonly #httpPending = new Map<string, HTTPStream>();
  #appStreamCount = 0;

  constructor(channels: StreamHost) {
    this.#channels = channels;
  }

  #matches(socket: WS, entry: StreamBase, role?: "child") {
    return (
      socket.data.kind === "connector" &&
      (!role || socket.data.role === role) &&
      entry.connector === socket &&
      entry.attemptID === socket.data.attemptID &&
      this.#channels.connector(socket.data.attemptID, role ?? socket.data.role) === socket
    );
  }

  openBrowser(socket: WS) {
    if (socket.data.kind !== "browser") return;
    const { attemptID, channel, path, headers, protocol } = socket.data;
    if (this.#channels.isIdleClaimed(attemptID)) return socket.close(1013, "Runtime is stopping");
    const child = this.#channels.connector(attemptID, "child");
    if (!child) return socket.close(1013, "Runtime is not ready");
    const streamId = crypto.randomUUID();
    this.#browsers.set(streamId, {
      kind: "socket",
      attemptID,
      connector: child,
      socket,
      ready: false,
      pending: [],
    });
    this.#browserStreams.set(socket, streamId);
    if (channel === "terminal" || channel === "ssh") this.#channels.touch(attemptID);
    child.send(
      JSON.stringify({
        type: "websocket-open",
        streamId,
        channel,
        path,
        ...(headers ? { headers } : {}),
        ...(protocol ? { protocol } : {}),
      }),
    );
  }

  async openBrowserApp(
    attemptID: string,
    channel: string,
    request: Request,
    path: string,
    { actorUID, generation, target }: BrowserAppIdentity,
  ) {
    request.signal.throwIfAborted();
    const child = this.#channels.connector(attemptID, "child");
    if (!child) throw new Error("Browser App WebSocket requires its original Child");
    this.#channels.requireBrowserAppChannel(attemptID, channel);
    const live = this.#channels.authority(attemptID);
    if (
      child.data.kind !== "connector" ||
      child.data.generation !== generation ||
      !live ||
      live.actorUID !== actorUID ||
      live.generation !== generation ||
      this.#channels.appTarget(attemptID, channel) !== target ||
      this.#channels.isIdleClaimed(attemptID)
    )
      throw new Error("Browser App WebSocket execution changed");
    if (request.method !== "GET" || this.#appStreamCount >= 32)
      throw new Error("Browser App WebSocket is not available");
    validateBrowserAppSocketPath(path);
    const context = browserAppRequestHeaders(request.headers);
    const selected = parseBrowserAppSocketProtocol(request.headers);
    const streamId = crypto.randomUUID();
    const ready = Promise.withResolvers<string>();
    void ready.promise.catch(() => {});
    const { stream: messages, controller } = createControlledStream<BrowserAppFrame>(
      () => this.#closeAppStream(streamId),
      {
        highWaterMark: MAX_BROWSER_SOCKET_QUEUE_BYTES,
        size: (v) => Math.max(v?.data.byteLength ?? 1, MAX_BROWSER_SOCKET_QUEUE_BYTES / 16),
      },
    );
    const abort = () => this.#closeAppStream(streamId, "Browser App WebSocket was cancelled");
    request.signal.addEventListener("abort", abort, { once: true });
    const readyTimer = setTimeout(
      () => this.#closeAppStream(streamId, "Browser App WebSocket was not ready"),
      25_000,
    );
    let readySettled = false;
    const entry: AppStream = {
      kind: "app",
      attemptID,
      connector: child,
      channel,
      target,
      protocol: selected,
      ready: false,
      bytes: 0,
      controller,
      finishReady: (protocol, err) => {
        if (readySettled) return;
        readySettled = true;
        clearTimeout(readyTimer);
        if (err) ready.reject(err);
        else ready.resolve(protocol ?? "");
      },
      detach: () => request.signal.removeEventListener("abort", abort),
    };
    this.#browsers.set(streamId, entry);
    this.#appStreamCount++;
    const transmit = (encoded: string | Uint8Array) => {
      if (this.#browsers.get(streamId) !== entry) throw new Error("Browser App WebSocket ended");
      const len = typeof encoded === "string" ? Buffer.byteLength(encoded) : encoded.byteLength;
      if (
        child.getBufferedAmount() + len > MAX_BROWSER_SOCKET_QUEUE_BYTES ||
        child.send(encoded) === 0
      )
        throw new Error("Browser App WebSocket send was not confirmed");
    };
    try {
      transmit(
        JSON.stringify({
          type: "websocket-open",
          streamId,
          channel,
          path,
          ...context,
          ...(selected ? { protocol: selected } : {}),
        }),
      );
      const protocol = await ready.promise;
      return {
        protocol,
        messages,
        send: async (messageType: 1 | 2, data: Uint8Array) => {
          if (![1, 2].includes(messageType) || data.byteLength > MAX_BROWSER_SOCKET_FRAME_BYTES) {
            this.#closeAppStream(streamId, "Browser App WebSocket frame exceeds its bound");
            throw new Error("Browser App WebSocket frame exceeds its bound");
          }
          try {
            transmit(encodeBinaryWebSocketMessage(streamId, messageType, data));
          } catch (cause) {
            this.#closeAppStream(streamId, "Browser App WebSocket authority ended");
            throw cause;
          }
        },
        close: () => this.#closeAppStream(streamId),
      };
    } catch (cause) {
      this.#closeAppStream(streamId, "Browser App WebSocket was not admitted");
      throw cause;
    }
  }

  checkBrowserApps(attemptID: string) {
    for (const [id, e] of this.#browsers) {
      if (
        e.kind === "app" &&
        e.attemptID === attemptID &&
        (this.#channels.connector(attemptID, "child") !== e.connector ||
          this.#channels.appTarget(attemptID, e.channel) !== e.target ||
          this.#channels.isIdleClaimed(attemptID))
      )
        this.#closeAppStream(id, "Browser App WebSocket execution changed");
    }
  }

  closeBrowserApps(attemptID: string, reason: string, connector?: WS) {
    for (const [id, e] of this.#browsers)
      if (
        e.kind === "app" &&
        e.attemptID === attemptID &&
        (!connector || e.connector === connector)
      )
        this.#closeAppStream(id, reason);
  }

  messageBrowser(socket: WS, raw: string | Uint8Array) {
    if (socket.data.kind !== "browser") return;
    if (
      (socket.data.channel === "terminal" || socket.data.channel === "ssh") &&
      typeof raw !== "string"
    )
      this.#channels.touch(socket.data.attemptID);
    const id = this.#browserStreams.get(socket);
    const child = this.#channels.connector(socket.data.attemptID, "child");
    const stream = id ? this.#browsers.get(id) : undefined;
    if (!id || !child || stream?.kind !== "socket") return;
    const messageType: 1 | 2 = typeof raw === "string" ? 1 : 2;
    const payload = typeof raw === "string" ? Buffer.from(raw, "utf8") : raw;
    if (stream.ready) child.send(encodeBinaryWebSocketMessage(id, messageType, payload));
    else if (stream.pending.length < 16)
      stream.pending.push({
        messageType,
        data: typeof raw === "string" ? payload : Uint8Array.from(payload),
      });
    else stream.socket.close(1009, "Too many frames before channel readiness");
  }

  closeBrowser(socket: WS) {
    if (socket.data.kind !== "browser") return;
    const id = this.#browserStreams.get(socket);
    if (id) {
      const child = this.#channels.connector(socket.data.attemptID, "child");
      if (child) sendStreamClose(child, id);
      this.#browsers.delete(id);
    }
    this.#browserStreams.delete(socket);
  }

  async requestHTTP(
    attemptID: string,
    channel: string,
    request: Request,
    path: string,
    requestHeaders: () => { headers: Record<string, string>; appAuthorization?: string },
    accessToken?: string,
    appCookies?: () => { appPath?: string; originScopedCookies?: boolean },
  ) {
    const unavailable = (body: string) =>
      new Response(body, { status: 503, headers: { "x-kabiro-runtime-unavailable": "1" } });
    if (this.#channels.isIdleClaimed(attemptID)) return unavailable("Runtime is stopping");
    const child = this.#channels.connector(attemptID, channel === "source" ? "parent" : "child");
    if (!child) return unavailable("Runtime is not ready");
    if (channel === "source" && !this.#channels.sourceConnected(attemptID))
      return new Response("Native Source protocol is unavailable", { status: 503 });
    const body =
      request.method === "GET" || request.method === "HEAD" || !request.body
        ? Buffer.alloc(0)
        : await readRuntimeHttpBody(request, channel);
    if (body instanceof Response) return body;
    if (request.signal.aborted) throw new Error("Runtime request was cancelled");
    const streamId = crypto.randomUUID();
    const keepsAwake =
      request.headers.get("sec-fetch-mode") === "navigate" ||
      !["GET", "HEAD", "OPTIONS"].includes(request.method);
    const headerTimeoutMS =
      channel !== "source" && channel !== "agent" && keepsAwake && request.method === "GET"
        ? 120_000
        : 60_000;
    const { promise, resolve, reject } = Promise.withResolvers<Response>();
    const { stream: responseBody, controller } = createControlledStream<Uint8Array>(
      () => {
        const e = this.#httpPending.get(streamId);
        if (e) this.#releaseHTTP(streamId, e);
        sendStreamClose(child, streamId);
      },
      { highWaterMark: 2 << 20, size: (chunk) => chunk?.byteLength ?? 0 },
    );
    const abort = () => {
      const e = this.#httpPending.get(streamId);
      if (e) this.#failHTTP(streamId, e, "Runtime request was cancelled");
    };
    request.signal.addEventListener("abort", abort, { once: true });
    const onTimeout = () => {
      if (this.#httpPending.get(streamId) !== entry) return;
      const rem = entry.streaming ? STREAM_IDLE_MS - (Date.now() - entry.lastActivityAt) : 0;
      if (rem > 0) {
        entry.timer = setTimeout(onTimeout, rem);
        return;
      }
      this.#failHTTP(
        streamId,
        entry,
        entry.streaming ? "Runtime response timed out" : "Runtime request timed out",
      );
    };
    const entry: HTTPStream = {
      attemptID,
      connector: child,
      ...(accessToken ? { accessToken } : {}),
      controller,
      body: responseBody,
      head: request.method === "HEAD",
      keepsAwake,
      ...appCookies?.(),
      streaming: false,
      headerTimeoutMS,
      lastActivityAt: Date.now(),
      resolve,
      reject,
      timer: setTimeout(onTimeout, headerTimeoutMS),
      onTimeout,
      detach: () => request.signal.removeEventListener("abort", abort),
    };
    this.#httpPending.set(streamId, entry);
    try {
      if (
        child.send(
          JSON.stringify({
            type: "http-request",
            streamId,
            channel,
            method: request.method,
            path,
            ...requestHeaders(),
            data: body.toString("base64"),
          }),
        ) === 0
      )
        throw new Error("Connector send failed");
      if (keepsAwake) this.#channels.touch(attemptID);
    } catch (cause) {
      const pending = this.#httpPending.get(streamId);
      if (pending)
        this.#failHTTP(
          streamId,
          pending,
          cause instanceof Error ? cause.message : "Connector send failed",
        );
    }
    return promise;
  }

  #resolveHTTPHeaders(id: string, entry: HTTPStream, msg: ConnectorMessage) {
    if (entry.streaming) return;
    try {
      const status = msg.status ?? 502;
      const res = new Response(entry.head || [204, 205, 304].includes(status) ? null : entry.body, {
        status,
        headers: runtimeResponseHeaders(msg),
      });
      entry.resolve(
        entry.appPath ? scopeAppCookies(res, entry.appPath, entry.originScopedCookies) : res,
      );
      entry.streaming = true;
      entry.lastActivityAt = Date.now();
      if (entry.headerTimeoutMS > STREAM_IDLE_MS) {
        clearTimeout(entry.timer);
        entry.timer = setTimeout(entry.onTimeout, STREAM_IDLE_MS);
      }
    } catch {
      this.#failHTTP(id, entry, "Invalid runtime response");
    }
  }

  #deliverHTTPChunk(id: string, entry: HTTPStream, chunk: Uint8Array) {
    if (
      !entry.streaming ||
      chunk.byteLength > 64 << 10 ||
      chunk.byteLength > (entry.controller.desiredSize ?? 0)
    )
      return this.#failHTTP(id, entry, "Runtime response consumer is too slow");
    if (!entry.head && chunk.byteLength > 0) entry.controller.enqueue(chunk);
    entry.lastActivityAt = Date.now();
  }

  #deliverAppWS(id: string, entry: AppStream, messageType: number | undefined, data: Uint8Array) {
    if (
      !entry.ready ||
      (messageType !== 1 && messageType !== 2) ||
      data.byteLength > MAX_BROWSER_SOCKET_FRAME_BYTES ||
      entry.bytes + data.byteLength > 4 << 20 ||
      Math.max(1, data.byteLength) > (entry.controller.desiredSize ?? 0)
    )
      return this.#closeAppStream(id, "Browser App WebSocket output exceeds its bound");
    entry.bytes += data.byteLength;
    entry.controller.enqueue({ messageType, data });
  }

  handleBinaryFrame(socket: WS, frame: BinaryConnectorFrame) {
    const id = frame.streamId;
    if (frame.type === "stream-data") {
      const e = this.#httpPending.get(id);
      if (e && this.#matches(socket, e)) this.#deliverHTTPChunk(id, e, frame.payload);
      return;
    }
    const e = this.#browsers.get(id);
    if (!e || !this.#matches(socket, e, "child")) return;
    if (e.kind === "app") this.#deliverAppWS(id, e, frame.messageType, frame.payload);
    else
      e.socket.send(frame.messageType === 1 ? wsTextDecoder.decode(frame.payload) : frame.payload);
  }

  #handleAppMsg(id: string, e: AppStream, msg: ConnectorMessage) {
    try {
      if (msg.type === "websocket-ready") {
        if (e.ready || (msg.protocol && msg.protocol !== e.protocol))
          throw new Error("Browser App WebSocket readiness changed");
        e.ready = true;
        e.finishReady(msg.protocol);
      } else if (msg.type === "websocket-message") {
        this.#deliverAppWS(
          id,
          e,
          msg.messageType,
          decodeStrictBase64(
            msg.data,
            MAX_BROWSER_SOCKET_FRAME_BYTES,
            "Browser App WebSocket output exceeds its bound",
          ),
        );
      } else if (msg.type === "stream-close") this.#closeAppStream(id);
      else if (msg.type === "stream-error") this.#closeAppStream(id, "Browser App WebSocket ended");
    } catch {
      this.#closeAppStream(id, "Browser App WebSocket output was not confirmed");
    }
  }

  #handleSocketMsg(socket: WS, id: string, e: SocketStream, msg: ConnectorMessage) {
    if (msg.type === "websocket-ready") {
      if (e.ready) return;
      e.ready = true;
      if (e.socket.data.kind === "browser" && e.socket.data.channel === "terminal")
        e.socket.send(JSON.stringify({ type: "terminal-ready" }));
      for (const f of e.pending)
        socket.send(encodeBinaryWebSocketMessage(id, f.messageType, f.data));
      e.pending.length = 0;
    } else if (msg.type === "websocket-message" && msg.data) {
      const data = Buffer.from(msg.data, "base64");
      e.socket.send(msg.messageType === 1 ? wsTextDecoder.decode(data) : data);
    } else if (msg.type === "stream-close" || msg.type === "stream-error")
      e.socket.close(msg.type === "stream-error" ? 1011 : 1000, msg.error);
  }

  handleStreamMessage(socket: WS, msg: ConnectorMessage) {
    if (socket.data.kind !== "connector" || !msg.streamId) return;
    const id = msg.streamId;
    const http = this.#httpPending.get(id);
    if (http) {
      if (!this.#matches(socket, http)) return;
      if (msg.type === "http-response") this.#resolveHTTPHeaders(id, http, msg);
      else if (msg.type === "stream-data" && msg.data)
        this.#deliverHTTPChunk(id, http, Buffer.from(msg.data, "base64"));
      else if (msg.type === "stream-end") {
        if (!http.streaming) this.#failHTTP(id, http, "Runtime response has no headers");
        else {
          this.#releaseHTTP(id, http);
          http.controller.close();
        }
      } else if (msg.type === "stream-error")
        this.#failHTTP(id, http, msg.error ?? "Runtime request failed");
      return;
    }
    const e = this.#browsers.get(id);
    if (!e || !this.#matches(socket, e, "child")) return;
    if (e.kind === "app") this.#handleAppMsg(id, e, msg);
    else this.#handleSocketMsg(socket, id, e, msg);
  }

  revokeAccess(accessToken: string) {
    for (const [id, e] of this.#browsers) {
      if (
        e.kind === "socket" &&
        e.socket.data.kind === "browser" &&
        e.socket.data.accessToken === accessToken
      ) {
        e.socket.close(1008, "Runtime access revoked");
        this.closeBrowser(e.socket);
        this.#browsers.delete(id);
      }
    }
    for (const [id, e] of this.#httpPending)
      if (e.accessToken === accessToken) this.#failHTTP(id, e, "Runtime access revoked");
  }

  attended = (id: string) =>
    [...this.#browsers.values()].some((e) => e.attemptID === id) ||
    [...this.#httpPending.values()].some((e) => e.attemptID === id);
  hasAwakeHTTP = (id: string) =>
    [...this.#httpPending.values()].some((e) => e.attemptID === id && e.keepsAwake);

  failAttemptStreams(attemptID: string, message: string, connector?: WS) {
    if (!connector || (connector.data.kind === "connector" && connector.data.role === "child"))
      this.#channels.processEvents.closeAttempt(attemptID);
    for (const [id, e] of this.#browsers) {
      if (e.attemptID !== attemptID || (connector && e.connector !== connector)) continue;
      if (e.kind === "app") this.#closeAppStream(id, message);
      else {
        e.socket.close(1012, message);
        this.#browsers.delete(id);
        this.#browserStreams.delete(e.socket);
      }
    }
    for (const [id, e] of this.#httpPending)
      if (e.attemptID === attemptID && (!connector || e.connector === connector))
        this.#failHTTP(id, e, message);
  }

  #closeAppStream(id: string, reason?: string) {
    const e = this.#browsers.get(id);
    if (e?.kind !== "app") return;
    this.#browsers.delete(id);
    this.#appStreamCount = Math.max(0, this.#appStreamCount - 1);
    e.detach();
    if (!e.ready) e.finishReady(undefined, new Error(reason ?? "Browser App WebSocket ended"));
    try {
      if (reason) e.controller.error(new Error(reason));
      else e.controller.close();
    } catch {
      /* Consumer may already have cancelled. */
    }
    sendStreamClose(e.connector, id);
  }

  #releaseHTTP(id: string, e: HTTPStream) {
    clearTimeout(e.timer);
    e.detach();
    this.#httpPending.delete(id);
  }

  #failHTTP(id: string, e: HTTPStream, message: string) {
    this.#releaseHTTP(id, e);
    const error = new Error(message);
    if (e.streaming) e.controller.error(error);
    else e.reject(error);
    sendStreamClose(e.connector, id);
  }
}
