import type { ServerWebSocket } from "bun";
import { decodeStrictBase64 } from "#runtime-kubernetes/frame-transport";
import { readBoundedRequestBody } from "../../platform/server/http";
import {
  type BinaryConnectorFrame,
  type BrowserAppFrame,
  type ConnectorMessage,
  createControlledStream,
  encodeBinaryStreamChunk,
  encodeBinaryWebSocketMessage,
  filterRuntimeHeaders,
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
type StreamHost = {
  readonly processEvents: RuntimeProcessEvents;
  connector(id: string, role: "parent" | "child"): WS | undefined;
  sourceConnected(id: string): boolean;
  touch(id: string): void;
  requireBrowserAppChannel(id: string, ch: string): void;
};
type StreamBase = { attemptID: string; connector: WS; accessToken?: string | undefined };
type WsTunnel = StreamBase & {
  kind: "socket" | "app";
  ready: boolean;
  sendClient?: (mt: 1 | 2, payload: Uint8Array) => void;
  onReady(protocol?: string): void;
  onMessage(mt: number | undefined, data: Uint8Array): void;
  onClose(reason?: string, code?: number): void;
};
type HTTPStream = StreamBase & {
  controller: ReadableStreamDefaultController<Uint8Array>;
  head: boolean;
  keepsAwake: boolean;
  streaming: boolean;
  uploading: boolean;
  lastActivityAt: number;
  timer: Timer;
  onHeaders(msg: ConnectorMessage): void;
  reject(error: Error): void;
  detach(): void;
};

const wsTextDecoder = new TextDecoder();
const STREAM_IDLE_MS = 60_000;

function sendBinaryChunks(
  connector: WS,
  streamId: string,
  value: Uint8Array,
  active: () => boolean,
): boolean {
  for (let off = 0; off < value.byteLength; off += 32 << 10) {
    if (!active()) return false;
    const slice = value.subarray(off, Math.min(value.byteLength, off + (32 << 10)));
    if (connector.send(encodeBinaryStreamChunk(streamId, slice)) === 0)
      throw new Error("Connector stream send failed");
  }
  return true;
}

async function streamBinaryRequestBody(options: {
  body: ReadableStream<Uint8Array>;
  connector: WS;
  streamId: string;
  maxBytes: number;
  signal: AbortSignal;
  isActive: () => boolean;
  onProgress: () => void;
  onTooLarge: () => void;
  onError: (message: string) => void;
}) {
  const { body, connector, streamId, maxBytes, signal, isActive } = options;
  const stillActive = () => !signal.aborted && isActive();
  const reader = body.getReader();
  let sent = 0;
  try {
    for (;;) {
      if (!stillActive()) return;
      const { done, value } = await reader.read();
      if (done) break;
      sent += value.byteLength;
      if (sent > maxBytes) {
        options.onTooLarge();
        return;
      }
      if (!sendBinaryChunks(connector, streamId, value, stillActive)) return;
      options.onProgress();
    }
    if (stillActive() && connector.send(JSON.stringify({ type: "stream-end", streamId })) === 0)
      throw new Error("Connector stream send failed");
  } catch (cause) {
    if (stillActive())
      options.onError(cause instanceof Error ? cause.message : "Connector stream send failed");
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function readRuntimeHttpBody(request: Request, channel: string): Promise<Buffer | Response> {
  const bounded = await readBoundedRequestBody(request, {
    maxBytes: channel === "source" ? 4 << 20 : 1 << 20,
    timeoutMs: 30_000,
    signal: request.signal,
  });
  if (bounded.ok) return Buffer.from(bounded.bytes);
  if (bounded.reason === "missing") return Buffer.alloc(0);
  const tooLarge = bounded.reason === "too-large";
  return new Response(tooLarge ? "Request body is too large" : "Request body timed out", {
    status: tooLarge ? 413 : 408,
  });
}

const sendStreamClose = (connector: WS, streamId: string) => {
  try {
    connector.send(JSON.stringify({ type: "stream-close", streamId }));
  } catch {}
};

export class RuntimeStreamManager {
  readonly #channels: StreamHost;
  readonly #ws = new Map<string, WsTunnel>();
  readonly #socketIds = new Map<WS, string>();
  readonly #http = new Map<string, HTTPStream>();
  #appCount = 0;

  constructor(channels: StreamHost) {
    this.#channels = channels;
  }

  #matches = (socket: WS, entry: StreamBase, role?: "child") =>
    socket.data.kind === "connector" &&
    (!role || socket.data.role === role) &&
    entry.connector === socket &&
    entry.attemptID === socket.data.attemptID &&
    this.#channels.connector(socket.data.attemptID, role ?? socket.data.role) === socket;

  #closeWs(id: string, reason?: string, code?: number, notify = true) {
    const e = this.#ws.get(id);
    if (!e) return;
    this.#ws.delete(id);
    e.onClose(reason, code);
    if (notify) sendStreamClose(e.connector, id);
  }

  #sendChecked(streamId: string, entry: WsTunnel, encoded: string | Uint8Array) {
    if (this.#ws.get(streamId) !== entry) throw new Error("Browser App WebSocket ended");
    const len = typeof encoded === "string" ? Buffer.byteLength(encoded) : encoded.byteLength;
    if (
      entry.connector.getBufferedAmount() + len > MAX_BROWSER_SOCKET_QUEUE_BYTES ||
      entry.connector.send(encoded) === 0
    )
      throw new Error("Browser App WebSocket send was not confirmed");
  }

  #openWsTunnel(
    attemptID: string,
    channel: string,
    path: string,
    openMeta: Record<string, unknown>,
    buildEntry: (streamId: string, child: WS) => WsTunnel,
    checked = false,
  ) {
    const child = this.#channels.connector(attemptID, "child");
    if (!child) return null;
    const streamId = crypto.randomUUID();
    const entry = buildEntry(streamId, child);
    this.#ws.set(streamId, entry);
    const frame = JSON.stringify({
      type: "websocket-open",
      streamId,
      channel,
      path,
      ...openMeta,
    });
    if (checked) this.#sendChecked(streamId, entry, frame);
    else child.send(frame);
    return { streamId, entry, child };
  }

  openBrowser(socket: WS) {
    if (socket.data.kind !== "browser") return;
    const { attemptID, channel, path, headers, protocol, accessToken } = socket.data;
    const pending: BrowserAppFrame[] = [];
    const opened = this.#openWsTunnel(
      attemptID,
      channel,
      path,
      { ...(headers ? { headers } : {}), ...(protocol ? { protocol } : {}) },
      (streamId, child) => {
        const entry: WsTunnel = {
          kind: "socket",
          attemptID,
          connector: child,
          accessToken,
          ready: false,
          sendClient: (mt, payload) => {
            if (entry.ready) child.send(encodeBinaryWebSocketMessage(streamId, mt, payload));
            else if (pending.length < 16)
              pending.push({ messageType: mt, data: Uint8Array.from(payload) });
            else socket.close(1009, "Too many frames before channel readiness");
          },
          onReady: () => {
            if (entry.ready) return;
            entry.ready = true;
            if (channel === "terminal") socket.send(JSON.stringify({ type: "terminal-ready" }));
            for (const f of pending)
              child.send(encodeBinaryWebSocketMessage(streamId, f.messageType, f.data));
            pending.length = 0;
          },
          onMessage: (mt, data) => socket.send(mt === 1 ? wsTextDecoder.decode(data) : data),
          onClose: (reason, code) => {
            this.#socketIds.delete(socket);
            if (code !== undefined) socket.close(code, reason);
          },
        };
        return entry;
      },
    );
    if (!opened) return socket.close(1013, "Runtime is not ready");
    this.#socketIds.set(socket, opened.streamId);
    if (channel === "terminal" || channel === "ssh") this.#channels.touch(attemptID);
  }

  async openBrowserApp(attemptID: string, channel: string, request: Request, path: string) {
    request.signal.throwIfAborted();
    this.#channels.requireBrowserAppChannel(attemptID, channel);
    if (request.method !== "GET" || this.#appCount >= 32)
      throw new Error("Browser App WebSocket is not available");
    validateBrowserAppSocketPath(path);
    const selected = parseBrowserAppSocketProtocol(request.headers);
    const ready = Promise.withResolvers<string>();
    void ready.promise.catch(() => {});
    let streamId = "";
    const { stream: messages, controller } = createControlledStream<BrowserAppFrame>(
      () => this.#closeWs(streamId),
      {
        highWaterMark: MAX_BROWSER_SOCKET_QUEUE_BYTES,
        size: (v) => Math.max(v?.data.byteLength ?? 1, MAX_BROWSER_SOCKET_QUEUE_BYTES / 16),
      },
    );
    const abort = () => this.#closeWs(streamId, "Browser App WebSocket was cancelled");
    request.signal.addEventListener("abort", abort, { once: true });
    const readyTimer = setTimeout(
      () => this.#closeWs(streamId, "Browser App WebSocket was not ready"),
      25_000,
    );
    let [settled, bytes] = [false, 0];
    const finishReady = (proto?: string, err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(readyTimer);
      err ? ready.reject(err) : ready.resolve(proto ?? "");
    };
    const opened = this.#openWsTunnel(
      attemptID,
      channel,
      path,
      {
        ...filterRuntimeHeaders(request.headers, "browser-app"),
        ...(selected ? { protocol: selected } : {}),
      },
      (id, child) => {
        streamId = id;
        this.#appCount++;
        const entry: WsTunnel = {
          kind: "app",
          attemptID,
          connector: child,
          ready: false,
          onReady: (proto) => {
            if (entry.ready || (proto && proto !== selected))
              return this.#closeWs(id, "Browser App WebSocket output was not confirmed");
            entry.ready = true;
            finishReady(proto);
          },
          onMessage: (mt, data) => {
            if (
              !entry.ready ||
              (mt !== 1 && mt !== 2) ||
              data.byteLength > MAX_BROWSER_SOCKET_FRAME_BYTES ||
              bytes + data.byteLength > 4 << 20 ||
              Math.max(1, data.byteLength) > (controller.desiredSize ?? 0)
            )
              return this.#closeWs(id, "Browser App WebSocket output exceeds its bound");
            bytes += data.byteLength;
            controller.enqueue({ messageType: mt, data });
          },
          onClose: (reason) => {
            this.#appCount = Math.max(0, this.#appCount - 1);
            request.signal.removeEventListener("abort", abort);
            if (!entry.ready)
              finishReady(undefined, new Error(reason ?? "Browser App WebSocket ended"));
            try {
              reason ? controller.error(new Error(reason)) : controller.close();
            } catch {}
          },
        };
        return entry;
      },
      true,
    );
    if (!opened) {
      clearTimeout(readyTimer);
      request.signal.removeEventListener("abort", abort);
      throw new Error("Browser App WebSocket requires its connected Child");
    }
    try {
      const protocol = await ready.promise;
      return {
        protocol,
        messages,
        send: async (mt: 1 | 2, data: Uint8Array) => {
          if ((mt !== 1 && mt !== 2) || data.byteLength > MAX_BROWSER_SOCKET_FRAME_BYTES) {
            this.#closeWs(streamId, "Browser App WebSocket frame exceeds its bound");
            throw new Error("Browser App WebSocket frame exceeds its bound");
          }
          try {
            this.#sendChecked(
              streamId,
              opened.entry,
              encodeBinaryWebSocketMessage(streamId, mt, data),
            );
          } catch (cause) {
            this.#closeWs(streamId, "Browser App WebSocket authority ended");
            throw cause;
          }
        },
        close: () => this.#closeWs(streamId),
      };
    } catch (cause) {
      this.#closeWs(streamId, "Browser App WebSocket was not admitted");
      throw cause;
    }
  }

  #closeWsWhere(
    match: (e: WsTunnel) => boolean,
    reason?: string,
    code?: number,
    notify?: boolean | ((e: WsTunnel) => boolean),
  ) {
    for (const [id, e] of this.#ws)
      if (match(e))
        this.#closeWs(
          id,
          reason,
          code,
          typeof notify === "function" ? notify(e) : (notify ?? true),
        );
  }

  #failHttpWhere(match: (e: HTTPStream) => boolean, message: string) {
    for (const [id, e] of this.#http) if (match(e)) this.#failHTTP(id, e, message);
  }

  closeBrowserApps(attemptID: string, reason: string, connector?: WS) {
    this.#closeWsWhere(
      (e) =>
        e.kind === "app" && e.attemptID === attemptID && (!connector || e.connector === connector),
      reason,
    );
  }

  messageBrowser(socket: WS, raw: string | Uint8Array) {
    if (socket.data.kind !== "browser") return;
    if (
      (socket.data.channel === "terminal" || socket.data.channel === "ssh") &&
      typeof raw !== "string"
    )
      this.#channels.touch(socket.data.attemptID);
    const id = this.#socketIds.get(socket);
    const e = id ? this.#ws.get(id) : undefined;
    if (!e?.sendClient || this.#channels.connector(socket.data.attemptID, "child") !== e.connector)
      return;
    e.sendClient(
      typeof raw === "string" ? 1 : 2,
      typeof raw === "string" ? Buffer.from(raw, "utf8") : raw,
    );
  }

  closeBrowser(socket: WS) {
    if (socket.data.kind !== "browser") return;
    const id = this.#socketIds.get(socket);
    this.#socketIds.delete(socket);
    if (id)
      this.#closeWs(
        id,
        undefined,
        undefined,
        Boolean(this.#channels.connector(socket.data.attemptID, "child")),
      );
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
    const child = this.#channels.connector(attemptID, channel === "source" ? "parent" : "child");
    if (!child)
      return new Response("Runtime is not ready", {
        status: 503,
        headers: { "x-kabiro-runtime-unavailable": "1" },
      });
    if (channel === "source" && !this.#channels.sourceConnected(attemptID))
      return new Response("Native Source protocol is unavailable", { status: 503 });
    const isStreamingSourceWrite =
      channel === "source" &&
      request.method === "POST" &&
      path.endsWith("/write") &&
      request.body !== null;
    const body =
      request.method === "GET" ||
      request.method === "HEAD" ||
      !request.body ||
      isStreamingSourceWrite
        ? Buffer.alloc(0)
        : await readRuntimeHttpBody(request, channel);
    if (body instanceof Response) return body;
    if (request.signal.aborted) throw new Error("Runtime request was cancelled");
    const streamId = crypto.randomUUID();
    const head = request.method === "HEAD";
    const keepsAwake =
      request.headers.get("sec-fetch-mode") === "navigate" ||
      !["GET", "HEAD", "OPTIONS"].includes(request.method);
    const headerTimeoutMS =
      channel !== "source" && channel !== "agent" && keepsAwake && request.method === "GET"
        ? 120_000
        : 60_000;
    const cookieOpts = appCookies?.();
    const { promise, resolve, reject } = Promise.withResolvers<Response>();
    const { stream: responseBody, controller } = createControlledStream<Uint8Array>(
      () => {
        const e = this.#http.get(streamId);
        if (e) this.#releaseHTTP(streamId, e);
        sendStreamClose(child, streamId);
      },
      {
        highWaterMark: channel === "source" ? 34 << 20 : 4 << 20,
        size: (chunk) => chunk?.byteLength ?? 0,
      },
    );
    const abort = () => {
      const e = this.#http.get(streamId);
      if (e) this.#failHTTP(streamId, e, "Runtime request was cancelled");
    };
    request.signal.addEventListener("abort", abort, { once: true });
    const onTimeout = () => {
      if (this.#http.get(streamId) !== entry) return;
      const rem =
        entry.streaming || entry.uploading
          ? STREAM_IDLE_MS - (Date.now() - entry.lastActivityAt)
          : 0;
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
      accessToken,
      controller,
      head,
      keepsAwake,
      streaming: false,
      uploading: isStreamingSourceWrite,
      lastActivityAt: Date.now(),
      timer: setTimeout(onTimeout, headerTimeoutMS),
      reject,
      detach: () => request.signal.removeEventListener("abort", abort),
      onHeaders: (msg) => {
        if (entry.streaming) return;
        try {
          const status = msg.status ?? 502;
          const res = new Response(head || [204, 205, 304].includes(status) ? null : responseBody, {
            status,
            headers: runtimeResponseHeaders(msg),
          });
          resolve(
            cookieOpts?.appPath
              ? scopeAppCookies(res, cookieOpts.appPath, cookieOpts.originScopedCookies)
              : res,
          );
          entry.streaming = true;
          entry.lastActivityAt = Date.now();
          if (headerTimeoutMS > STREAM_IDLE_MS) {
            clearTimeout(entry.timer);
            entry.timer = setTimeout(onTimeout, STREAM_IDLE_MS);
          }
        } catch {
          this.#failHTTP(streamId, entry, "Invalid runtime response");
        }
      },
    };
    this.#http.set(streamId, entry);
    try {
      const frame = JSON.stringify({
        type: "http-request",
        streamId,
        channel,
        method: request.method,
        path,
        ...requestHeaders(),
        ...(isStreamingSourceWrite ? { bodyStream: true } : { data: body.toString("base64") }),
      });
      if (child.send(frame) === 0) throw new Error("Connector send failed");
      if (keepsAwake) this.#channels.touch(attemptID);
      if (isStreamingSourceWrite && request.body) {
        void streamBinaryRequestBody({
          body: request.body,
          connector: child,
          streamId,
          maxBytes: 32 << 20,
          signal: request.signal,
          isActive: () => this.#http.get(streamId) === entry,
          onProgress: () => {
            entry.lastActivityAt = Date.now();
          },
          onTooLarge: () => {
            const pending = this.#http.get(streamId);
            if (!pending) return;
            if (pending.streaming) {
              this.#failHTTP(streamId, pending, "Source file exceeds the size limit");
              return;
            }
            this.#releaseHTTP(streamId, pending);
            sendStreamClose(child, streamId);
            resolve(
              Response.json({ error: "Source file exceeds the size limit" }, { status: 413 }),
            );
          },
          onError: (message) => {
            const pending = this.#http.get(streamId);
            if (pending) this.#failHTTP(streamId, pending, message);
          },
        }).finally(() => {
          entry.uploading = false;
        });
      }
    } catch (cause) {
      const pending = this.#http.get(streamId);
      if (pending)
        this.#failHTTP(
          streamId,
          pending,
          cause instanceof Error ? cause.message : "Connector send failed",
        );
    }
    return promise;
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

  handleBinaryFrame(socket: WS, frame: Exclude<BinaryConnectorFrame, { type: "process-output" }>) {
    const id = frame.streamId;
    if (frame.type === "stream-data") {
      const e = this.#http.get(id);
      if (e && this.#matches(socket, e)) this.#deliverHTTPChunk(id, e, frame.payload);
      return;
    }
    const e = this.#ws.get(id);
    if (e && this.#matches(socket, e, "child")) e.onMessage(frame.messageType, frame.payload);
  }

  #handleHTTPMsg(id: string, http: HTTPStream, msg: ConnectorMessage) {
    if (msg.type === "http-response") return http.onHeaders(msg);
    if (msg.type === "stream-data" && msg.data)
      return this.#deliverHTTPChunk(id, http, Buffer.from(msg.data, "base64"));
    if (msg.type === "stream-error")
      return this.#failHTTP(id, http, msg.error ?? "Runtime request failed");
    if (msg.type !== "stream-end") return;
    if (!http.streaming) return this.#failHTTP(id, http, "Runtime response has no headers");
    this.#releaseHTTP(id, http);
    http.controller.close();
  }

  #handleWsMsg(id: string, e: WsTunnel, msg: ConnectorMessage) {
    if (msg.type === "websocket-ready") return e.onReady(msg.protocol);
    if (msg.type === "websocket-message") {
      if (e.kind === "socket") {
        if (msg.data) e.onMessage(msg.messageType, Buffer.from(msg.data, "base64"));
        return;
      }
      try {
        e.onMessage(
          msg.messageType,
          decodeStrictBase64(
            msg.data,
            MAX_BROWSER_SOCKET_FRAME_BYTES,
            "Browser App WebSocket output exceeds its bound",
          ),
        );
      } catch {
        this.#closeWs(id, "Browser App WebSocket output was not confirmed");
      }
      return;
    }
    const isApp = e.kind === "app";
    if (msg.type === "stream-close") this.#closeWs(id, isApp ? undefined : msg.error, 1000, isApp);
    else if (msg.type === "stream-error")
      this.#closeWs(id, isApp ? "Browser App WebSocket ended" : msg.error, 1011, isApp);
  }

  handleStreamMessage(socket: WS, msg: ConnectorMessage) {
    if (socket.data.kind !== "connector" || !msg.streamId) return;
    const http = this.#http.get(msg.streamId);
    if (http)
      return this.#matches(socket, http) ? this.#handleHTTPMsg(msg.streamId, http, msg) : undefined;
    const e = this.#ws.get(msg.streamId);
    if (e && this.#matches(socket, e, "child")) this.#handleWsMsg(msg.streamId, e, msg);
  }

  revokeAccess(match: string | ((token: string) => boolean)) {
    const matches = typeof match === "function" ? match : (tok: string) => tok === match;
    this.#closeWsWhere(
      (e) => Boolean(e.accessToken && matches(e.accessToken)),
      "Runtime access revoked",
      1008,
    );
    this.#failHttpWhere(
      (e) => Boolean(e.accessToken && matches(e.accessToken)),
      "Runtime access revoked",
    );
  }

  attended = (id: string) =>
    [...this.#ws.values()].some((e) => e.attemptID === id) ||
    [...this.#http.values()].some((e) => e.attemptID === id);
  hasAwakeHTTP = (id: string) =>
    [...this.#http.values()].some((e) => e.attemptID === id && e.keepsAwake);

  failAttemptStreams(attemptID: string, message: string, connector?: WS) {
    if (!connector || (connector.data.kind === "connector" && connector.data.role === "child"))
      this.#channels.processEvents.closeAttempt(attemptID);
    const matches = (e: StreamBase) =>
      e.attemptID === attemptID && (!connector || e.connector === connector);
    this.#closeWsWhere(matches, message, 1012, (e) => e.kind === "app");
    this.#failHttpWhere(matches, message);
  }

  #releaseHTTP(id: string, e: HTTPStream) {
    clearTimeout(e.timer);
    e.detach();
    this.#http.delete(id);
  }

  #failHTTP(id: string, e: HTTPStream, message: string) {
    this.#releaseHTTP(id, e);
    const error = new Error(message);
    if (e.streaming) e.controller.error(error);
    else e.reject(error);
    sendStreamClose(e.connector, id);
  }
}
