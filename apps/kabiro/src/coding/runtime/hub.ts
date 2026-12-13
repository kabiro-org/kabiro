import { createHash } from "node:crypto";
import type { ServerWebSocket } from "bun";
import { RuntimeChannelState, type RuntimeConnectivityEvent } from "./hub-channels";
import {
  appRuntimeHeaders,
  type BrowserAppIdentity,
  browserAppRequestHeaders,
  type ConnectorMessage,
  HUB_PROTOCOL,
  type ParentOperationResult,
  RuntimeParentOperationError,
  type RuntimeProcessEvents,
  type RuntimeProcessSnapshot,
  type RuntimeSocketData,
  safeRuntimeHeaders,
} from "./hub-frames";
import { RuntimeStreamManager } from "./hub-streams";

export type { RuntimeConnectivityEvent } from "./hub-channels";
export {
  appRuntimeHeaders,
  appRuntimeSocketContext,
  RuntimeParentOperationError,
  type RuntimeSocketData,
  safeRuntimeHeaders,
  scopeAppCookies,
  scopeTheiaConnectionCookie,
  theiaConnectionToken,
} from "./hub-frames";

type PendingOperation<T> = {
  attemptID: string;
  connector: ServerWebSocket<RuntimeSocketData>;
  action: string;
  fingerprint: string;
  promise: Promise<T>;
  resolve(value: T): void;
  reject(error: Error): void;
  timer: Timer;
};

class RuntimeOperationManager {
  readonly #channels: RuntimeChannelState;
  readonly #pendingParent = new Map<string, PendingOperation<ParentOperationResult>>();
  readonly #pendingChild = new Map<string, PendingOperation<string | undefined>>();

  constructor(channels: RuntimeChannelState) {
    this.#channels = channels;
  }

  handleOperationResponse(
    socket: ServerWebSocket<RuntimeSocketData>,
    message: ConnectorMessage,
  ): boolean {
    if (
      socket.data.kind !== "connector" ||
      message.type !== "operation-response" ||
      !message.operationId
    )
      return false;
    const { attemptID, role } = socket.data;
    if (role === "child") {
      const pending = this.#pendingChild.get(message.operationId);
      if (!pending || pending.attemptID !== attemptID || pending.connector !== socket) return true;
      clearTimeout(pending.timer);
      this.#pendingChild.delete(message.operationId);
      if (message.error) pending.reject(new Error(message.error));
      else pending.resolve(message.data);
      return true;
    }
    const pending = this.#pendingParent.get(message.operationId);
    if (
      !pending ||
      pending.attemptID !== attemptID ||
      pending.connector !== socket ||
      this.#channels.connector(pending.attemptID, "parent") !== socket ||
      pending.action !== message.action
    )
      return true;
    clearTimeout(pending.timer);
    this.#pendingParent.delete(message.operationId);
    if (message.error)
      pending.reject(new RuntimeParentOperationError(pending.action, message.error));
    else
      pending.resolve({
        ...(message.commitSha ? { commitSHA: message.commitSha } : {}),
        ...(message.remoteSha ? { remoteSHA: message.remoteSha } : {}),
        ...(message.data !== undefined ? { data: message.data } : {}),
      });
    return true;
  }

