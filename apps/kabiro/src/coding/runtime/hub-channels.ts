import type { ServerWebSocket } from "bun";
import {
  type AttemptActivity,
  type ConnectorAuthority,
  type ConnectorMessage,
  isAppProcessName,
  type ProcessMap,
  RuntimeProcessEvents,
  type RuntimeProcessSnapshot,
  type RuntimeSocketData,
  type StatusObservation,
} from "./hub-frames";

export type RuntimeConnectivityEvent = "connected" | "ready" | "source-ready" | "disconnected";

type ConnectorRole = "parent" | "child";

type AttemptChannelRecord = {
  parent?: ServerWebSocket<RuntimeSocketData>;
  child?: ServerWebSocket<RuntimeSocketData>;
  childReady: boolean;
  sourceParent: boolean;
  sourceEpoch?: number;
  authority?: ConnectorAuthority;
  commandCount?: number;
  disconnectTimers: Partial<Record<ConnectorRole, Timer>>;
  statusObservations: Partial<Record<ConnectorRole, StatusObservation>>;
  processes: ProcessMap;
  appChannels: Set<string>;
  appTargets: Map<string, string>;
  activity?: AttemptActivity;
  idleClaimed: boolean;
  updateWaiters: Set<() => void>;
};

const MAX_STATUS_RETRIES = 10;
const INITIAL_STATUS_RETRY_MS = 1_000;
const MAX_STATUS_RETRY_MS = 30_000;

export class RuntimeChannelState {
  readonly terminalSockets = new WeakSet<ServerWebSocket<RuntimeSocketData>>();
  readonly failedSourceParents = new WeakSet<ServerWebSocket<RuntimeSocketData>>();
  readonly commandListeners = new Set<(attemptID: string, data: string) => void>();
  readonly processEvents = new RuntimeProcessEvents((attemptID) => this.processes(attemptID));
  readonly #attempts = new Map<string, AttemptChannelRecord>();
  readonly #onStatus: (attemptID: string, phase: string, error?: string) => Promise<void>;
  readonly #appRunning: Array<(attemptID: string, app: string) => void> = [];
  readonly #connectivityListeners = new Set<
    (attemptID: string, event: RuntimeConnectivityEvent) => void
  >();
  readonly #now: () => number;

  constructor(
    onStatus: (attemptID: string, phase: string, error?: string) => Promise<void>,
    now: () => number = Date.now,
  ) {
    this.#onStatus = onStatus;
    this.#now = now;
  }

