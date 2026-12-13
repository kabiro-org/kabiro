import type { ServerWebSocket } from "bun";
import type { RuntimeChannelState } from "./hub-channels";
import {
  type BrowserAppFrame,
  type BrowserAppIdentity,
  browserAppRequestHeaders,
  type ConnectorMessage,
  createControlledStream,
  MAX_BROWSER_SOCKET_FRAME_BYTES,
  MAX_BROWSER_SOCKET_QUEUE_BYTES,
  parseBrowserAppSocketProtocol,
  type RuntimeSocketData,
  runtimeResponseHeaders,
  scopeAppCookies,
  validateBrowserAppSocketPath,
} from "./hub-frames";

type BrowserSocketFrame = { messageType: 1 | 2; data: string };

type SocketStream = {
  kind: "socket";
  attemptID: string;
  connector: ServerWebSocket<RuntimeSocketData>;
  socket: ServerWebSocket<RuntimeSocketData>;
  ready: boolean;
  pending: BrowserSocketFrame[];
};

type AppStream = {
  kind: "app";
  attemptID: string;
  connector: ServerWebSocket<RuntimeSocketData>;
  protocol: string;
  ready: boolean;
  bytes: number;
  controller: ReadableStreamDefaultController<BrowserAppFrame>;
  resolve?: (protocol: string) => void;
  reject?: (error: Error) => void;
  timer?: Timer;
  detach(): void;
  assertCurrent(): void;
};

type WebSocketStream = SocketStream | AppStream;

type HTTPStream = {
  attemptID: string;
  connector: ServerWebSocket<RuntimeSocketData>;
  accessToken?: string;
  controller: ReadableStreamDefaultController<Uint8Array>;
  body: ReadableStream<Uint8Array>;
  head: boolean;
  keepsAwake: boolean;
  appPath?: string;
  originScopedCookies?: boolean;
  streaming: boolean;
  resolve(response: Response): void;
  reject(error: Error): void;
  timer: Timer;
  detach(): void;
};

export class RuntimeStreamManager {
  readonly #channels: RuntimeChannelState;
  readonly #browsers = new Map<string, WebSocketStream>();
  readonly #browserStreams = new Map<ServerWebSocket<RuntimeSocketData>, string>();
  readonly #httpPending = new Map<string, HTTPStream>();
  #appStreamCount = 0;

  constructor(channels: RuntimeChannelState) {
    this.#channels = channels;
  }

