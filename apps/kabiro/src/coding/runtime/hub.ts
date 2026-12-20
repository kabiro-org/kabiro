import type { ServerWebSocket } from "bun";
import { createPendingRpcMap } from "#runtime-kubernetes/frame-transport";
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
type Role = "parent" | "child";
type WS = ServerWebSocket<RuntimeSocketData>;
type OpMeta = { attemptID: string; connector: WS; action: string };
type AttemptRecord = {
  phase: AttemptPhase;
  parent?: WS;
  child?: WS;
  childReady: boolean;
  sourceParent: boolean;
  authority?: ConnectorAuthority;
  commandCount?: number;
  disconnectTimers: Partial<Record<Role, Timer>>;
  terminalObs: Partial<Record<Role, ConnectorAuthority | undefined>>;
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
  #idleWatcher:
    | { idleMS: number; quietMS: number; onIdle: (id: string) => Promise<boolean> }
    | undefined;
  readonly #attempts = new Map<string, AttemptRecord>();
  readonly #pendingParent = createPendingRpcMap<ParentOperationResult, OpMeta>();
  readonly #pendingChild = createPendingRpcMap<string | undefined, OpMeta>();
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
      connector: (id, role) => this.#attempts.get(id)?.[role],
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
        childReady: false,
        sourceParent: false,
        disconnectTimers: {},
        terminalObs: {},
        processes: new Map(),
        appChannels: new Set(),
        updateWaiters: new Set(),
      };
      this.#attempts.set(id, r);
    }
    return r;
  }

  #syncPhase(r: AttemptRecord): AttemptPhase {
    const parentLive = Boolean(r.parent && !this.#terminal.has(r.parent));
    const childLive = Boolean(r.child && r.childReady && !this.#terminal.has(r.child));
    r.phase =
      parentLive && childLive
        ? "ready"
        : r.parent && r.sourceParent && (parentLive || this.#failedSource.has(r.parent))
          ? "source-ready"
          : "connecting";
    return r.phase;
  }

  #prune(id: string) {
    const r = this.#attempts.get(id);
    if (
      r &&
      !r.parent &&
      !r.child &&
      !r.authority &&
      !r.disconnectTimers.parent &&
      !r.disconnectTimers.child &&
      !r.updateWaiters.size
    )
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
    const watcher = this.#idleWatcher;
    if (!watcher || !this.connected(id) || watcher.idleMS <= 0) return;
    const waitMS = this.attended(id) ? watcher.idleMS : Math.min(watcher.quietMS, watcher.idleMS);
    const elapsed = r.activity ? Math.max(0, this.#now() - r.activity.lastUse) : 0;
    const delay = Math.max(minDelayMS, waitMS - elapsed + 250);
    r.idleTimer = setTimeout(() => {
      delete r.idleTimer;
      if (!this.connected(id) || this.#idleWatcher !== watcher) return;
      if (!this.isIdle(id, watcher.idleMS, watcher.quietMS)) {
        this.#scheduleIdleCheck(id, 15_000);
        return;
      }
      void watcher.onIdle(id).then(
        (paused) => {
          if (!paused && this.connected(id) && this.#idleWatcher === watcher)
            this.#scheduleIdleCheck(id, 30_000);
        },
        () => {
          if (this.connected(id) && this.#idleWatcher === watcher)
            this.#scheduleIdleCheck(id, 30_000);
        },
      );
    }, delay);
    r.idleTimer.unref();
  }

  watchIdle(idleMS: number, quietMS: number, onIdle: (id: string) => Promise<boolean>): () => void {
    const watcher = { idleMS, quietMS, onIdle };
    this.#idleWatcher = watcher;
    for (const id of this.#attempts.keys()) this.#scheduleIdleCheck(id);
    return () => {
      if (this.#idleWatcher === watcher) {
        this.#idleWatcher = undefined;
        for (const r of this.#attempts.values()) this.#clearIdleTimer(r);
      }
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
    if (!r?.child || !r.childReady || this.#terminal.has(r.child) || !r.appChannels.has(ch))
      throw new Error("Browser request requires a current declared App channel");
  }

  connected = (id: string) =>
    Boolean(this.#attempts.get(id)?.parent && this.#attempts.get(id)?.child);
  hasConnectedAttempts = () => {
    for (const r of this.#attempts.values()) if (r.parent && r.child) return true;
    return false;
  };
  parentConnected = (id: string) => Boolean(this.#attempts.get(id)?.parent);
  sourceConnected = (id: string) => {
    const r = this.#attempts.get(id);
    return Boolean(
      r?.parent &&
        r.sourceParent &&
        (!this.#terminal.has(r.parent) || this.#failedSource.has(r.parent)),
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
    for (const l of this.#connListeners) {
      try {
        l(id, ev);
      } catch {}
    }
  }

  #emitReadyIfReady(socket: WS, id: string) {
    if (!this.ready(id)) return false;
    this.#notifyWaiters(id);
    this.#observeStatus(socket, "ready");
    this.#emitConnectivity(id, "ready");
    return true;
  }

  #observeStatus(producer: WS, phase: string, error?: string) {
    if (producer.data.kind !== "connector") return;
    const { attemptID: id, role } = producer.data;
    const r = this.#attempts.get(id);
    if (!r) return;
    const terminal = phase === "stopped" || phase === "failed";
    if (r.authority && r.terminalObs[role] === r.authority && !terminal) return;
    if (terminal) r.terminalObs[role] = r.authority;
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

  allow(id: string, generation: number, parentHash: string, childHash: string, actorUID?: string) {
    this.#attempt(id).authority = {
      parentHash,
      childHash,
      generation,
      ...(actorUID ? { actorUID } : {}),
    };
  }

  authorize(req: Request, hashToken: (token: string) => string): RuntimeSocketData | null {
    const auth = req.headers.get("authorization");
    const role = req.headers.get("x-kabiro-connector-role");
    const attemptID = req.headers.get("x-kabiro-runtime-attempt");
    const generation = Number(req.headers.get("x-kabiro-runtime-generation"));
    if (
      !auth?.startsWith("Bearer ") ||
      (role !== "parent" && role !== "child") ||
      !attemptID ||
      !Number.isSafeInteger(generation)
    )
      return null;
    const exp = this.#attempts.get(attemptID)?.authority;
    if (
      !exp ||
      exp.generation !== generation ||
      (exp.actorUID !== undefined &&
        req.headers.get("x-kabiro-runtime-actor-uid") !== exp.actorUID) ||
      (role === "parent" ? exp.parentHash : exp.childHash) !== hashToken(auth.slice(7))
    )
      return null;
    return { kind: "connector", role, attemptID, generation };
  }

  open(socket: WS) {
    if (socket.data.kind === "browser") return this.#streams.openBrowser(socket);
    const { attemptID: id, role } = socket.data;
    const r = this.#attempt(id);
    const [wasConnected, existing] = [this.connected(id), r[role]];
    r.phase = "connecting";
    if (role === "parent") {
      r.sourceParent = false;
      this.#failedSource.delete(socket);
    } else r.childReady = false;
    r[role] = socket;
    this.#syncPhase(r);
    if (existing && existing !== socket) {
      if (role === "parent") this.#failedSource.delete(existing);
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
    if (this.#attempts.get(socket.data.attemptID)?.[socket.data.role] !== socket) return;
    if (typeof raw !== "string") {
      const bin = decodeBinaryFrame(raw);
      if (bin) {
        if (bin.type === "process-output") {
          this.#appendProcessOutput(
            socket.data.attemptID,
            socket.data.role,
            bin.process,
            bin.payload,
          );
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
      this.#scheduleIdleCheck(id);
      return;
    }
    const { attemptID: id, role } = socket.data;
    const r = this.#attempts.get(id);
    if (!r || r[role] !== socket) return;
    const wasConnected = this.connected(id);
    delete r[role];
    this.#clearIdleTimer(r);
    if (role === "parent") {
      r.sourceParent = false;
      if (r.processes.delete("setup")) this.processEvents.changed(id);
    } else r.childReady = false;
    this.#syncPhase(r);
    this.#failAttempt(id, "Runtime channel disconnected", socket);
    if (wasConnected && !this.connected(id)) this.#emitConnectivity(id, "disconnected");
    if (this.#terminal.has(socket)) return this.#prune(id);
    this.#observeStatus(socket, "reconnecting", `${role} connector reconnecting`);
    this.#clearDisconnect(id, role);
    const timer = setTimeout(() => {
      if (this.#attempts.get(id) !== r) return;
      delete r.disconnectTimers[role];
      if (!r[role])
        this.#observeStatus(socket, "disconnected", `${role} connector did not reconnect`);
      this.#prune(id);
    }, 15_000);
    timer.unref?.();
    r.disconnectTimers[role] = timer;
  }

  #clearDisconnect(id: string, role: Role) {
    const r = this.#attempts.get(id);
    if (!r?.disconnectTimers[role]) return;
    clearTimeout(r.disconnectTimers[role]);
    delete r.disconnectTimers[role];
  }

  #handleChildHello(socket: WS, id: string, msg: ConnectorMessage) {
    const r = this.#attempt(id);
    const alreadyReady = r.childReady;
    r.childReady = true;
    this.#syncPhase(r);
    if (!alreadyReady) {
      if (r.activity) r.activity.terminalsIdle = false;
      this.#observeTerminals(id, msg);
      r.commandCount = msg.commandCount ?? 0;
    } else {
      if (msg.terminalCount !== undefined || msg.terminalBusy !== undefined)
        this.#observeTerminals(id, msg);
      if (isBoundedInt(msg.commandCount, 8)) r.commandCount = msg.commandCount;
    }
    this.#clearDisconnect(id, "child");
    const setup = r.processes.get("setup");
    r.appChannels.clear();
    for (const ch of msg.channels ?? [])
      if (ch.kind === "app" && isAppProcessName(ch.name)) r.appChannels.add(ch.name);
    if (!alreadyReady) {
      r.processes.clear();
      if (setup) r.processes.set("setup", setup);
    } else {
      for (const name of [...r.processes.keys()])
        if (name !== "setup" && !r.appChannels.has(name)) r.processes.delete(name);
    }
    this.processEvents.changed(id);
    this.#emitReadyIfReady(socket, id);
  }

  #handleProcessState(id: string, role: Role, procName: string, msg: ConnectorMessage) {
    const proc = this.#process(id, procName);
    if (!proc) return;
    const next = msg.processState as RuntimeProcessSnapshot["state"];
    const wasRunning = proc.state === "running";
    proc.state = next;
    if (role === "child" && next === "running" && !wasRunning)
      for (const l of this.#appRunning) l(id, procName);
    if (procName === "setup") proc.label = "Project setup";
    else if (msg.processLabel?.trim() && msg.processLabel.length <= 64)
      proc.label = msg.processLabel;
    if (msg.startedAt && !Number.isNaN(Date.parse(msg.startedAt))) proc.startedAt = msg.startedAt;
    else delete proc.startedAt;
    if (typeof msg.exitCode === "number" && Number.isSafeInteger(msg.exitCode))
      proc.exitCode = msg.exitCode;
    else delete proc.exitCode;
    this.processEvents.changed(id);
  }

  #processDecoders = new WeakMap<object, TextDecoder>();

  #appendProcessOutput(id: string, role: Role, name: string, payload: Uint8Array) {
    if (payload.byteLength > 36 << 10) return;
    const procName = (role === "parent" ? name === "setup" : isAppProcessName(name))
      ? name
      : undefined;
    if (!procName) return;
    const proc = this.#process(id, procName);
    if (!proc) return;
    let decoder = this.#processDecoders.get(proc);
    if (!decoder) {
      decoder = new TextDecoder("utf-8", { fatal: false });
      this.#processDecoders.set(proc, decoder);
    }
    const chunk = decoder.decode(payload, { stream: true });
    if (!chunk) return;
    proc.output = trimProcessOutput(procName, `${proc.output}${chunk}`);
    this.processEvents.appendOutput(id, procName, chunk);
  }

  #handleProcessMsg(id: string, role: Role, msg: ConnectorMessage): boolean {
    const procName = (role === "parent" ? msg.process === "setup" : isAppProcessName(msg.process))
      ? msg.process
      : undefined;
    if (!procName) return false;
    if (msg.type === "process-state" && msg.processState && VALID_STATES.has(msg.processState)) {
      this.#handleProcessState(id, role, procName, msg);
      return true;
    }
    if (msg.type === "process-output" && msg.data && msg.data.length <= 48 << 10) {
      this.#appendProcessOutput(id, role, procName, Buffer.from(msg.data, "base64"));
      return true;
    }
    return false;
  }

  #handleChildLifecycle(socket: WS, id: string, msg: ConnectorMessage): boolean {
    if (msg.type === "hello" && msg.role === "child") {
      this.#handleChildHello(socket, id, msg);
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

  #handleLifecycle(socket: WS, msg: ConnectorMessage): boolean {
    if (socket.data.kind !== "connector") return false;
    const { attemptID: id, role } = socket.data;
    if (msg.type === "status" && msg.phase) {
      if (msg.phase === "stopped" || msg.phase === "failed") {
        const r = this.#attempts.get(id);
        this.#terminal.add(socket);
        if (role === "parent" && msg.phase === "failed" && r?.parent === socket && r.sourceParent)
          this.#failedSource.add(socket);
        else this.#failedSource.delete(socket);
        if (r) this.#syncPhase(r);
      }
      if (role === "parent") this.#clearDisconnect(id, "parent");
      this.#observeStatus(socket, msg.phase, msg.error);
      return true;
    }
    if (role === "child" && this.#handleChildLifecycle(socket, id, msg)) return true;
    if (this.#handleProcessMsg(id, role, msg)) return true;
    if (role !== "parent" || msg.type !== "hello" || msg.role !== "parent") return false;
    const r = this.#attempt(id);
    r.sourceParent = Boolean(msg.channels?.some((c) => c.name === "source" && c.kind === "source"));
    this.#syncPhase(r);
    this.#clearDisconnect(id, "parent");
    if (!this.#emitReadyIfReady(socket, id) && r.sourceParent) {
      this.#observeStatus(socket, "source-ready");
      this.#emitConnectivity(id, "source-ready");
    }
    this.#notifyWaiters(id);
    return true;
  }

  #handleOpResponse(socket: WS, msg: ConnectorMessage): boolean {
    if (socket.data.kind !== "connector" || msg.type !== "operation-response" || !msg.operationId)
      return false;
    const { attemptID, role } = socket.data;
    if (role === "child") {
      const p = this.#pendingChild.take(
        msg.operationId,
        (e) => e.meta.attemptID === attemptID && e.meta.connector === socket,
      );
      if (p) msg.error ? p.reject(new Error(msg.error)) : p.resolve(msg.data);
      return true;
    }
    const p = this.#pendingParent.take(
      msg.operationId,
      (e) =>
        e.meta.attemptID === attemptID &&
        e.meta.connector === socket &&
        this.#attempts.get(attemptID)?.parent === socket &&
        e.meta.action === msg.action,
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

  #dispatch<T>(
    role: Role,
    attemptID: string,
    payload: Record<string, string | number>,
    pendingMap: ReturnType<typeof createPendingRpcMap<T, OpMeta>>,
    timeoutMS: number,
  ): Promise<T> {
    const isParent = role === "parent";
    const connector = this.#attempts.get(attemptID)?.[role];
    if (!connector) return Promise.reject(new Error(`Runtime ${role} is not ready`));
    if (isParent && this.#terminal.has(connector))
      return Promise.reject(new Error("Runtime parent is in a terminal state"));
    const opID = payload["operationId"];
    if (typeof opID !== "string" || !opID)
      return Promise.reject(new Error("Operation identity is required"));
    const action = String(payload["action"] ?? "");
    const existing = pendingMap.get(opID);
    if (existing) {
      if (existing.meta.attemptID !== attemptID || existing.meta.action !== action)
        return Promise.reject(
          new Error(
            isParent
              ? "Runtime parent operation identity has conflicting input"
              : "Runtime child operation identity already has different input",
          ),
        );
      return existing.promise;
    }
    const target = pendingMap.add(
      opID,
      { attemptID, connector, action },
      timeoutMS,
      `Runtime ${role} operation timed out`,
    );
    try {
      if (connector.send(JSON.stringify({ ...payload, type: "operation-request" })) === 0)
        throw new Error(`Runtime ${role} operation could not be sent`);
      this.#touch(attemptID);
    } catch (cause) {
      pendingMap.cancel(
        opID,
        cause instanceof Error ? cause : new Error(`Runtime ${role} send failed`),
        target,
      );
    }
    return target.promise;
  }

  parentOperation = (
    id: string,
    op: Record<string, string | number> & { operationId: string; action: string },
  ) => this.#dispatch("parent", id, { ...op }, this.#pendingParent, 60_000);

  async childOperation(id: string, op: Record<string, string>, timeoutMS = 20_000) {
    if (op["operationId"] && this.#pendingChild.has(op["operationId"]))
      throw new Error("Runtime child operation is already pending");
    await this.childRequest(id, op, timeoutMS);
  }
  childRequest = (id: string, op: Record<string, string>, timeoutMS = 20_000) =>
    this.#dispatch("child", id, { ...op }, this.#pendingChild, timeoutMS);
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
    if (!r?.parent) {
      this.#prune(id);
      return false;
    }
    return r.parent.send(JSON.stringify({ type: "stop" })) !== 0;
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
      for (const role of ["parent", "child"] as const)
        if (r.disconnectTimers[role]) clearTimeout(r.disconnectTimers[role]);
      const wasConnected = Boolean(r.parent && r.child);
      for (const wake of [...r.updateWaiters]) wake();
      r.updateWaiters.clear();
      r.parent?.close(1000, "Runtime stopped");
      r.child?.close(1000, "Runtime stopped");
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
      [this.#pendingParent, this.#pendingChild].some((m) =>
        [...m.values()].some((op) => op.meta.attemptID === id),
      )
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
      if (name !== "setup" && procs.size - Number(procs.has("setup")) >= 15) return;
      proc = { name, state: "starting", output: "" };
      procs.set(name, proc);
    }
    return proc;
  }

  #failAttempt(attemptID: string, message: string, connector?: WS) {
    this.#streams.failAttemptStreams(attemptID, message, connector);
    const error = new Error(message);
    const match = (e: { meta: OpMeta }) =>
      e.meta.attemptID === attemptID && (!connector || e.meta.connector === connector);
    this.#pendingParent.failAll(error, match);
    this.#pendingChild.failAll(error, match);
  }
}
