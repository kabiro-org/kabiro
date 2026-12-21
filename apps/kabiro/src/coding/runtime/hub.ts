import type { ServerWebSocket } from "bun";
import { createPendingRpcMap } from "./frame-transport";
import {
  appRuntimeHeaders,
  type ConnectorAuthority,
  type ConnectorMessage,
  decodeBinaryFrame,
  filterRuntimeHeaders,
  HUB_PROTOCOL,
  isAppProcessName,
  type ParentOperationResult,
  RuntimeParentOperationError,
  RuntimeProcessEvents,
  type RuntimeProcessSnapshot,
  type RuntimeSocketData,
  safeRuntimeHeaders,
  trimProcessOutput,
} from "./hub-frames";
import { RuntimeStreamManager } from "./hub-streams";

export {
  appRuntimeHeaders,
  appRuntimeSocketContext,
  RuntimeParentOperationError,
  type RuntimeSocketData,
  scopeAppCookies,
} from "./hub-frames";

type RuntimeConnectivityEvent = "connected" | "ready" | "source-ready" | "disconnected";
type AttemptPhase = "connecting" | "source-ready" | "ready";
type WS = ServerWebSocket<RuntimeSocketData>;
type OpMeta = { attemptID: string; connector: WS; action: string };
type AttemptRecord = {
  phase: AttemptPhase;
  connector?: WS;
  sourceReady: boolean;
  channelsReady: boolean;
  authority?: ConnectorAuthority;
  commandCount?: number;
  disconnectTimer?: Timer;
  terminalObs?: ConnectorAuthority | undefined;
  processes: Map<string, RuntimeProcessSnapshot>;
  appChannels: Set<string>;
  activity?: { lastUse: number; terminalsIdle: boolean; terminalObservedAt: number };
  idleTimer?: Timer;
  updateWaiters: Set<() => void>;
};

const VALID_STATES = new Set(["starting", "running", "stopping", "stopped", "failed"]);
const isBoundedInt = (v: unknown, max: number): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v <= max;

export class RuntimeHub {
  readonly #terminal = new WeakSet<WS>();
  readonly #failedSource = new WeakSet<WS>();
  readonly #cmdListeners = new Set<(id: string, data: string) => void>();
  readonly #appRunning: Array<(id: string, app: string) => void> = [];
  readonly #connListeners = new Set<(id: string, ev: RuntimeConnectivityEvent) => void>();
  readonly #processDecoders = new WeakMap<object, TextDecoder>();
  #idleWatcher:
    | { idleMS: number; quietMS: number; onIdle: (id: string) => Promise<boolean> }
    | undefined;
  readonly #attempts = new Map<string, AttemptRecord>();
  readonly #pendingOps = createPendingRpcMap<ParentOperationResult, OpMeta>();
  readonly #onStatus: (id: string, phase: string, error?: string) => Promise<void>;
  readonly #now: () => number;
  readonly #streams: RuntimeStreamManager;
  readonly processEvents = new RuntimeProcessEvents((id) => this.processes(id));

