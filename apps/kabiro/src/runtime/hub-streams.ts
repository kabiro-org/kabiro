import type { ServerWebSocket } from "bun";
import { BrowserAppStreamManager } from "./hub-browser-app-streams";
import type { RuntimeChannelState } from "./hub-channels";
import {
  type ConnectorMessage,
  createControlledStream,
  isCheckpointTraffic,
  type RuntimeSocketData,
  runtimeResponseHeaders,
  scopeAppCookies,
} from "./hub-frames";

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
    if (this.#channels.idleClaims.has(socket.data.attemptID)) {
      socket.close(1013, "Runtime is stopping");
      return;
    }
    const child = this.#channels.children.get(socket.data.attemptID);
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
    const child = this.#channels.children.get(socket.data.attemptID);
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
      this.#channels.children
        .get(socket.data.attemptID)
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
    const checkpointTraffic = isCheckpointTraffic(channel, request, path);
    if (this.#channels.idleClaims.has(attemptID) && !checkpointTraffic)
      return new Response("Runtime is stopping", {
        status: 503,
        headers: { "x-kabiro-runtime-unavailable": "1" },
      });
    const connections = channel === "source" ? this.#channels.parents : this.#channels.children;
    const child = connections.get(attemptID);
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
            checkpointTraffic ? 120_000 : 60_000,
          ),
          detach: () => request.signal.removeEventListener("abort", abort),
        },
      };
      this.#httpPending.set(streamID, entry);
    });
    const send = () => {
      if (this.#channels.idleClaims.has(attemptID) && !checkpointTraffic)
        throw new Error("Runtime is stopping");
      if (!this.#httpPending.has(streamID)) throw new Error("Runtime request is no longer pending");
      if (request.signal.aborted) throw new Error("Runtime request was cancelled");
      if (connections.get(attemptID) !== child)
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
    const connections =
      socket.data.role === "parent" ? this.#channels.parents : this.#channels.children;
    if (
      entry.state.connector !== socket ||
      entry.state.attemptID !== socket.data.attemptID ||
      connections.get(socket.data.attemptID) !== socket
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
      this.#channels.children.get(socket.data.attemptID) !== socket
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
