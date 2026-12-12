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

type BrowserAppStreamState =
  | {
      phase: "opening";
      attemptID: string;
      connector: ServerWebSocket<RuntimeSocketData>;
      protocol: string;
      controller: ReadableStreamDefaultController<BrowserAppFrame>;
      resolve(protocol: string): void;
      reject(error: Error): void;
      timer: Timer;
      detach(): void;
      assertCurrent(): void;
    }
  | {
      phase: "ready";
      attemptID: string;
      connector: ServerWebSocket<RuntimeSocketData>;
      protocol: string;
      bytes: number;
      controller: ReadableStreamDefaultController<BrowserAppFrame>;
      detach(): void;
      assertCurrent(): void;
    };

type BrowserAppStreamEntry = { state: BrowserAppStreamState };

class BrowserAppStreamManager {
  readonly #channels: RuntimeChannelState;
  readonly #streams = new Map<string, BrowserAppStreamEntry>();

  constructor(channels: RuntimeChannelState) {
    this.#channels = channels;
  }

  hasAttempt(attemptID: string) {
    for (const { state } of this.#streams.values()) if (state.attemptID === attemptID) return true;
    return false;
  }

  // An isolated Browser uses the existing Child App WebSocket protocol. Every
  // opening/data send keeps the original Actor, Child, generation and App target.
  async open(
    attemptID: string,
    channel: string,
    request: Request,
    path: string,
    identity: BrowserAppIdentity,
    beforeSend: (send: () => void) => Promise<void>,
  ) {
    const expected = { ...identity };
    const child = this.#channels.connector(attemptID, "child");
    if (!child) throw new Error("Browser App WebSocket requires its original Child");
    const authority = this.#channels.authority(attemptID);
    const current = () => {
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
    current();
    if (request.method !== "GET" || this.#streams.size >= 32)
      throw new Error("Browser App WebSocket is not available");
    validateBrowserAppSocketPath(path);
    // This isolated Browser-only entrypoint separates bounded App credentials
    // from ordinary headers; public Runtime sockets never carry this field.
    const context = browserAppRequestHeaders(request.headers);
    const selected = parseBrowserAppSocketProtocol(request.headers);
    const streamID = crypto.randomUUID();
    const ready = Promise.withResolvers<string>();
    void ready.promise.catch(() => {});
    const { stream: messages, controller } = createControlledStream<BrowserAppFrame>(
      () => this.close(streamID),
      {
        highWaterMark: MAX_BROWSER_SOCKET_QUEUE_BYTES,
        size: (value) => Math.max(value?.data.byteLength ?? 1, MAX_BROWSER_SOCKET_QUEUE_BYTES / 16),
      },
    );
    const abort = () => this.close(streamID, "Browser App WebSocket was cancelled");
    request.signal.addEventListener("abort", abort, { once: true });
    const entry: BrowserAppStreamEntry = {
      state: {
        phase: "opening",
        attemptID,
        connector: child,
        protocol: selected,
        controller,
        resolve: ready.resolve,
        reject: ready.reject,
        timer: setTimeout(
          () => this.close(streamID, "Browser App WebSocket was not ready"),
          25_000,
        ),
        detach: () => request.signal.removeEventListener("abort", abort),
        assertCurrent: current,
      },
    };
    this.#streams.set(streamID, entry);
    let dispatched = false;
    const transmit = (frame: object) => {
      current();
      if (this.#streams.get(streamID) !== entry) throw new Error("Browser App WebSocket ended");
      const encoded = JSON.stringify(frame);
      if (
        child.getBufferedAmount() + Buffer.byteLength(encoded) > MAX_BROWSER_SOCKET_QUEUE_BYTES ||
        child.send(encoded) === 0
      )
        throw new Error("Browser App WebSocket send was not confirmed");
    };
    try {
      await beforeSend(() => {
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
      });
      if (!dispatched) throw new Error("Browser App WebSocket was not admitted");
      const protocol = await ready.promise;
      current();
      let queued = 0;
      let sending = Promise.resolve();
      return {
        protocol,
        messages,
        send: (messageType: 1 | 2, data: Uint8Array) => {
          if (![1, 2].includes(messageType) || data.byteLength > MAX_BROWSER_SOCKET_FRAME_BYTES) {
            this.close(streamID, "Browser App WebSocket frame exceeds its bound");
            return Promise.reject(new Error("Browser App WebSocket frame exceeds its bound"));
          }
          if (++queued > 16) {
            this.close(streamID, "Browser App WebSocket input exceeds its bound");
            return Promise.reject(new Error("Browser App WebSocket input exceeds its bound"));
          }
          const encoded = Buffer.from(data).toString("base64");
          const next = sending.then(async () => {
            let sent = false;
            await beforeSend(() => {
              if (sent) throw new Error("Browser App WebSocket frame was already dispatched");
              sent = true;
              transmit({
                type: "websocket-message",
                streamId: streamID,
                messageType,
                data: encoded,
              });
            });
            if (!sent) throw new Error("Browser App WebSocket frame was not admitted");
          });
          sending = next.catch(() => {
            this.close(streamID, "Browser App WebSocket authority ended");
          });
          return next.finally(() => queued--);
        },
        close: () => this.close(streamID),
      };
    } catch (cause) {
      this.close(streamID, "Browser App WebSocket was not admitted");
      throw cause;
    }
  }

  handleMessage(
    socket: ServerWebSocket<RuntimeSocketData>,
    streamID: string,
    message: ConnectorMessage,
  ): boolean {
    const entry = this.#streams.get(streamID);
    if (!entry) return false;
    if (
      socket.data.kind !== "connector" ||
      socket.data.role !== "child" ||
      entry.state.connector !== socket ||
      entry.state.attemptID !== socket.data.attemptID
    )
      return true;
    try {
      entry.state.assertCurrent();
      if (message.type === "websocket-ready") {
        const current = entry.state;
        if (
          current.phase !== "opening" ||
          (message.protocol && message.protocol !== current.protocol)
        )
          throw new Error("Browser App WebSocket readiness changed");
        clearTimeout(current.timer);
        entry.state = {
          phase: "ready",
          attemptID: current.attemptID,
          connector: current.connector,
          protocol: current.protocol,
          bytes: 0,
          controller: current.controller,
          detach: current.detach,
          assertCurrent: current.assertCurrent,
        };
        current.resolve(message.protocol ?? "");
      } else if (message.type === "websocket-message") {
        const current = entry.state;
        const data = Buffer.from(message.data ?? "", "base64");
        if (
          current.phase !== "ready" ||
          (message.messageType !== 1 && message.messageType !== 2) ||
          data.toString("base64") !== (message.data ?? "") ||
          data.byteLength > MAX_BROWSER_SOCKET_FRAME_BYTES ||
          current.bytes + data.byteLength > 16 << 20 ||
          // Count empty frames as well, so they cannot make an unbounded queue.
          Math.max(1, data.byteLength) > (current.controller.desiredSize ?? 0)
        )
          throw new Error("Browser App WebSocket output exceeds its bound");
        current.bytes += data.byteLength;
        current.controller.enqueue({ messageType: message.messageType, data });
      } else if (message.type === "stream-close") {
        this.close(streamID);
      } else if (message.type === "stream-error") {
        // App/infrastructure diagnostics can contain credentials.
        this.close(streamID, "Browser App WebSocket ended");
      }
    } catch {
      this.close(streamID, "Browser App WebSocket output was not confirmed");
    }
    return true;
  }

  close(streamID: string, reason?: string) {
    const entry = this.#streams.get(streamID);
    if (!entry) return;
    this.#streams.delete(streamID);
    const { state } = entry;
    state.detach();
    if (state.phase === "opening") {
      clearTimeout(state.timer);
      state.reject(new Error(reason ?? "Browser App WebSocket ended"));
    }
    try {
      if (reason) state.controller.error(new Error(reason));
      else state.controller.close();
    } catch {
      /* The consumer may already have cancelled its readable side. */
    }
    try {
      state.connector.send(JSON.stringify({ type: "stream-close", streamId: streamID }));
    } catch {
      /* Release is final; never reconnect or send through another Child. */
    }
  }

  closeAttempt(attemptID: string, reason: string, connector?: ServerWebSocket<RuntimeSocketData>) {
    for (const [streamID, { state }] of this.#streams)
      if (state.attemptID === attemptID && (!connector || state.connector === connector))
        this.close(streamID, reason);
  }

  checkAttempt(attemptID: string) {
    for (const [streamID, { state }] of this.#streams) {
      if (state.attemptID !== attemptID) continue;
      try {
        state.assertCurrent();
      } catch {
        this.close(streamID, "Browser App WebSocket execution changed");
      }
    }
  }
}

type BrowserSocketFrame = { messageType: 1 | 2; data: string };

type BrowserSocketStreamState =
  | {
      phase: "opening";
      socket: ServerWebSocket<RuntimeSocketData>;
      connector: ServerWebSocket<RuntimeSocketData>;
      pending: BrowserSocketFrame[];
    }
  | {
      phase: "ready";
      socket: ServerWebSocket<RuntimeSocketData>;
      connector: ServerWebSocket<RuntimeSocketData>;
    };

type HTTPStreamBase = {
  attemptID: string;
  connector: ServerWebSocket<RuntimeSocketData>;
  accessToken?: string;
  controller: ReadableStreamDefaultController<Uint8Array>;
  head: boolean;
  keepsAwake: boolean;
  timer: Timer;
  detach(): void;
};

type HTTPStreamState =
  | (HTTPStreamBase & {
      phase: "awaiting-headers";
      body: ReadableStream<Uint8Array>;
      appPath?: string;
      originScopedCookies?: boolean;
      resolve(response: Response): void;
      reject(error: Error): void;
    })
  | (HTTPStreamBase & { phase: "streaming-body" });

type HTTPStreamEntry = { state: HTTPStreamState };

export class RuntimeStreamManager {
  readonly #channels: RuntimeChannelState;
  readonly #browsers = new Map<string, BrowserSocketStreamState>();
  readonly #browserStreams = new Map<ServerWebSocket<RuntimeSocketData>, string>();
  readonly #httpPending = new Map<string, HTTPStreamEntry>();
  readonly browserApps: BrowserAppStreamManager;

  constructor(channels: RuntimeChannelState) {
    this.#channels = channels;
    this.browserApps = new BrowserAppStreamManager(channels);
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
    this.#browsers.set(streamID, { phase: "opening", socket, connector: child, pending: [] });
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
        ...(socket.data.theiaConnectionToken
          ? { theiaConnectionToken: socket.data.theiaConnectionToken }
          : {}),
      }),
    );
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
    if (!streamID || !child || !stream) return;
    const frame: BrowserSocketFrame = {
      messageType: typeof raw === "string" ? 1 : 2,
      data: Buffer.from(raw).toString("base64"),
    };
    if (stream.phase === "ready")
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
    requestHeaders: () => {
      headers: Record<string, string>;
      appAuthorization?: string;
      theiaConnectionToken?: string | undefined;
    },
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
    const streamID = crypto.randomUUID();
    if (request.signal.aborted) throw new Error("Runtime request was cancelled");
    const keepsAwake =
      request.headers.get("sec-fetch-mode") === "navigate" ||
      !["GET", "HEAD", "OPTIONS"].includes(request.method);
    const headerTimeoutMS =
      channel !== "source" && channel !== "agent" && keepsAwake && request.method === "GET"
        ? 120_000
        : 60_000;
    const promise = new Promise<Response>((resolve, reject) => {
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
      const entry: HTTPStreamEntry = {
        state: {
          phase: "awaiting-headers",
          attemptID,
          connector: child,
          ...(accessToken ? { accessToken } : {}),
          controller,
          body: responseBody,
          head: request.method === "HEAD",
          keepsAwake,
          ...appCookies?.(),
          resolve,
          reject,
          timer: setTimeout(
            () => this.#failHTTP(streamID, entry, "Runtime request timed out"),
            headerTimeoutMS,
          ),
          detach: () => request.signal.removeEventListener("abort", abort),
        },
      };
      this.#httpPending.set(streamID, entry);
    });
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
      const entry = this.#httpPending.get(streamID);
      if (entry)
        this.#failHTTP(
          streamID,
          entry,
          cause instanceof Error ? cause.message : "Connector send failed",
        );
    });
    return promise;
  }

  #handleHTTPResponse(streamID: string, entry: HTTPStreamEntry, message: ConnectorMessage) {
    const current = entry.state;
    if (current.phase !== "awaiting-headers") return;
    try {
      const status = message.status ?? 502;
      const response = new Response(
        current.head || [204, 205, 304].includes(status) ? null : current.body,
        { status, headers: runtimeResponseHeaders(message) },
      );
      current.resolve(
        current.appPath
          ? scopeAppCookies(response, current.appPath, current.originScopedCookies)
          : response,
      );
      entry.state = {
        phase: "streaming-body",
        attemptID: current.attemptID,
        connector: current.connector,
        ...(current.accessToken ? { accessToken: current.accessToken } : {}),
        controller: current.controller,
        head: current.head,
        keepsAwake: current.keepsAwake,
        timer: current.timer,
        detach: current.detach,
      };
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
    if (socket.data.kind !== "connector") return true;
    if (
      entry.state.connector !== socket ||
      entry.state.attemptID !== socket.data.attemptID ||
      this.#channels.connector(socket.data.attemptID, socket.data.role) !== socket
    )
      return true;
    if (message.type === "http-response") {
      this.#handleHTTPResponse(streamID, entry, message);
    } else if (message.type === "stream-data" && message.data) {
      const current = entry.state;
      const chunk = Buffer.from(message.data, "base64");
      if (
        current.phase !== "streaming-body" ||
        chunk.byteLength > 64 << 10 ||
        chunk.byteLength > (current.controller.desiredSize ?? 0)
      ) {
        this.#failHTTP(streamID, entry, "Runtime response consumer is too slow");
        return true;
      }
      if (!current.head) current.controller.enqueue(chunk);
      clearTimeout(current.timer);
      current.timer = setTimeout(
        () => this.#failHTTP(streamID, entry, "Runtime response timed out"),
        60_000,
      );
    } else if (message.type === "stream-end") {
      if (entry.state.phase !== "streaming-body")
        this.#failHTTP(streamID, entry, "Runtime response has no headers");
      else {
        this.#releaseHTTP(streamID, entry);
        entry.state.controller.close();
      }
    } else if (message.type === "stream-error") {
      this.#failHTTP(streamID, entry, message.error ?? "Runtime request failed");
    }
    return true;
  }

  handleStreamMessage(socket: ServerWebSocket<RuntimeSocketData>, message: ConnectorMessage) {
    if (socket.data.kind !== "connector" || !message.streamId) return;
    const streamID = message.streamId;
    if (this.browserApps.handleMessage(socket, streamID, message)) return;
    if (this.#handleHTTPMessage(socket, streamID, message)) return;
    const browser = this.#browsers.get(streamID);
    if (
      !browser ||
      socket.data.role !== "child" ||
      browser.socket.data.attemptID !== socket.data.attemptID ||
      browser.connector !== socket ||
      this.#channels.connector(socket.data.attemptID, "child") !== socket
    )
      return;
    if (message.type === "websocket-ready") {
      if (browser.phase !== "opening") return;
      this.#browsers.set(streamID, {
        phase: "ready",
        socket: browser.socket,
        connector: browser.connector,
      });
      if (browser.socket.data.kind === "browser" && browser.socket.data.channel === "terminal")
        browser.socket.send(JSON.stringify({ type: "terminal-ready" }));
      for (const frame of browser.pending)
        socket.send(JSON.stringify({ type: "websocket-message", streamId: streamID, ...frame }));
    } else if (message.type === "websocket-message" && message.data) {
      const data = Buffer.from(message.data, "base64");
      browser.socket.send(message.messageType === 1 ? data.toString() : data);
    } else if (message.type === "stream-close" || message.type === "stream-error") {
      browser.socket.close(message.type === "stream-error" ? 1011 : 1000, message.error);
    }
  }

  revokeAccess(accessToken: string) {
    for (const [streamID, browser] of this.#browsers) {
      if (
        browser.socket.data.kind === "browser" &&
        browser.socket.data.accessToken === accessToken
      ) {
        browser.socket.close(1008, "Runtime access revoked");
        this.closeBrowser(browser.socket);
        this.#browsers.delete(streamID);
      }
    }
    for (const [streamID, entry] of this.#httpPending)
      if (entry.state.accessToken === accessToken)
        this.#failHTTP(streamID, entry, "Runtime access revoked");
  }

  attended(attemptID: string) {
    if (this.browserApps.hasAttempt(attemptID)) return true;
    for (const browser of this.#browsers.values())
      if (browser.socket.data.kind === "browser" && browser.socket.data.attemptID === attemptID)
        return true;
    for (const { state } of this.#httpPending.values())
      if (state.attemptID === attemptID) return true;
    return false;
  }

  hasAwakeHTTP(attemptID: string) {
    for (const { state } of this.#httpPending.values())
      if (state.attemptID === attemptID && state.keepsAwake) return true;
    return false;
  }

  failAttemptStreams(
    attemptID: string,
    message: string,
    connector?: ServerWebSocket<RuntimeSocketData>,
  ) {
    this.browserApps.closeAttempt(attemptID, message, connector);
    if (!connector || (connector.data.kind === "connector" && connector.data.role === "child"))
      this.#channels.processEvents.closeAttempt(attemptID);
    for (const [streamID, browser] of this.#browsers) {
      if (
        browser.socket.data.kind === "browser" &&
        browser.socket.data.attemptID === attemptID &&
        (!connector || browser.connector === connector)
      ) {
        browser.socket.close(1012, message);
        this.#browsers.delete(streamID);
        this.#browserStreams.delete(browser.socket);
      }
    }
    for (const [streamID, entry] of this.#httpPending)
      if (
        entry.state.attemptID === attemptID &&
        (!connector || entry.state.connector === connector)
      )
        this.#failHTTP(streamID, entry, message);
  }

  #releaseHTTP(streamID: string, entry: HTTPStreamEntry) {
    clearTimeout(entry.state.timer);
    entry.state.detach();
    this.#httpPending.delete(streamID);
  }

  #failHTTP(streamID: string, entry: HTTPStreamEntry, message: string) {
    this.#releaseHTTP(streamID, entry);
    const error = new Error(message);
    if (entry.state.phase === "streaming-body") entry.state.controller.error(error);
    else entry.state.reject(error);
    try {
      entry.state.connector.send(JSON.stringify({ type: "stream-close", streamId: streamID }));
    } catch {
      /* The request is already failed and released. */
    }
  }
}