  openBrowser(socket: ServerWebSocket<RuntimeSocketData>) {
    if (socket.data.kind !== "browser") return;
    if (this.#channels.isIdleClaimed(socket.data.attemptID)) {
      socket.close(1013, "Runtime is stopping");
      return;
    }
    const child = this.#channels.connector(socket.data.attemptID, "child");
    if (!child) {
      socket.close(1013, "Runtime is not ready");
      return;
    }
    const streamID = crypto.randomUUID();
    this.#browsers.set(streamID, {
      kind: "socket",
      attemptID: socket.data.attemptID,
      connector: child,
      socket,
      ready: false,
      pending: [],
    });
    this.#browserStreams.set(socket, streamID);
    if (socket.data.channel === "terminal" || socket.data.channel === "ssh")
      this.#channels.touch(socket.data.attemptID);
    child.send(
      JSON.stringify({
        type: "websocket-open",
        streamId: streamID,
        channel: socket.data.channel,
        path: socket.data.path,
        ...(socket.data.headers ? { headers: socket.data.headers } : {}),
        ...(socket.data.protocol ? { protocol: socket.data.protocol } : {}),
      }),
    );
  }

  // Isolated Browser App WebSockets share the Child websocket-* stream protocol.
  // Initial authorization runs before opening; push revocation + live identity checks
  // terminate streams without per-frame DB lock callbacks.
  async openBrowserApp(
    attemptID: string,
    channel: string,
    request: Request,
    path: string,
    identity: BrowserAppIdentity,
    beforeSend?: (send: () => void) => Promise<void>,
  ) {
    const expected = { ...identity };
    const child = this.#channels.connector(attemptID, "child");
    if (!child) throw new Error("Browser App WebSocket requires its original Child");
    const authority = this.#channels.authority(attemptID);
    const assertCurrent = () => {
      request.signal.throwIfAborted();
      this.#channels.requireBrowserAppChannel(attemptID, channel);
      const live = this.#channels.authority(attemptID);
      if (
        !authority ||
        !live ||
        this.#channels.connector(attemptID, "child") !== child ||
        live.actorUID !== authority.actorUID ||
        live.generation !== authority.generation ||
        live.parentHash !== authority.parentHash ||
        live.childHash !== authority.childHash ||
        authority.actorUID !== expected.actorUID ||
        authority.generation !== expected.generation ||
        child.data.kind !== "connector" ||
        child.data.generation !== expected.generation ||
        this.#channels.appTarget(attemptID, channel) !== expected.target ||
        this.#channels.isIdleClaimed(attemptID)
      )
        throw new Error("Browser App WebSocket execution changed");
    };
    assertCurrent();
    if (request.method !== "GET" || this.#appStreamCount >= 32)
      throw new Error("Browser App WebSocket is not available");
    validateBrowserAppSocketPath(path);
    const context = browserAppRequestHeaders(request.headers);
    const selected = parseBrowserAppSocketProtocol(request.headers);
    const streamID = crypto.randomUUID();
    const ready = Promise.withResolvers<string>();
    void ready.promise.catch(() => {});
    const { stream: messages, controller } = createControlledStream<BrowserAppFrame>(
      () => this.#closeAppStream(streamID),
      {
        highWaterMark: MAX_BROWSER_SOCKET_QUEUE_BYTES,
        size: (v) => Math.max(v?.data.byteLength ?? 1, MAX_BROWSER_SOCKET_QUEUE_BYTES / 16),
      },
    );
    const abort = () => this.#closeAppStream(streamID, "Browser App WebSocket was cancelled");
    request.signal.addEventListener("abort", abort, { once: true });
    const entry: AppStream = {
      kind: "app",
      attemptID,
      connector: child,
      protocol: selected,
      ready: false,
      bytes: 0,
      controller,
      resolve: ready.resolve,
      reject: ready.reject,
      timer: setTimeout(
        () => this.#closeAppStream(streamID, "Browser App WebSocket was not ready"),
        25_000,
      ),
      detach: () => request.signal.removeEventListener("abort", abort),
      assertCurrent,
    };
    this.#browsers.set(streamID, entry);
    this.#appStreamCount++;
    const transmit = (frame: object) => {
      assertCurrent();
      if (this.#browsers.get(streamID) !== entry) throw new Error("Browser App WebSocket ended");
      const encoded = JSON.stringify(frame);
      if (
        child.getBufferedAmount() + Buffer.byteLength(encoded) > MAX_BROWSER_SOCKET_QUEUE_BYTES ||
        child.send(encoded) === 0
      )
        throw new Error("Browser App WebSocket send was not confirmed");
    };
    let dispatched = false;
    const dispatchOpen = () => {
      if (dispatched) throw new Error("Browser App WebSocket was already dispatched");
      dispatched = true;
      transmit({
        type: "websocket-open",
        streamId: streamID,
        channel,
        path,
        ...context,
        ...(selected ? { protocol: selected } : {}),
      });
    };
    try {
      if (beforeSend) await beforeSend(dispatchOpen);
      else dispatchOpen();
      if (!dispatched) throw new Error("Browser App WebSocket was not admitted");
      const protocol = await ready.promise;
      assertCurrent();
      return {
        protocol,
        messages,
        send: async (messageType: 1 | 2, data: Uint8Array) => {
          if (![1, 2].includes(messageType) || data.byteLength > MAX_BROWSER_SOCKET_FRAME_BYTES) {
            this.#closeAppStream(streamID, "Browser App WebSocket frame exceeds its bound");
            throw new Error("Browser App WebSocket frame exceeds its bound");
          }
          const encoded = Buffer.from(data).toString("base64");
          try {
            transmit({
              type: "websocket-message",
              streamId: streamID,
              messageType,
              data: encoded,
            });
          } catch (cause) {
            this.#closeAppStream(streamID, "Browser App WebSocket authority ended");
            throw cause;
          }
        },
        close: () => this.#closeAppStream(streamID),
      };
    } catch (cause) {
      this.#closeAppStream(streamID, "Browser App WebSocket was not admitted");
      throw cause;
    }
  }

  checkBrowserApps(attemptID: string) {
    for (const [streamID, entry] of this.#browsers) {
      if (entry.kind !== "app" || entry.attemptID !== attemptID) continue;
      try {
        entry.assertCurrent();
      } catch {
        this.#closeAppStream(streamID, "Browser App WebSocket execution changed");
      }
    }
  }

  closeBrowserApps(
    attemptID: string,
    reason: string,
    connector?: ServerWebSocket<RuntimeSocketData>,
  ) {
    for (const [streamID, entry] of this.#browsers) {
      if (
        entry.kind === "app" &&
        entry.attemptID === attemptID &&
        (!connector || entry.connector === connector)
      )
        this.#closeAppStream(streamID, reason);
    }
  }

  messageBrowser(socket: ServerWebSocket<RuntimeSocketData>, raw: string | Buffer) {
    if (socket.data.kind !== "browser") return;
    if (
      (socket.data.channel === "terminal" || socket.data.channel === "ssh") &&
      Buffer.isBuffer(raw)
    )
      this.#channels.touch(socket.data.attemptID);
    const streamID = this.#browserStreams.get(socket);
    const child = this.#channels.connector(socket.data.attemptID, "child");
    const stream = streamID ? this.#browsers.get(streamID) : undefined;
    if (!streamID || !child || stream?.kind !== "socket") return;
    const frame: BrowserSocketFrame = {
      messageType: typeof raw === "string" ? 1 : 2,
      data: Buffer.from(raw).toString("base64"),
    };
    if (stream.ready)
      child.send(JSON.stringify({ type: "websocket-message", streamId: streamID, ...frame }));
    else if (stream.pending.length < 16) stream.pending.push(frame);
    else stream.socket.close(1009, "Too many frames before channel readiness");
  }

  closeBrowser(socket: ServerWebSocket<RuntimeSocketData>) {
    if (socket.data.kind !== "browser") return;
    const streamID = this.#browserStreams.get(socket);
    if (streamID) {
      this.#channels
        .connector(socket.data.attemptID, "child")
        ?.send(JSON.stringify({ type: "stream-close", streamId: streamID }));
      this.#browsers.delete(streamID);
    }
    this.#browserStreams.delete(socket);
  }

  async requestHTTP(
    attemptID: string,
    channel: string,
    request: Request,
    path: string,
    requestHeaders: () => { headers: Record<string, string>; appAuthorization?: string },
    beforeSend?: (send: () => void) => Promise<void>,
    accessToken?: string,
    appCookies?: () => { appPath?: string; originScopedCookies?: boolean },
  ) {
    if (this.#channels.isIdleClaimed(attemptID))
      return new Response("Runtime is stopping", {
        status: 503,
        headers: { "x-kabiro-runtime-unavailable": "1" },
      });
    const connectorRole = channel === "source" ? "parent" : "child";
    const child = this.#channels.connector(attemptID, connectorRole);
    if (!child)
      return new Response("Runtime is not ready", {
        status: 503,
        headers: { "x-kabiro-runtime-unavailable": "1" },
      });
    if (channel === "source" && !this.#channels.sourceConnected(attemptID))
      return new Response("Native Source protocol is unavailable", { status: 503 });
    const body =
      request.method === "GET" || request.method === "HEAD"
        ? Buffer.alloc(0)
        : Buffer.from(await request.arrayBuffer());
    if (body.length > (channel === "source" ? 4 << 20 : 1 << 20))
      return new Response("Request body is too large", { status: 413 });
    if (request.signal.aborted) throw new Error("Runtime request was cancelled");
    const streamID = crypto.randomUUID();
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
        const entry = this.#httpPending.get(streamID);
        if (entry) this.#releaseHTTP(streamID, entry);
        child.send(JSON.stringify({ type: "stream-close", streamId: streamID }));
      },
      { highWaterMark: 1 << 20, size: (chunk) => chunk?.byteLength ?? 0 },
    );
    const abort = () => {
      const entry = this.#httpPending.get(streamID);
      if (entry) this.#failHTTP(streamID, entry, "Runtime request was cancelled");
    };
    request.signal.addEventListener("abort", abort, { once: true });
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
      resolve,
      reject,
      timer: setTimeout(
        () => this.#failHTTP(streamID, entry, "Runtime request timed out"),
        headerTimeoutMS,
      ),
      detach: () => request.signal.removeEventListener("abort", abort),
    };
    this.#httpPending.set(streamID, entry);
    const send = () => {
      if (this.#channels.isIdleClaimed(attemptID)) throw new Error("Runtime is stopping");
      if (!this.#httpPending.has(streamID)) throw new Error("Runtime request is no longer pending");
      if (request.signal.aborted) throw new Error("Runtime request was cancelled");
      if (this.#channels.connector(attemptID, connectorRole) !== child)
        throw new Error("Runtime connection changed before dispatch");
      if (channel === "source" && !this.#channels.sourceConnected(attemptID))
        throw new Error("Native Source protocol is unavailable");
      if (
        child.send(
          JSON.stringify({
            type: "http-request",
            streamId: streamID,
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
    };
    const forward = async () => {
      if (beforeSend) await beforeSend(send);
      else send();
    };
    void forward().catch((cause: unknown) => {
      const pending = this.#httpPending.get(streamID);
      if (pending)
        this.#failHTTP(
          streamID,
          pending,
          cause instanceof Error ? cause.message : "Connector send failed",
        );
    });
    return promise;
  }

  #resolveHTTPHeaders(streamID: string, entry: HTTPStream, message: ConnectorMessage) {
    if (entry.streaming) return;
    try {
      const status = message.status ?? 502;
      const response = new Response(
        entry.head || [204, 205, 304].includes(status) ? null : entry.body,
        { status, headers: runtimeResponseHeaders(message) },
      );
      entry.resolve(
        entry.appPath
          ? scopeAppCookies(response, entry.appPath, entry.originScopedCookies)
          : response,
      );
      entry.streaming = true;
    } catch {
      this.#failHTTP(streamID, entry, "Invalid runtime response");
    }
  }

  #handleHTTPMessage(
    socket: ServerWebSocket<RuntimeSocketData>,
    streamID: string,
    message: ConnectorMessage,
  ): boolean {
    const entry = this.#httpPending.get(streamID);
    if (!entry) return false;
    if (
      socket.data.kind !== "connector" ||
      entry.connector !== socket ||
      entry.attemptID !== socket.data.attemptID ||
      this.#channels.connector(socket.data.attemptID, socket.data.role) !== socket
    )
      return true;
    if (message.type === "http-response") {
      this.#resolveHTTPHeaders(streamID, entry, message);
    } else if (message.type === "stream-data" && message.data) {
      const chunk = Buffer.from(message.data, "base64");
      if (
        !entry.streaming ||
        chunk.byteLength > 64 << 10 ||
        chunk.byteLength > (entry.controller.desiredSize ?? 0)
      ) {
        this.#failHTTP(streamID, entry, "Runtime response consumer is too slow");
        return true;
      }
      if (!entry.head) entry.controller.enqueue(chunk);
      clearTimeout(entry.timer);
      entry.timer = setTimeout(
        () => this.#failHTTP(streamID, entry, "Runtime response timed out"),
        60_000,
      );
    } else if (message.type === "stream-end") {
      if (!entry.streaming) this.#failHTTP(streamID, entry, "Runtime response has no headers");
      else {
        this.#releaseHTTP(streamID, entry);
        entry.controller.close();
      }
    } else if (message.type === "stream-error") {
      this.#failHTTP(streamID, entry, message.error ?? "Runtime request failed");
    }
    return true;
  }

  #handleAppStreamMessage(streamID: string, entry: AppStream, message: ConnectorMessage) {
    try {
      entry.assertCurrent();
      if (message.type === "websocket-ready") {
        if (entry.ready || (message.protocol && message.protocol !== entry.protocol))
          throw new Error("Browser App WebSocket readiness changed");
        if (entry.timer) clearTimeout(entry.timer);
        delete entry.timer;
        entry.ready = true;
        const resolve = entry.resolve;
        delete entry.resolve;
        delete entry.reject;
        resolve?.(message.protocol ?? "");
      } else if (message.type === "websocket-message") {
        const data = Buffer.from(message.data ?? "", "base64");
        if (
          !entry.ready ||
          (message.messageType !== 1 && message.messageType !== 2) ||
          data.toString("base64") !== (message.data ?? "") ||
          data.byteLength > MAX_BROWSER_SOCKET_FRAME_BYTES ||
          entry.bytes + data.byteLength > 16 << 20 ||
          // Count empty frames as well, so they cannot make an unbounded queue.
          Math.max(1, data.byteLength) > (entry.controller.desiredSize ?? 0)
        )
          throw new Error("Browser App WebSocket output exceeds its bound");
        entry.bytes += data.byteLength;
        entry.controller.enqueue({ messageType: message.messageType, data });
      } else if (message.type === "stream-close") {
        this.#closeAppStream(streamID);
      } else if (message.type === "stream-error") {
        // App/infrastructure diagnostics can contain credentials.
        this.#closeAppStream(streamID, "Browser App WebSocket ended");
      }
    } catch {
      this.#closeAppStream(streamID, "Browser App WebSocket output was not confirmed");
    }
  }

  #handleSocketStreamMessage(
    socket: ServerWebSocket<RuntimeSocketData>,
    streamID: string,
    entry: SocketStream,
    message: ConnectorMessage,
  ) {
    if (message.type === "websocket-ready") {
      if (entry.ready) return;
      entry.ready = true;
      if (entry.socket.data.kind === "browser" && entry.socket.data.channel === "terminal")
        entry.socket.send(JSON.stringify({ type: "terminal-ready" }));
      for (const frame of entry.pending)
        socket.send(JSON.stringify({ type: "websocket-message", streamId: streamID, ...frame }));
      entry.pending.length = 0;
    } else if (message.type === "websocket-message" && message.data) {
      const data = Buffer.from(message.data, "base64");
      entry.socket.send(message.messageType === 1 ? data.toString() : data);
    } else if (message.type === "stream-close" || message.type === "stream-error") {
      entry.socket.close(message.type === "stream-error" ? 1011 : 1000, message.error);
    }
  }

  handleStreamMessage(socket: ServerWebSocket<RuntimeSocketData>, message: ConnectorMessage) {
    if (socket.data.kind !== "connector" || !message.streamId) return;
    const streamID = message.streamId;
    if (this.#handleHTTPMessage(socket, streamID, message)) return;
    const entry = this.#browsers.get(streamID);
    if (
      !entry ||
      socket.data.role !== "child" ||
      entry.attemptID !== socket.data.attemptID ||
      entry.connector !== socket ||
      this.#channels.connector(socket.data.attemptID, "child") !== socket
    )
      return;
    if (entry.kind === "app") this.#handleAppStreamMessage(streamID, entry, message);
    else this.#handleSocketStreamMessage(socket, streamID, entry, message);
  }

  revokeAccess(accessToken: string) {
    for (const [streamID, entry] of this.#browsers) {
      if (
        entry.kind === "socket" &&
        entry.socket.data.kind === "browser" &&
        entry.socket.data.accessToken === accessToken
      ) {
        entry.socket.close(1008, "Runtime access revoked");
        this.closeBrowser(entry.socket);
        this.#browsers.delete(streamID);
      }
    }
    for (const [streamID, entry] of this.#httpPending)
      if (entry.accessToken === accessToken)
        this.#failHTTP(streamID, entry, "Runtime access revoked");
  }

  attended(attemptID: string) {
    for (const entry of this.#browsers.values()) if (entry.attemptID === attemptID) return true;
    for (const entry of this.#httpPending.values()) if (entry.attemptID === attemptID) return true;
    return false;
  }

  hasAwakeHTTP(attemptID: string) {
    for (const entry of this.#httpPending.values())
      if (entry.attemptID === attemptID && entry.keepsAwake) return true;
    return false;
  }

  failAttemptStreams(
    attemptID: string,
    message: string,
    connector?: ServerWebSocket<RuntimeSocketData>,
  ) {
    if (!connector || (connector.data.kind === "connector" && connector.data.role === "child"))
      this.#channels.processEvents.closeAttempt(attemptID);
    for (const [streamID, entry] of this.#browsers) {
      if (entry.attemptID !== attemptID || (connector && entry.connector !== connector)) continue;
      if (entry.kind === "app") {
        this.#closeAppStream(streamID, message);
      } else {
        entry.socket.close(1012, message);
        this.#browsers.delete(streamID);
        this.#browserStreams.delete(entry.socket);
      }
    }
    for (const [streamID, entry] of this.#httpPending)
      if (entry.attemptID === attemptID && (!connector || entry.connector === connector))
        this.#failHTTP(streamID, entry, message);
  }

  #closeAppStream(streamID: string, reason?: string) {
    const entry = this.#browsers.get(streamID);
    if (entry?.kind !== "app") return;
    this.#browsers.delete(streamID);
    this.#appStreamCount = Math.max(0, this.#appStreamCount - 1);
    entry.detach();
    if (!entry.ready) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject?.(new Error(reason ?? "Browser App WebSocket ended"));
    }
    try {
      if (reason) entry.controller.error(new Error(reason));
      else entry.controller.close();
    } catch {
      /* The consumer may already have cancelled its readable side. */
    }
    try {
      entry.connector.send(JSON.stringify({ type: "stream-close", streamId: streamID }));
    } catch {
      /* Release is final; never reconnect or send through another Child. */
    }
  }

  #releaseHTTP(streamID: string, entry: HTTPStream) {
    clearTimeout(entry.timer);
    entry.detach();
    this.#httpPending.delete(streamID);
  }

  #failHTTP(streamID: string, entry: HTTPStream, message: string) {
    this.#releaseHTTP(streamID, entry);
    const error = new Error(message);
    if (entry.streaming) entry.controller.error(error);
    else entry.reject(error);
    try {
      entry.connector.send(JSON.stringify({ type: "stream-close", streamId: streamID }));
    } catch {
      /* The request is already failed and released. */
    }
  }
}