  #attempt(attemptID: string): AttemptChannelRecord {
    let record = this.#attempts.get(attemptID);
    if (!record) {
      record = {
        childReady: false,
        sourceParent: false,
        disconnectTimers: {},
        statusObservations: {},
        processes: new Map(),
        appChannels: new Set(),
        appTargets: new Map(),
        idleClaimed: false,
        updateWaiters: new Set(),
      };
      this.#attempts.set(attemptID, record);
    }
    return record;
  }

  #pruneIfEmpty(attemptID: string) {
    const record = this.#attempts.get(attemptID);
    if (!record) return;
    if (
      !record.parent &&
      !record.child &&
      !record.authority &&
      !record.disconnectTimers.parent &&
      !record.disconnectTimers.child &&
      !record.statusObservations.parent &&
      !record.statusObservations.child &&
      record.updateWaiters.size === 0 &&
      !record.idleClaimed
    ) {
      this.#attempts.delete(attemptID);
    }
  }

  connector(
    attemptID: string,
    role: ConnectorRole,
  ): ServerWebSocket<RuntimeSocketData> | undefined {
    return this.#attempts.get(attemptID)?.[role];
  }

  authority(attemptID: string): ConnectorAuthority | undefined {
    return this.#attempts.get(attemptID)?.authority;
  }

  revokeAuthority(attemptID: string): void {
    const record = this.#attempts.get(attemptID);
    if (!record) return;
    delete record.authority;
    this.#pruneIfEmpty(attemptID);
  }

  appTarget(attemptID: string, channel: string): string | undefined {
    return this.#attempts.get(attemptID)?.appTargets.get(channel);
  }

  isIdleClaimed(attemptID: string): boolean {
    return this.#attempts.get(attemptID)?.idleClaimed === true;
  }

  #notifyWaiters(attemptID: string) {
    const record = this.#attempts.get(attemptID);
    if (!record || record.updateWaiters.size === 0) return;
    const waiters = [...record.updateWaiters];
    record.updateWaiters.clear();
    for (const wake of waiters) wake();
  }

  /** Resolves on the next lifecycle/readiness update for this Attempt, timeout, or abort. */
  waitForUpdate(attemptID: string, timeoutMS: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.resolve();
    const record = this.#attempt(attemptID);
    return new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        try {
          clearTimeout(timer);
          signal?.removeEventListener("abort", done);
          record.updateWaiters.delete(done);
        } finally {
          this.#pruneIfEmpty(attemptID);
          resolve();
        }
      };
      const timer = setTimeout(done, timeoutMS);
      timer.unref?.();
      signal?.addEventListener("abort", done, { once: true });
      record.updateWaiters.add(done);
    });
  }

  onAppRunning(listener: (attemptID: string, app: string) => void) {
    this.#appRunning.push(listener);
  }

  onConnectivityChange(
    listener: (attemptID: string, event: RuntimeConnectivityEvent) => void,
  ): () => void {
    this.#connectivityListeners.add(listener);
    return () => this.#connectivityListeners.delete(listener);
  }

  #emitConnectivity(attemptID: string, event: RuntimeConnectivityEvent) {
    for (const listener of this.#connectivityListeners) {
      try {
        listener(attemptID, event);
      } catch {
        // Advisory connectivity listeners must never interrupt WebSocket callbacks.
      }
    }
  }

  onCommandState(listener: (attemptID: string, data: string) => void) {
    this.commandListeners.add(listener);
    return () => this.commandListeners.delete(listener);
  }

  observeStatus(producer: ServerWebSocket<RuntimeSocketData>, phase: string, error?: string) {
    if (producer.data.kind !== "connector") return;
    const { attemptID, role } = producer.data;
    const record = this.#attempts.get(attemptID);
    if (!record) return;
    const authority = record.authority;
    const terminal = ["stopped", "failed"].includes(phase);
    const previous = record.statusObservations[role];
    if (previous && previous.authority === authority && previous.terminal && !terminal) return;
    if (previous?.timer) clearTimeout(previous.timer);
    const observation: StatusObservation = { authority, terminal };
    record.statusObservations[role] = observation;
    let retries = 0;
    const forget = () => {
      if (record.statusObservations[role] !== observation) return;
      if (observation.timer) clearTimeout(observation.timer);
      delete record.statusObservations[role];
      this.#notifyWaiters(attemptID);
      this.#pruneIfEmpty(attemptID);
    };
    const relevant = () => {
      if (
        !authority ||
        this.#attempts.get(attemptID) !== record ||
        record.authority !== authority ||
        record.statusObservations[role] !== observation
      )
        return false;
      if (terminal) return true;
      return phase === "reconnecting" || phase === "disconnected"
        ? !record[role]
        : record[role] === producer;
    };
    const unavailable = () => {
      // Status is observation, not authority to replay a create or inference.
      // Never let its rejected database work escape a WebSocket callback.
      if (!relevant()) {
        forget();
        return;
      }
      if (retries >= MAX_STATUS_RETRIES) {
        console.error("Runtime status observation exhausted retries; recorded intent was retained");
        forget();
        return;
      }
      console.error("Runtime status observation is unavailable; recorded intent was retained");
      const delayMS = Math.min(INITIAL_STATUS_RETRY_MS * 2 ** retries, MAX_STATUS_RETRY_MS);
      retries++;
      // Keep healthy compute connected. A fresh observation supersedes this
      // retry, and revocation cancels it. Terminal facts survive producer close.
      observation.timer = setTimeout(() => {
        delete observation.timer;
        if (!relevant()) {
          forget();
          return;
        }
        deliver();
      }, delayMS);
      observation.timer.unref();
    };
    const deliver = () => {
      try {
        void this.#onStatus(attemptID, phase, error).then(forget, unavailable);
      } catch {
        unavailable();
      }
    };
    deliver();
  }

  allow(
    attemptID: string,
    generation: number,
    parentHash: string,
    childHash: string,
    actorUID?: string,
  ) {
    this.#attempt(attemptID).authority = {
      parentHash,
      childHash,
      generation,
      ...(actorUID ? { actorUID } : {}),
    };
  }

  authorize(request: Request, hashToken: (token: string) => string): RuntimeSocketData | null {
    const authorization = request.headers.get("authorization");
    const role = request.headers.get("x-kabiro-connector-role");
    const attemptID = request.headers.get("x-kabiro-runtime-attempt");
    const generation = Number(request.headers.get("x-kabiro-runtime-generation"));
    if (
      !authorization?.startsWith("Bearer ") ||
      (role !== "parent" && role !== "child") ||
      !attemptID ||
      !Number.isSafeInteger(generation)
    )
      return null;
    const expected = this.#attempts.get(attemptID)?.authority;
    if (
      !expected ||
      expected.generation !== generation ||
      (expected.actorUID !== undefined &&
        request.headers.get("x-kabiro-runtime-actor-uid") !== expected.actorUID) ||
      (role === "parent" ? expected.parentHash : expected.childHash) !==
        hashToken(authorization.slice(7))
    )
      return null;
    return { kind: "connector", role, attemptID, generation };
  }

  openConnector(
    socket: ServerWebSocket<RuntimeSocketData>,
    failAttemptStreams?: (
      attemptID: string,
      message: string,
      connector?: ServerWebSocket<RuntimeSocketData>,
    ) => void,
  ) {
    if (socket.data.kind !== "connector") return;
    const { attemptID, role } = socket.data;
    const record = this.#attempt(attemptID);
    const wasConnected = this.connected(attemptID);
    const existing = record[role];
    record.idleClaimed = false;
    if (role === "parent") {
      record.sourceParent = false;
      delete record.sourceEpoch;
      this.failedSourceParents.delete(socket);
    } else {
      record.childReady = false;
    }
    record[role] = socket;
    if (existing && existing !== socket) {
      if (role === "parent") this.failedSourceParents.delete(existing);
      failAttemptStreams?.(attemptID, "Runtime channel superseded", existing);
      try {
        existing.close(1000, "Connector superseded");
      } catch {
        // Half-open socket may already be closed at the transport layer.
      }
    }
    this.touch(attemptID);
    if (!wasConnected && this.connected(attemptID)) {
      this.#notifyWaiters(attemptID);
      this.#emitConnectivity(attemptID, "connected");
    }
  }

  isCurrentConnector(socket: ServerWebSocket<RuntimeSocketData>): boolean {
    if (socket.data.kind !== "connector") return false;
    return this.#attempts.get(socket.data.attemptID)?.[socket.data.role] === socket;
  }

  #recordTerminalStatus(
    socket: ServerWebSocket<RuntimeSocketData>,
    message: ConnectorMessage,
    checkBrowserApps: (attemptID: string) => void,
  ) {
    if (socket.data.kind !== "connector") return;
    if (message.type !== "status" || !["stopped", "failed"].includes(message.phase ?? "")) return;
    const record = this.#attempts.get(socket.data.attemptID);
    this.terminalSockets.add(socket);
    checkBrowserApps(socket.data.attemptID);
    if (
      socket.data.role === "parent" &&
      message.phase === "failed" &&
      record?.parent === socket &&
      record.sourceParent
    )
      this.failedSourceParents.add(socket);
    else this.failedSourceParents.delete(socket);
  }

  #recordValidCommandCount(attemptID: string, count: unknown) {
    if (typeof count === "number" && Number.isSafeInteger(count) && count >= 0 && count <= 8)
      this.#attempt(attemptID).commandCount = count;
  }

  #clearDisconnectTimer(attemptID: string, role: ConnectorRole) {
    const record = this.#attempts.get(attemptID);
    const timer = record?.disconnectTimers[role];
    if (timer) clearTimeout(timer);
    if (record) delete record.disconnectTimers[role];
  }

  #syncChildHelloActivity(
    record: AttemptChannelRecord,
    attemptID: string,
    message: ConnectorMessage,
    alreadyReady: boolean,
  ) {
    if (!alreadyReady) {
      if (record.activity) {
        record.activity.terminals = null;
        record.activity.busyTerminals = null;
        record.activity.revision = -1;
      }
      this.observeTerminals(attemptID, message);
      record.commandCount = message.commandCount ?? 0;
      return;
    }
    if (message.terminalCount !== undefined || message.terminalRevision !== undefined) {
      this.observeTerminals(attemptID, message);
    }
    if (message.commandCount !== undefined) {
      this.#recordValidCommandCount(attemptID, message.commandCount);
    }
  }

  #refreshChildChannels(
    record: AttemptChannelRecord,
    message: ConnectorMessage,
    alreadyReady: boolean,
  ) {
    const setup = record.processes.get("setup");
    const nextAppChannels = new Set<string>();
    record.appChannels.clear();
    record.appTargets.clear();
    for (const channel of message.channels ?? []) {
      if (channel.kind === "app" && isAppProcessName(channel.name)) {
        nextAppChannels.add(channel.name);
        record.appChannels.add(channel.name);
        if (typeof channel.target === "string") record.appTargets.set(channel.name, channel.target);
      }
    }
    if (!alreadyReady) {
      record.processes.clear();
      if (setup) record.processes.set("setup", setup);
      return;
    }
    for (const name of [...record.processes.keys()]) {
      if (name !== "setup" && !nextAppChannels.has(name)) record.processes.delete(name);
    }
  }

  #handleChildHello(
    socket: ServerWebSocket<RuntimeSocketData>,
    attemptID: string,
    message: ConnectorMessage,
    checkBrowserApps: (attemptID: string) => void,
  ) {
    const record = this.#attempt(attemptID);
    const alreadyReady = record.childReady;
    record.childReady = true;
    this.#syncChildHelloActivity(record, attemptID, message, alreadyReady);
    this.#clearDisconnectTimer(attemptID, "child");
    this.#refreshChildChannels(record, message, alreadyReady);
    this.processEvents.changed(attemptID);
    checkBrowserApps(attemptID);
    if (this.ready(attemptID)) {
      this.#notifyWaiters(attemptID);
      this.observeStatus(socket, "ready");
      this.#emitConnectivity(attemptID, "ready");
    }
  }

  #handleChildMessage(
    socket: ServerWebSocket<RuntimeSocketData>,
    attemptID: string,
    message: ConnectorMessage,
    checkBrowserApps: (attemptID: string) => void,
  ): boolean {
    if (message.type === "hello" && message.role === "child") {
      this.#handleChildHello(socket, attemptID, message, checkBrowserApps);
      return true;
    }
    if (message.type === "terminal-state") {
      this.observeTerminals(attemptID, message);
      this.#recordValidCommandCount(attemptID, message.commandCount);
      return true;
    }
    if (message.type === "command-state") {
      this.#recordValidCommandCount(attemptID, message.commandCount);
      if (message.data && message.data.length <= 16_384)
        for (const listener of this.commandListeners) listener(attemptID, message.data);
      return true;
    }
    if (message.type === "status" && message.phase) {
      this.observeStatus(socket, message.phase, message.error);
      return true;
    }
    return false;
  }

  #handleProcessState(
    attemptID: string,
    role: ConnectorRole,
    processName: string,
    message: ConnectorMessage,
  ): boolean {
    if (
      message.type !== "process-state" ||
      (message.processState !== "starting" &&
        message.processState !== "running" &&
        message.processState !== "stopping" &&
        message.processState !== "stopped" &&
        message.processState !== "failed")
    )
      return false;
    const process = this.#process(attemptID, processName);
    if (!process) return true;
    const wasRunning = process.state === "running";
    process.state = message.processState;
    if (role === "child" && message.processState === "running" && !wasRunning)
      for (const listener of this.#appRunning) listener(attemptID, processName);
    if (processName === "setup") {
      process.label = "Project setup";
    } else if (message.processLabel?.trim() && message.processLabel.length <= 64) {
      process.label = message.processLabel;
    }
    if (message.startedAt && !Number.isNaN(Date.parse(message.startedAt))) {
      process.startedAt = message.startedAt;
    } else {
      delete process.startedAt;
    }
    if (typeof message.exitCode === "number" && Number.isSafeInteger(message.exitCode)) {
      process.exitCode = message.exitCode;
    } else delete process.exitCode;
    this.processEvents.changed(attemptID);
    return true;
  }

  #handleProcessOutput(attemptID: string, processName: string, data: string) {
    const process = this.#process(attemptID, processName);
    if (!process) return;
    const output = Buffer.from(data, "base64").toString("utf8");
    const combined = `${process.output}${output}`;
    const tail = combined.slice(-(32 << 10));
    process.output =
      processName === "setup" && combined.length > tail.length
        ? tail.replace(/^[^\n]*\n?/, "")
        : tail;
    this.processEvents.changed(attemptID);
  }

  #handleParentHello(
    socket: ServerWebSocket<RuntimeSocketData>,
    attemptID: string,
    message: ConnectorMessage,
  ) {
    const record = this.#attempt(attemptID);
    if (
      message.channels?.some((channel) => channel.name === "source" && channel.kind === "source")
    ) {
      record.sourceParent = true;
      const epoch = message["sourceEpoch"];
      if (typeof epoch === "number" && Number.isSafeInteger(epoch) && epoch > 0)
        record.sourceEpoch = epoch;
      else delete record.sourceEpoch;
    } else {
      record.sourceParent = false;
      delete record.sourceEpoch;
    }
    this.#clearDisconnectTimer(attemptID, "parent");
    if (this.ready(attemptID)) {
      this.#notifyWaiters(attemptID);
      this.observeStatus(socket, "ready");
      this.#emitConnectivity(attemptID, "ready");
    } else if (record.sourceParent) {
      this.observeStatus(socket, "source-ready");
      this.#emitConnectivity(attemptID, "source-ready");
    }
    this.#notifyWaiters(attemptID);
  }

  /**
   * Handles connector lifecycle, terminal, command, process, and hello/status
   * messages. Returns true if the message was fully consumed.
   */
  handleLifecycleMessage(
    socket: ServerWebSocket<RuntimeSocketData>,
    message: ConnectorMessage,
    checkBrowserApps: (attemptID: string) => void,
  ): boolean {
    if (socket.data.kind !== "connector") return false;
    const { attemptID, role } = socket.data;
    this.#recordTerminalStatus(socket, message, checkBrowserApps);
    if (role === "child" && this.#handleChildMessage(socket, attemptID, message, checkBrowserApps))
      return true;
    const processName = (
      role === "parent"
        ? message.process === "setup"
        : isAppProcessName(message.process)
    )
      ? message.process
      : undefined;
    if (processName && this.#handleProcessState(attemptID, role, processName, message)) return true;
    if (
      processName &&
      message.type === "process-output" &&
      message.data &&
      message.data.length <= 48 << 10
    ) {
      this.#handleProcessOutput(attemptID, processName, message.data);
      return true;
    }
    if (role === "parent" && message.type === "status" && message.phase) {
      this.#clearDisconnectTimer(attemptID, "parent");
      this.observeStatus(socket, message.phase, message.error);
      return true;
    }
    if (role === "parent" && message.type === "hello" && message.role === "parent") {
      this.#handleParentHello(socket, attemptID, message);
      return true;
    }
    return false;
  }

  closeConnector(
    socket: ServerWebSocket<RuntimeSocketData>,
    failAttemptStreams: (
      attemptID: string,
      message: string,
      connector?: ServerWebSocket<RuntimeSocketData>,
    ) => void,
  ) {
    if (socket.data.kind !== "connector") return;
    const { attemptID, role } = socket.data;
    const record = this.#attempts.get(attemptID);
    if (!record || record[role] !== socket) return;
    const wasConnected = this.connected(attemptID);
    delete record[role];
    if (role === "parent") {
      record.sourceParent = false;
      delete record.sourceEpoch;
      if (record.processes.delete("setup")) this.processEvents.changed(attemptID);
    } else {
      record.childReady = false;
    }
    failAttemptStreams(attemptID, "Runtime channel disconnected", socket);
    if (wasConnected && !this.connected(attemptID)) {
      this.#emitConnectivity(attemptID, "disconnected");
    }
    if (this.terminalSockets.has(socket)) {
      this.#pruneIfEmpty(attemptID);
      return;
    }
    this.observeStatus(socket, "reconnecting", `${role} connector reconnecting`);
    const previous = record.disconnectTimers[role];
    if (previous) clearTimeout(previous);
    const timer = setTimeout(() => {
      if (this.#attempts.get(attemptID) !== record) return;
      delete record.disconnectTimers[role];
      if (!record[role]) {
        this.observeStatus(socket, "disconnected", `${role} connector did not reconnect`);
      }
      this.#pruneIfEmpty(attemptID);
    }, 15_000);
    timer.unref?.();
    record.disconnectTimers[role] = timer;
  }

  stop(attemptID: string) {
    const record = this.#attempts.get(attemptID);
    if (!record) return false;
    delete record.authority;
    const parent = record.parent;
    if (!parent) {
      this.#pruneIfEmpty(attemptID);
      return false;
    }
    const sent = parent.send(JSON.stringify({ type: "stop" }));
    if (sent === 0) return false;
    return true;
  }

  disposeAttempt(attemptID: string) {
    const record = this.#attempts.get(attemptID);
    if (!record) return;
    this.#attempts.delete(attemptID);
    for (const role of ["parent", "child"] as const) {
      const observation = record.statusObservations[role];
      if (observation?.timer) clearTimeout(observation.timer);
      const disconnected = record.disconnectTimers[role];
      if (disconnected) clearTimeout(disconnected);
    }
    const wasConnected = Boolean(record.parent && record.child);
    const { parent, child, updateWaiters } = record;
    delete record.parent;
    delete record.child;
    record.childReady = false;
    record.sourceParent = false;
    delete record.sourceEpoch;
    delete record.authority;
    record.idleClaimed = false;
    for (const wake of [...updateWaiters]) wake();
    updateWaiters.clear();
    parent?.close(1000, "Runtime stopped");
    child?.close(1000, "Runtime stopped");
    if (wasConnected) this.#emitConnectivity(attemptID, "disconnected");
  }

  revoke(attemptID: string) {
    this.disposeAttempt(attemptID);
  }

  connected(attemptID: string) {
    const record = this.#attempts.get(attemptID);
    return Boolean(record?.parent && record.child);
  }

  ready(attemptID: string) {
    const record = this.#attempts.get(attemptID);
    // The child opens its transport before starting processes and checking
    // App health. Only its later hello confirms those checks have finished.
    return Boolean(
      record?.parent &&
        record.child &&
        record.childReady &&
        !this.terminalSockets.has(record.parent) &&
        !this.terminalSockets.has(record.child),
    );
  }

  parentConnected(attemptID: string) {
    return Boolean(this.#attempts.get(attemptID)?.parent);
  }

  sourceConnected(attemptID: string) {
    const record = this.#attempts.get(attemptID);
    return Boolean(
      record?.parent &&
        record.sourceParent &&
        (!this.terminalSockets.has(record.parent) || this.failedSourceParents.has(record.parent)),
    );
  }

  sourceEpoch(attemptID: string) {
    return this.sourceConnected(attemptID) ? this.#attempts.get(attemptID)?.sourceEpoch : undefined;
  }

  isParentOperationPermitted(parent: ServerWebSocket<RuntimeSocketData>) {
    return !this.terminalSockets.has(parent);
  }

  use(attemptID: string) {
    if (!this.connected(attemptID) || this.isIdleClaimed(attemptID)) return false;
    this.touch(attemptID);
    return true;
  }

  isIdleCandidate(
    attemptID: string,
    idleMS: number,
    quietMS: number,
    attended: boolean,
    hasActiveWork: boolean,
  ) {
    const record = this.#attempts.get(attemptID);
    const activity = record?.activity;
    const graceMS = attended ? idleMS : Math.min(quietMS, idleMS);
    return !(
      // Native PTY Resume currently fails to reopen /dev/tty. Do not admit
      // automatic Pause of an open terminal, including a detached idle shell.
      !record ||
      activity?.terminals !== 0 ||
      record.commandCount !== 0 ||
      activity?.busyTerminals !== 0 ||
      this.#now() - activity.terminalObservedAt > 15_000 ||
      this.#now() - activity.lastUse < graceMS ||
      !this.connected(attemptID) ||
      record.idleClaimed ||
      hasActiveWork
    );
  }

  claimIdle(
    attemptID: string,
    idleMS: number,
    quietMS: number,
    attended: boolean,
    hasActiveWork: boolean,
  ) {
    if (!this.isIdleCandidate(attemptID, idleMS, quietMS, attended, hasActiveWork)) return false;
    const record = this.#attempts.get(attemptID);
    if (!record) return false;
    record.idleClaimed = true;
    return true;
  }

  releaseIdle(attemptID: string) {
    const record = this.#attempts.get(attemptID);
    if (!record) return;
    record.idleClaimed = false;
    this.touch(attemptID);
    this.#pruneIfEmpty(attemptID);
  }

  touch(attemptID: string) {
    const record = this.#attempts.get(attemptID);
    if (!record) return;
    if (record.activity) record.activity.lastUse = this.#now();
    else
      record.activity = {
        lastUse: this.#now(),
        terminals: null,
        busyTerminals: null,
        terminalObservedAt: this.#now(),
        revision: -1,
      };
  }

  observeTerminals(attemptID: string, message: ConnectorMessage) {
    const { terminalCount, terminalBusy, terminalRevision } = message;
    const activity = this.#attempts.get(attemptID)?.activity;
    if (!activity) return;
    if (
      terminalCount === undefined ||
      terminalRevision === undefined ||
      !Number.isSafeInteger(terminalCount) ||
      terminalCount < 0 ||
      terminalCount > 8 ||
      terminalBusy === undefined ||
      !Number.isSafeInteger(terminalBusy) ||
      terminalBusy < 0 ||
      terminalBusy > terminalCount ||
      !Number.isSafeInteger(terminalRevision) ||
      terminalRevision < 0
    ) {
      activity.terminals = null;
      activity.busyTerminals = null;
      return;
    }
    if (terminalRevision < activity.revision) return;
    if (terminalRevision === activity.revision) {
      if (activity.terminals !== terminalCount || activity.busyTerminals !== terminalBusy) {
        activity.busyTerminals = null;
        return;
      }
      activity.terminalObservedAt = this.#now();
      return;
    }
    activity.terminals = terminalCount;
    activity.busyTerminals = terminalBusy;
    activity.terminalObservedAt = this.#now();
    activity.revision = terminalRevision;
    activity.lastUse = this.#now();
  }

  processes(attemptID: string): RuntimeProcessSnapshot[] {
    return [...(this.#attempts.get(attemptID)?.processes.values() ?? [])].map((process) => ({
      ...process,
    }));
  }

  hasAppChannel(attemptID: string, channel: string) {
    return this.#attempts.get(attemptID)?.appChannels.has(channel) === true;
  }

  appChannels(attemptID: string) {
    return [...(this.#attempts.get(attemptID)?.appChannels ?? [])];
  }

  requireBrowserAppChannel(attemptID: string, channel: string) {
    const record = this.#attempts.get(attemptID);
    const child = record?.child;
    if (
      !child ||
      !record.childReady ||
      this.terminalSockets.has(child) ||
      !record.appChannels.has(channel)
    )
      throw new Error("Browser request requires a current declared App channel");
  }

  #process(attemptID: string, name: string) {
    const processes = this.#attempt(attemptID).processes;
    let process = processes.get(name);
    if (!process) {
      // SSE snapshots hold at most 16 entries. Reserve one for Parent setup;
      // Child process names must not grow the in-memory map without a bound.
      if (name !== "setup" && processes.size - Number(processes.has("setup")) >= 15) return;
      process = { name, state: "starting", output: "" };
      processes.set(name, process);
    }
    return process;
  }
}