  #dispatchOperation<T>(options: {
    role: "parent" | "child";
    attemptID: string;
    payload: Record<string, string | number>;
    pendingMap: Map<string, PendingOperation<T>>;
    fingerprint: string;
    timeoutMS: number;
    beforeSend?: ((send: () => void) => Promise<void>) | undefined;
    conflictError: string;
    connectionChangedError: string;
  }): Promise<T> {
    const { role, attemptID, payload, pendingMap, fingerprint, timeoutMS, beforeSend } = options;
    const isParent = role === "parent";
    const action = String(payload["action"] ?? "");
    if (this.#channels.isIdleClaimed(attemptID))
      return Promise.reject(new Error("Runtime is stopping"));
    const connector = this.#channels.connector(attemptID, role);
    if (!connector) return Promise.reject(new Error(`Runtime ${role} is not ready`));
    if (isParent && !this.#channels.isParentOperationPermitted(connector))
      return Promise.reject(new Error("Runtime parent is in a terminal state"));
    const operationID = payload["operationId"];
    if (typeof operationID !== "string" || !operationID)
      return Promise.reject(new Error("Operation identity is required"));
    const existing = pendingMap.get(operationID);
    if (existing) {
      if (existing.attemptID !== attemptID || existing.fingerprint !== fingerprint)
        return Promise.reject(new Error(options.conflictError));
      return existing.promise;
    }
    const { promise, resolve, reject } = Promise.withResolvers<T>();
    const timer = setTimeout(() => {
      if (pendingMap.get(operationID) !== target) return;
      pendingMap.delete(operationID);
      reject(new Error(`Runtime ${role} operation timed out`));
    }, timeoutMS);
    const target: PendingOperation<T> = {
      attemptID,
      connector,
      action,
      fingerprint,
      promise,
      resolve,
      reject,
      timer,
    };
    pendingMap.set(operationID, target);
    const send = () => {
      if (pendingMap.get(operationID) !== target)
        throw new Error(`Runtime ${role} operation is no longer pending`);
      if (this.#channels.isIdleClaimed(attemptID))
        throw new Error(isParent ? "Runtime is stopping" : options.connectionChangedError);
      if (this.#channels.connector(attemptID, role) !== connector)
        throw new Error(options.connectionChangedError);
      if (isParent && !this.#channels.isParentOperationPermitted(connector))
        throw new Error("Runtime parent is in a terminal state");
      if (connector.send(JSON.stringify({ ...payload, type: "operation-request" })) === 0)
        throw new Error(`Runtime ${role} operation could not be sent`);
      this.#channels.touch(attemptID);
    };
    const forward = async () => {
      if (beforeSend) await beforeSend(send);
      else send();
    };
    void forward().catch((cause: unknown) => {
      if (pendingMap.get(operationID) !== target) return;
      clearTimeout(target.timer);
      pendingMap.delete(operationID);
      target.reject(cause instanceof Error ? cause : new Error(`Runtime ${role} send failed`));
    });
    return promise;
  }

  parentOperation(
    attemptID: string,
    operation: Record<string, string | number> & { operationId: string; action: string },
    beforeSend?: (send: () => void) => Promise<void>,
  ): Promise<ParentOperationResult> {
    const payload = { ...operation };
    const fingerprint = createHash("sha256")
      .update(JSON.stringify(Object.entries(payload).sort(([a], [b]) => a.localeCompare(b))))
      .digest("hex");
    return this.#dispatchOperation({
      role: "parent",
      attemptID,
      payload,
      pendingMap: this.#pendingParent,
      fingerprint,
      timeoutMS: operation.action === "browser-renew" ? 5_000 : 60_000,
      beforeSend,
      conflictError: "Runtime parent operation identity has conflicting input",
      connectionChangedError: "Runtime parent connection changed before dispatch",
    });
  }

  async childOperation(
    attemptID: string,
    operation: Record<string, string>,
    timeoutMS = 20_000,
  ): Promise<void> {
    const operationID = operation["operationId"];
    if (operationID && this.#pendingChild.has(operationID))
      throw new Error("Runtime child operation is already pending");
    await this.childRequest(attemptID, operation, undefined, timeoutMS);
  }

  childRequest(
    attemptID: string,
    operation: Record<string, string>,
    beforeSend?: (send: () => void) => Promise<void>,
    timeoutMS = 20_000,
  ): Promise<string | undefined> {
    const payload = { ...operation };
    const fingerprint = JSON.stringify(
      Object.entries(payload).sort(([a], [b]) => a.localeCompare(b)),
    );
    return this.#dispatchOperation({
      role: "child",
      attemptID,
      payload,
      pendingMap: this.#pendingChild,
      fingerprint,
      timeoutMS,
      beforeSend,
      conflictError: "Runtime child operation identity already has different input",
      connectionChangedError: "Runtime child changed before dispatch",
    });
  }

  hasPendingForAttempt(attemptID: string) {
    for (const map of [this.#pendingParent, this.#pendingChild] as const)
      for (const operation of map.values()) if (operation.attemptID === attemptID) return true;
    return false;
  }

  failAttemptOperations(
    attemptID: string,
    message: string,
    connector?: ServerWebSocket<RuntimeSocketData>,
  ) {
    for (const map of [this.#pendingParent, this.#pendingChild] as const) {
      for (const [operationID, pending] of map) {
        if (pending.attemptID !== attemptID || (connector && pending.connector !== connector))
          continue;
        clearTimeout(pending.timer);
        map.delete(operationID);
        pending.reject(new Error(message));
      }
    }
  }
}

export class RuntimeHub {
  readonly #channels: RuntimeChannelState;
  readonly #streams: RuntimeStreamManager;
  readonly #operations: RuntimeOperationManager;
  readonly processEvents: RuntimeProcessEvents;

  constructor(
    onStatus: (attemptID: string, phase: string, error?: string) => Promise<void>,
    now = Date.now,
  ) {
    this.#channels = new RuntimeChannelState(onStatus, now);
    this.#streams = new RuntimeStreamManager(this.#channels);
    this.#operations = new RuntimeOperationManager(this.#channels);
    this.processEvents = this.#channels.processEvents;
  }

  onAppRunning(listener: (attemptID: string, app: string) => void) {
    return this.#channels.onAppRunning(listener);
  }
  onConnectivityChange(listener: (attemptID: string, event: RuntimeConnectivityEvent) => void) {
    return this.#channels.onConnectivityChange(listener);
  }
  waitForUpdate(attemptID: string, timeoutMS: number, signal?: AbortSignal) {
    return this.#channels.waitForUpdate(attemptID, timeoutMS, signal);
  }
  authorize(request: Request, hashToken: (token: string) => string): RuntimeSocketData | null {
    return this.#channels.authorize(request, hashToken);
  }
  onCommandState(listener: (attemptID: string, data: string) => void) {
    return this.#channels.onCommandState(listener);
  }
  connected(attemptID: string) {
    return this.#channels.connected(attemptID);
  }
  ready(attemptID: string) {
    return this.#channels.ready(attemptID);
  }
  parentConnected(attemptID: string) {
    return this.#channels.parentConnected(attemptID);
  }
  sourceConnected(attemptID: string) {
    return this.#channels.sourceConnected(attemptID);
  }
  sourceEpoch(attemptID: string) {
    return this.#channels.sourceEpoch(attemptID);
  }
  use(attemptID: string) {
    return this.#channels.use(attemptID);
  }
  attended(attemptID: string) {
    return this.#streams.attended(attemptID);
  }
  releaseIdle(attemptID: string) {
    return this.#channels.releaseIdle(attemptID);
  }
  processes(attemptID: string): RuntimeProcessSnapshot[] {
    return this.#channels.processes(attemptID);
  }
  hasAppChannel(attemptID: string, channel: string) {
    return this.#channels.hasAppChannel(attemptID, channel);
  }
  appChannels(attemptID: string) {
    return this.#channels.appChannels(attemptID);
  }
  parentOperation(
    attemptID: string,
    operation: Record<string, string | number> & { operationId: string; action: string },
    beforeSend?: (send: () => void) => Promise<void>,
  ): Promise<ParentOperationResult> {
    return this.#operations.parentOperation(attemptID, operation, beforeSend);
  }
  childOperation(
    attemptID: string,
    operation: Record<string, string>,
    timeoutMS?: number,
  ): Promise<void> {
    return this.#operations.childOperation(attemptID, operation, timeoutMS);
  }
  childRequest(
    attemptID: string,
    operation: Record<string, string>,
    beforeSend?: (send: () => void) => Promise<void>,
    timeoutMS?: number,
  ): Promise<string | undefined> {
    return this.#operations.childRequest(attemptID, operation, beforeSend, timeoutMS);
  }
  openBrowserAppSocket(
    attemptID: string,
    channel: string,
    request: Request,
    path: string,
    identity: BrowserAppIdentity,
    beforeSend: (send: () => void) => Promise<void>,
  ) {
    return this.#streams.browserApps.open(attemptID, channel, request, path, identity, beforeSend);
  }

  allow(
    attemptID: string,
    generation: number,
    parentHash: string,
    childHash: string,
    actorUID?: string,
  ) {
    this.#channels.allow(attemptID, generation, parentHash, childHash, actorUID);
    this.#streams.browserApps.checkAttempt(attemptID);
  }

  open(socket: ServerWebSocket<RuntimeSocketData>) {
    if (socket.data.kind === "browser") return this.#streams.openBrowser(socket);
    this.#channels.openConnector(socket, (attemptID, message, connector) =>
      this.#failAttemptStreams(attemptID, message, connector),
    );
  }

  message(socket: ServerWebSocket<RuntimeSocketData>, raw: string | Buffer) {
    if (socket.data.kind === "browser") return this.#streams.messageBrowser(socket, raw);
    if (!this.#channels.isCurrentConnector(socket)) return;
    let message: ConnectorMessage;
    try {
      const parsed: unknown = JSON.parse(String(raw));
      if (!parsed || typeof parsed !== "object") return;
      message = parsed as ConnectorMessage;
    } catch {
      return;
    }
    if (
      this.#channels.handleLifecycleMessage(socket, message, (attemptID) =>
        this.#streams.browserApps.checkAttempt(attemptID),
      ) ||
      this.#operations.handleOperationResponse(socket, message)
    )
      return;
    this.#streams.handleStreamMessage(socket, message);
  }

  close(socket: ServerWebSocket<RuntimeSocketData>) {
    if (socket.data.kind === "browser") return this.#streams.closeBrowser(socket);
    this.#channels.closeConnector(socket, (attemptID, message, connector) =>
      this.#failAttemptStreams(attemptID, message, connector),
    );
  }

  async request(
    attemptID: string,
    channel: string,
    request: Request,
    path: string,
    beforeSend?: (send: () => void) => Promise<void>,
    accessToken?: string,
    originScoped = false,
  ) {
    return this.#streams.requestHTTP(
      attemptID,
      channel,
      request,
      path,
      () => ({
        headers:
          channel === "source"
            ? {}
            : this.hasAppChannel(attemptID, channel)
              ? appRuntimeHeaders(request, path, originScoped)
              : safeRuntimeHeaders(request.headers),
      }),
      beforeSend,
      accessToken,
      () =>
        this.hasAppChannel(attemptID, channel) &&
        new URL(request.url).pathname.startsWith("/runtime/")
          ? {
              appPath: new URL(request.url).pathname.slice(
                0,
                new URL(request.url).pathname.length - new URL(path, request.url).pathname.length,
              ),
              originScopedCookies: originScoped,
            }
          : {},
    );
  }

  async requestBrowserApp(
    attemptID: string,
    channel: string,
    request: Request,
    path: string,
    beforeSend: (send: () => void) => Promise<void>,
  ) {
    this.#channels.requireBrowserAppChannel(attemptID, channel);
    return this.#streams.requestHTTP(
      attemptID,
      channel,
      request,
      path,
      () => {
        this.#channels.requireBrowserAppChannel(attemptID, channel);
        return browserAppRequestHeaders(request.headers);
      },
      async (send) => beforeSend(send),
    );
  }

  stop(attemptID: string) {
    this.#channels.revokeAuthority(attemptID);
    this.#streams.browserApps.closeAttempt(attemptID, "Browser App WebSocket authority ended");
    return this.#channels.stop(attemptID);
  }

  suspend(attemptID: string) {
    this.#failAttemptStreams(attemptID, "Runtime is stopping");
  }

  revokeAccess(accessToken: string) {
    this.processEvents.revokeAccess(accessToken);
    this.#streams.revokeAccess(accessToken);
  }

  revoke(attemptID: string) {
    this.#channels.revoke(attemptID);
    this.#failAttemptStreams(attemptID, "Runtime stopped");
  }

  isIdleCandidate(attemptID: string, idleMS: number, quietMS = idleMS): boolean {
    return this.#channels.isIdleCandidate(
      attemptID,
      idleMS,
      quietMS,
      this.attended(attemptID),
      this.#streams.hasAwakeHTTP(attemptID) || this.#operations.hasPendingForAttempt(attemptID),
    );
  }

  claimIdle(attemptID: string, idleMS: number, quietMS = idleMS) {
    return this.#channels.claimIdle(
      attemptID,
      idleMS,
      quietMS,
      this.attended(attemptID),
      this.#streams.hasAwakeHTTP(attemptID) || this.#operations.hasPendingForAttempt(attemptID),
    );
  }

  static protocol() {
    return HUB_PROTOCOL;
  }

  #failAttemptStreams(
    attemptID: string,
    message: string,
    connector?: ServerWebSocket<RuntimeSocketData>,
  ) {
    this.#streams.failAttemptStreams(attemptID, message, connector);
    this.#operations.failAttemptOperations(attemptID, message, connector);
  }
}