  constructor(
    onStatus: (attemptID: string, phase: string, error?: string) => Promise<void>,
    now = Date.now,
  ) {
    this.#onStatus = onStatus;
    this.#now = now;
    this.#streams = new RuntimeStreamManager({
      processEvents: this.processEvents,
      connector: (id) => this.#attempts.get(id)?.connector,
      sourceConnected: (id) => this.sourceConnected(id),
      touch: (id) => this.#touch(id),
      requireBrowserAppChannel: (id, ch) => this.#requireBrowserAppChannel(id, ch),
    });
  }

  static protocol = () => HUB_PROTOCOL;

  #attempt(id: string): AttemptRecord {
    let r = this.#attempts.get(id);
    if (!r) {
      r = {
        phase: "connecting",
        sourceReady: false,
        channelsReady: false,
        processes: new Map(),
        appChannels: new Set(),
        updateWaiters: new Set(),
      };
      this.#attempts.set(id, r);
    }
    return r;
  }

  #syncPhase(r: AttemptRecord): AttemptPhase {
    const conn = r.connector;
    const live = Boolean(conn && !this.#terminal.has(conn));
    r.phase =
      live && r.channelsReady
        ? "ready"
        : conn && r.sourceReady && (live || this.#failedSource.has(conn))
          ? "source-ready"
          : "connecting";
    return r.phase;
  }

  #prune(id: string) {
    const r = this.#attempts.get(id);
    if (r && !r.connector && !r.authority && !r.disconnectTimer && !r.updateWaiters.size)
      this.#attempts.delete(id);
  }

  #clearIdleTimer(r: AttemptRecord) {
    if (r.idleTimer) {
      clearTimeout(r.idleTimer);
      delete r.idleTimer;
    }
  }

  #scheduleIdleCheck(id: string, minDelayMS = 1_000) {
    const r = this.#attempts.get(id);
    if (!r) return;
    this.#clearIdleTimer(r);
    const w = this.#idleWatcher;
    if (!w || !this.connected(id) || w.idleMS <= 0) return;
    const waitMS = this.attended(id) ? w.idleMS : Math.min(w.quietMS, w.idleMS);
    const elapsed = r.activity ? Math.max(0, this.#now() - r.activity.lastUse) : 0;
    r.idleTimer = setTimeout(
      () => {
        delete r.idleTimer;
        if (!this.connected(id) || this.#idleWatcher !== w) return;
        if (!this.isIdle(id, w.idleMS, w.quietMS)) return this.#scheduleIdleCheck(id, 15_000);
        void w.onIdle(id).then(
          (paused) => {
            if (!paused && this.connected(id) && this.#idleWatcher === w)
              this.#scheduleIdleCheck(id, 30_000);
          },
          () => {
            if (this.connected(id) && this.#idleWatcher === w) this.#scheduleIdleCheck(id, 30_000);
          },
        );
      },
      Math.max(minDelayMS, waitMS - elapsed + 250),
    );
    r.idleTimer.unref();
  }

  watchIdle(idleMS: number, quietMS: number, onIdle: (id: string) => Promise<boolean>): () => void {
    const watcher = { idleMS, quietMS, onIdle };
    this.#idleWatcher = watcher;
    for (const id of this.#attempts.keys()) this.#scheduleIdleCheck(id);
    return () => {
      if (this.#idleWatcher !== watcher) return;
      this.#idleWatcher = undefined;
      for (const r of this.#attempts.values()) this.#clearIdleTimer(r);
    };
  }

  #touch(id: string) {
    const r = this.#attempts.get(id);
    if (!r) return;
    const now = this.#now();
    if (r.activity) r.activity.lastUse = now;
    else r.activity = { lastUse: now, terminalsIdle: false, terminalObservedAt: now };
    this.#scheduleIdleCheck(id);
  }

  #requireBrowserAppChannel(id: string, ch: string) {
    const r = this.#attempts.get(id);
    if (
      !r?.connector ||
      !r.channelsReady ||
      this.#terminal.has(r.connector) ||
      !r.appChannels.has(ch)
    )
      throw new Error("Browser request requires a current declared App channel");
  }

  connected = (id: string) => Boolean(this.#attempts.get(id)?.connector);
  hasConnectedAttempts = () => [...this.#attempts.values()].some((r) => Boolean(r.connector));
  sourceConnected = (id: string) => {
    const r = this.#attempts.get(id);
    return Boolean(
      r?.connector &&
        r.sourceReady &&
        (!this.#terminal.has(r.connector) || this.#failedSource.has(r.connector)),
    );
  };
  ready = (id: string) => this.#attempts.get(id)?.phase === "ready";
  attended = (id: string) => this.#streams.attended(id);
  processes = (id: string): RuntimeProcessSnapshot[] =>
    [...(this.#attempts.get(id)?.processes.values() ?? [])].map((p) => ({ ...p }));
  hasAppChannel = (id: string, ch: string) => this.#attempts.get(id)?.appChannels.has(ch) === true;
  appChannels = (id: string) => [...(this.#attempts.get(id)?.appChannels ?? [])];
  suspend = (id: string) => this.#failAttempt(id, "Runtime is stopping");
  onAppRunning = (l: (id: string, app: string) => void) => {
    this.#appRunning.push(l);
  };
  onConnectivityChange = (l: (id: string, ev: RuntimeConnectivityEvent) => void) => {
    this.#connListeners.add(l);
    return () => this.#connListeners.delete(l);
  };
  onCommandState = (l: (id: string, data: string) => void) => {
    this.#cmdListeners.add(l);
    return () => this.#cmdListeners.delete(l);
  };

  #notifyWaiters(id: string) {
    const w = this.#attempts.get(id)?.updateWaiters;
    if (!w?.size) return;
    const list = [...w];
    w.clear();
    for (const wake of list) wake();
  }

  waitForUpdate(id: string, timeoutMS: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.resolve();
    const r = this.#attempt(id);
    return new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", done);
        r.updateWaiters.delete(done);
        this.#prune(id);
        resolve();
      };
      const timer = setTimeout(done, timeoutMS);
      timer.unref?.();
      signal?.addEventListener("abort", done, { once: true });
      r.updateWaiters.add(done);
    });
  }

  #emitConnectivity(id: string, ev: RuntimeConnectivityEvent) {
    for (const l of this.#connListeners)
      try {
        l(id, ev);
      } catch {}
  }

  #observeStatus(producer: WS, phase: string, error?: string) {
    if (producer.data.kind !== "connector") return;
    const { attemptID: id } = producer.data;
    const r = this.#attempts.get(id);
    if (!r) return;
    const terminal = phase === "stopped" || phase === "failed";
    if (r.authority && r.terminalObs === r.authority && !terminal) return;
    if (terminal) r.terminalObs = r.authority;
    void Promise.resolve()
      .then(() => this.#onStatus(id, phase, error))
      .catch(() =>
        console.error("Runtime status observation is unavailable; recorded intent was retained"),
      )
      .finally(() => {
        this.#notifyWaiters(id);
        this.#prune(id);
      });
  }

  allow(id: string, generation: number, tokenHash: string, actorUID?: string) {
    this.#attempt(id).authority = {
      tokenHash,
      generation,
      ...(actorUID ? { actorUID } : {}),
    };
  }

  authorize(req: Request, hashToken: (token: string) => string): RuntimeSocketData | null {
    const auth = req.headers.get("authorization");
    const attemptID = req.headers.get("x-kabiro-runtime-attempt");
    const generation = Number(req.headers.get("x-kabiro-runtime-generation"));
    if (!auth?.startsWith("Bearer ") || !attemptID || !Number.isSafeInteger(generation))
      return null;
    const exp = this.#attempts.get(attemptID)?.authority;
    if (
      !exp ||
      exp.generation !== generation ||
      (exp.actorUID !== undefined &&
        req.headers.get("x-kabiro-runtime-actor-uid") !== exp.actorUID) ||
      exp.tokenHash !== hashToken(auth.slice(7))
    )
      return null;
    return { kind: "connector", attemptID, generation };
  }

  open(socket: WS) {
    if (socket.data.kind === "browser") return this.#streams.openBrowser(socket);
    const { attemptID: id } = socket.data;
    const r = this.#attempt(id);
    const [wasConnected, existing] = [this.connected(id), r.connector];
    r.phase = "connecting";
    r.sourceReady = false;
    r.channelsReady = false;
    this.#failedSource.delete(socket);
    r.connector = socket;
    this.#syncPhase(r);
    if (existing && existing !== socket) {
      this.#failedSource.delete(existing);
      this.#failAttempt(id, "Runtime channel superseded", existing);
      try {
        existing.close(1000, "Connector superseded");
      } catch {}
    }
    this.#touch(id);
    if (!wasConnected && this.connected(id)) {
      this.#notifyWaiters(id);
      this.#emitConnectivity(id, "connected");
    }
  }

  message(socket: WS, raw: string | Uint8Array) {
    if (socket.data.kind === "browser") return this.#streams.messageBrowser(socket, raw);
    if (this.#attempts.get(socket.data.attemptID)?.connector !== socket) return;
    if (typeof raw !== "string") {
      const bin = decodeBinaryFrame(raw);
      if (bin) {
        if (bin.type === "process-output") {
          this.#appendProcessOutput(socket.data.attemptID, bin.process, bin.payload);
          return;
        }
        return this.#streams.handleBinaryFrame(socket, bin);
      }
    }
    let msg: ConnectorMessage;
    try {
      const text =
        typeof raw === "string"
          ? raw
          : Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString("utf8");
      const parsed: unknown = JSON.parse(text);
      if (!parsed || typeof parsed !== "object") return;
      msg = parsed as ConnectorMessage;
    } catch {
      return;
    }
    if (!this.#handleLifecycle(socket, msg) && !this.#handleOpResponse(socket, msg))
      this.#streams.handleStreamMessage(socket, msg);
  }

  close(socket: WS) {
    if (socket.data.kind === "browser") {
      const id = socket.data.attemptID;
      this.#streams.closeBrowser(socket);
      return this.#scheduleIdleCheck(id);
    }
    const { attemptID: id } = socket.data;
    const r = this.#attempts.get(id);
    if (!r || r.connector !== socket) return;
    delete r.connector;
    this.#clearIdleTimer(r);
    r.sourceReady = false;
    r.channelsReady = false;
    this.#syncPhase(r);
    this.#failAttempt(id, "Runtime channel disconnected", socket);
    this.#emitConnectivity(id, "disconnected");
    if (this.#terminal.has(socket)) return this.#prune(id);
    this.#observeStatus(socket, "reconnecting", "connector reconnecting");
    this.#clearDisconnect(id);
    const timer = setTimeout(() => {
      if (this.#attempts.get(id) !== r) return;
      delete r.disconnectTimer;
      if (!r.connector) this.#observeStatus(socket, "disconnected", "connector did not reconnect");
      this.#prune(id);
    }, 15_000);
    timer.unref?.();
    r.disconnectTimer = timer;
  }

  #clearDisconnect(id: string) {
    const r = this.#attempts.get(id);
    if (!r?.disconnectTimer) return;
    clearTimeout(r.disconnectTimer);
    delete r.disconnectTimer;
  }

  #syncReadyChannels(
    id: string,
    r: AttemptRecord,
    channels: NonNullable<ConnectorMessage["channels"]>,
    msg: ConnectorMessage,
    alreadyReady: boolean,
  ) {
    if (!alreadyReady) {
      if (r.activity) r.activity.terminalsIdle = false;
      this.#observeTerminals(id, msg);
      r.commandCount = msg.commandCount ?? 0;
    } else {
      if (msg.terminalCount !== undefined || msg.terminalBusy !== undefined)
        this.#observeTerminals(id, msg);
      if (isBoundedInt(msg.commandCount, 8)) r.commandCount = msg.commandCount;
    }
    r.appChannels.clear();
    for (const ch of channels)
      if (ch.kind === "app" && isAppProcessName(ch.name)) r.appChannels.add(ch.name);
    if (!alreadyReady) r.processes.clear();
    else
      for (const name of [...r.processes.keys()])
        if (!r.appChannels.has(name)) r.processes.delete(name);
    this.processEvents.snapshot(id);
  }

  #handleHello(socket: WS, id: string, msg: ConnectorMessage) {
    const r = this.#attempt(id);
    const channels = msg.channels ?? [];
    const hadSource = r.sourceReady;
    const alreadyReady = r.channelsReady;
    r.sourceReady = channels.some((c) => c.name === "source" && c.kind === "source");
    r.channelsReady = channels.some((c) => c.kind !== "source");
    this.#syncPhase(r);
    this.#clearDisconnect(id);
    if (r.channelsReady) {
      this.#syncReadyChannels(id, r, channels, msg, alreadyReady);
      if (this.ready(id)) {
        this.#notifyWaiters(id);
        this.#observeStatus(socket, "ready");
        this.#emitConnectivity(id, "ready");
        return;
      }
    }
    if (r.sourceReady && !hadSource) {
      this.#observeStatus(socket, "source-ready");
      this.#emitConnectivity(id, "source-ready");
    }
    this.#notifyWaiters(id);
  }

  #appendProcessOutput(id: string, name: string, payload: Uint8Array) {
    if (payload.byteLength > 36 << 10 || !isAppProcessName(name)) return;
    const proc = this.#process(id, name);
    if (!proc) return;
    let decoder = this.#processDecoders.get(proc);
    if (!decoder) {
      decoder = new TextDecoder("utf-8", { fatal: false });
      this.#processDecoders.set(proc, decoder);
    }
    const chunk = decoder.decode(payload, { stream: true });
    if (!chunk) return;
    proc.output = trimProcessOutput(`${proc.output}${chunk}`);
    this.processEvents.appendOutput(id, name, chunk);
  }

  #applyProcessState(id: string, procName: string, msg: ConnectorMessage) {
    const proc = this.#process(id, procName);
    if (!proc) return;
    const next = msg.processState as RuntimeProcessSnapshot["state"];
    const wasRunning = proc.state === "running";
    proc.state = next;
    if (next === "running" && !wasRunning) for (const l of this.#appRunning) l(id, procName);
    if (msg.processLabel?.trim() && msg.processLabel.length <= 64) proc.label = msg.processLabel;
    if (msg.startedAt && !Number.isNaN(Date.parse(msg.startedAt))) proc.startedAt = msg.startedAt;
    else delete proc.startedAt;
    if (typeof msg.exitCode === "number" && Number.isSafeInteger(msg.exitCode))
      proc.exitCode = msg.exitCode;
    else delete proc.exitCode;
    this.processEvents.state(id, proc);
  }

  #handleStatus(socket: WS, id: string, phase: string, error?: string) {
    if (phase === "stopped" || phase === "failed") {
      const r = this.#attempts.get(id);
      this.#terminal.add(socket);
      if (phase === "failed" && r?.connector === socket && r.sourceReady)
        this.#failedSource.add(socket);
      else this.#failedSource.delete(socket);
      if (r) this.#syncPhase(r);
    }
    this.#clearDisconnect(id);
    this.#observeStatus(socket, phase, error);
  }

  #handleLifecycle(socket: WS, msg: ConnectorMessage): boolean {
    if (socket.data.kind !== "connector") return false;
    const { attemptID: id } = socket.data;
    if (msg.type === "status" && msg.phase) {
      this.#handleStatus(socket, id, msg.phase, msg.error);
      return true;
    }
    if (msg.type === "hello") {
      this.#handleHello(socket, id, msg);
      return true;
    }
    if (
      msg.type === "process-state" &&
      isAppProcessName(msg.process) &&
      msg.processState &&
      VALID_STATES.has(msg.processState)
    ) {
      this.#applyProcessState(id, msg.process, msg);
      return true;
    }
    if (msg.type === "terminal-state") {
      this.#observeTerminals(id, msg);
      if (isBoundedInt(msg.commandCount, 8)) this.#attempt(id).commandCount = msg.commandCount;
      return true;
    }
    if (msg.type === "command-state") {
      if (isBoundedInt(msg.commandCount, 8)) this.#attempt(id).commandCount = msg.commandCount;
      if (msg.data && msg.data.length <= 16_384)
        for (const l of this.#cmdListeners) l(id, msg.data);
      return true;
    }
    return false;
  }

  #handleOpResponse(socket: WS, msg: ConnectorMessage): boolean {
    if (socket.data.kind !== "connector" || msg.type !== "operation-response" || !msg.operationId)
      return false;
    const { attemptID } = socket.data;
    const p = this.#pendingOps.take(
      msg.operationId,
      (e) =>
        e.meta.attemptID === attemptID &&
        e.meta.connector === socket &&
        this.#attempts.get(attemptID)?.connector === socket &&
        (!msg.action || e.meta.action === msg.action),
    );
    if (!p) return true;
    if (msg.error) p.reject(new RuntimeParentOperationError(p.meta.action, msg.error));
    else
      p.resolve({
        ...(msg.commitSha ? { commitSHA: msg.commitSha } : {}),
        ...(msg.remoteSha ? { remoteSHA: msg.remoteSha } : {}),
        ...(msg.data !== undefined ? { data: msg.data } : {}),
      });
    return true;
  }

  #dispatch(
    attemptID: string,
    payload: Record<string, string | number>,
    timeoutMS: number,
  ): Promise<ParentOperationResult> {
    const connector = this.#attempts.get(attemptID)?.connector;
    if (!connector) return Promise.reject(new Error("Runtime connector is not ready"));
    if (this.#terminal.has(connector) && !this.#failedSource.has(connector))
      return Promise.reject(new Error("Runtime connector is in a terminal state"));
    const opID = payload["operationId"];
    if (typeof opID !== "string" || !opID)
      return Promise.reject(new Error("Operation identity is required"));
    const action = String(payload["action"] ?? "");
    const existing = this.#pendingOps.get(opID);
    if (existing) {
      if (existing.meta.attemptID !== attemptID || existing.meta.action !== action)
        return Promise.reject(new Error("Runtime operation identity has conflicting input"));
      return existing.promise;
    }
    const target = this.#pendingOps.add(
      opID,
      { attemptID, connector, action },
      timeoutMS,
      "Runtime operation timed out",
    );
    try {
      if (connector.send(JSON.stringify({ ...payload, type: "operation-request" })) === 0)
        throw new Error("Runtime operation could not be sent");
      this.#touch(attemptID);
    } catch (cause) {
      this.#pendingOps.cancel(
        opID,
        cause instanceof Error ? cause : new Error("Runtime operation send failed"),
        target,
      );
    }
    return target.promise;
  }

  parentOperation = (
    id: string,
    op: Record<string, string | number> & { operationId: string; action: string },
  ) => this.#dispatch(id, { ...op }, 60_000);
  async childOperation(id: string, op: Record<string, string>, timeoutMS = 20_000) {
    if (op["operationId"] && this.#pendingOps.has(op["operationId"]))
      throw new Error("Runtime operation is already pending");
    await this.childRequest(id, op, timeoutMS);
  }
  childRequest = (id: string, op: Record<string, string>, timeoutMS = 20_000) =>
    this.#dispatch(id, { ...op }, timeoutMS).then((r) => r.data);
  openBrowserAppSocket = (...args: Parameters<RuntimeStreamManager["openBrowserApp"]>) =>
    this.#streams.openBrowserApp(...args);

  request(
    id: string,
    ch: string,
    req: Request,
    path: string,
    accessToken?: string,
    originScoped = false,
  ) {
    return this.#streams.requestHTTP(
      id,
      ch,
      req,
      path,
      () => ({
        headers:
          ch === "source"
            ? Object.fromEntries(
                [
                  "x-kabiro-source-raw",
                  "x-kabiro-source-path",
                  "x-kabiro-source-version",
                  "if-none-match",
                ]
                  .map((k) => [k, req.headers.get(k)] as const)
                  .filter((pair): pair is [string, string] => pair[1] !== null),
              )
            : this.hasAppChannel(id, ch)
              ? appRuntimeHeaders(req, path, originScoped)
              : safeRuntimeHeaders(req.headers),
      }),
      accessToken,
      () => {
        const p = new URL(req.url).pathname;
        return this.hasAppChannel(id, ch) && p.startsWith("/runtime/")
          ? {
              appPath: p.slice(0, p.length - new URL(path, req.url).pathname.length),
              originScopedCookies: originScoped,
            }
          : {};
      },
    );
  }

  async requestBrowserApp(id: string, ch: string, req: Request, path: string) {
    this.#requireBrowserAppChannel(id, ch);
    return this.#streams.requestHTTP(id, ch, req, path, () => {
      this.#requireBrowserAppChannel(id, ch);
      return filterRuntimeHeaders(req.headers, "browser-app");
    });
  }

  stop(id: string) {
    const r = this.#attempts.get(id);
    if (r) delete r.authority;
    this.#streams.closeBrowserApps(id, "Browser App WebSocket authority ended");
    if (!r?.connector) {
      this.#prune(id);
      return false;
    }
    return r.connector.send(JSON.stringify({ type: "stop" })) !== 0;
  }

  revokeAccess(match: string | ((token: string) => boolean)) {
    this.processEvents.revokeAccess(match);
    this.#streams.revokeAccess(match);
  }

  revoke(id: string) {
    const r = this.#attempts.get(id);
    if (r) {
      this.#attempts.delete(id);
      this.#clearIdleTimer(r);
      if (r.disconnectTimer) clearTimeout(r.disconnectTimer);
      const wasConnected = Boolean(r.connector);
      for (const wake of [...r.updateWaiters]) wake();
      r.updateWaiters.clear();
      r.connector?.close(1000, "Runtime stopped");
      if (wasConnected) this.#emitConnectivity(id, "disconnected");
    }
    this.#failAttempt(id, "Runtime stopped");
  }

  use(id: string) {
    if (!this.connected(id)) return false;
    this.#touch(id);
    return true;
  }

  isIdle(id: string, idleMS: number, quietMS = idleMS) {
    const r = this.#attempts.get(id);
    const a = r?.activity;
    return !(
      !r ||
      !a?.terminalsIdle ||
      r.commandCount !== 0 ||
      this.#now() - a.terminalObservedAt > 15_000 ||
      this.#now() - a.lastUse < (this.attended(id) ? idleMS : Math.min(quietMS, idleMS)) ||
      !this.connected(id) ||
      this.#streams.hasAwakeHTTP(id) ||
      [...this.#pendingOps.values()].some((op) => op.meta.attemptID === id)
    );
  }

  #observeTerminals(id: string, msg: ConnectorMessage) {
    const a = this.#attempts.get(id)?.activity;
    if (!a) return;
    const { terminalCount: count, terminalBusy: busy } = msg;
    const idle = isBoundedInt(count, 8) && isBoundedInt(busy, count) && count === 0 && busy === 0;
    const now = this.#now();
    const becameIdle = idle && !a.terminalsIdle;
    if (!idle || !a.terminalsIdle) a.lastUse = now;
    a.terminalsIdle = idle;
    a.terminalObservedAt = now;
    if (becameIdle || !idle) this.#scheduleIdleCheck(id);
  }

  #process(id: string, name: string) {
    const procs = this.#attempt(id).processes;
    let proc = procs.get(name);
    if (!proc) {
      if (procs.size >= 15) return;
      proc = { name, state: "starting", output: "" };
      procs.set(name, proc);
    }
    return proc;
  }

  #failAttempt(attemptID: string, message: string, connector?: WS) {
    this.#streams.failAttemptStreams(attemptID, message, connector);
    const error = new Error(message);
    this.#pendingOps.failAll(
      error,
      (e) => e.meta.attemptID === attemptID && (!connector || e.meta.connector === connector),
    );
  }
}
