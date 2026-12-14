import type { ServerWebSocket } from "bun";
import { createPendingRpcMap } from "#runtime-kubernetes/frame-transport";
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
  scopeAppCookies,
  scopeTheiaConnectionCookie,
  theiaConnectionToken,
} from "./hub-frames";

type OperationMeta = {
  attemptID: string;
  connector: ServerWebSocket<RuntimeSocketData>;
  action: string;
  fingerprint: string;
};

const canonicalPayloadFingerprint = (payload: Record<string, string | number>) =>
  JSON.stringify(Object.entries(payload).sort(([a], [b]) => a.localeCompare(b)));

class RuntimeOperationManager {
  readonly #channels: RuntimeChannelState;
  readonly #pendingParent = createPendingRpcMap<ParentOperationResult, OperationMeta>();
  readonly #pendingChild = createPendingRpcMap<string | undefined, OperationMeta>();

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
      const pending = this.#pendingChild.take(
        message.operationId,
        (e) => e.meta.attemptID === attemptID && e.meta.connector === socket,
      );
      if (!pending) return true;
      if (message.error) pending.reject(new Error(message.error));
      else pending.resolve(message.data);
      return true;
    }
    const pending = this.#pendingParent.take(
      message.operationId,
      (e) =>
        e.meta.attemptID === attemptID &&
        e.meta.connector === socket &&
        this.#channels.connector(attemptID, "parent") === socket &&
        e.meta.action === message.action,
    );
    if (!pending) return true;
    if (message.error)
      pending.reject(new RuntimeParentOperationError(pending.meta.action, message.error));
    else
      pending.resolve({
        ...(message.commitSha ? { commitSHA: message.commitSha } : {}),
        ...(message.remoteSha ? { remoteSHA: message.remoteSha } : {}),
        ...(message.data !== undefined ? { data: message.data } : {}),
      });
    return true;
  }

  #dispatch<T>(options: {
    role: "parent" | "child";
    attemptID: string;
    payload: Record<string, string | number>;
    pendingMap: ReturnType<typeof createPendingRpcMap<T, OperationMeta>>;
    timeoutMS: number;
    beforeSend?: ((send: () => void) => Promise<void>) | undefined;
    conflictError: string;
    connectionChangedError: string;
  }): Promise<T> {
    const { role, attemptID, payload, pendingMap, timeoutMS, beforeSend } = options;
    const isParent = role === "parent";
    if (this.#channels.isIdleClaimed(attemptID))
      return Promise.reject(new Error("Runtime is stopping"));
    const connector = this.#channels.connector(attemptID, role);
    if (!connector) return Promise.reject(new Error(`Runtime ${role} is not ready`));
    if (isParent && !this.#channels.isParentOperationPermitted(connector))
      return Promise.reject(new Error("Runtime parent is in a terminal state"));
    const operationID = payload["operationId"];
    if (typeof operationID !== "string" || !operationID)
      return Promise.reject(new Error("Operation identity is required"));
    const fingerprint = canonicalPayloadFingerprint(payload);
    const existing = pendingMap.get(operationID);
    if (existing) {
      if (existing.meta.attemptID !== attemptID || existing.meta.fingerprint !== fingerprint)
        return Promise.reject(new Error(options.conflictError));
      return existing.promise;
    }
    const target = pendingMap.add(
      operationID,
      { attemptID, connector, action: String(payload["action"] ?? ""), fingerprint },
      timeoutMS,
      `Runtime ${role} operation timed out`,
    );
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
    void (async () => {
      if (beforeSend) await beforeSend(send);
      else send();
    })().catch((cause: unknown) => {
      pendingMap.cancel(
        operationID,
        cause instanceof Error ? cause : new Error(`Runtime ${role} send failed`),
        target,
      );
    });
    return target.promise;
  }

  parentOperation(
    attemptID: string,
    operation: Record<string, string | number> & { operationId: string; action: string },
    beforeSend?: (send: () => void) => Promise<void>,
  ): Promise<ParentOperationResult> {
    return this.#dispatch({
      role: "parent",
      attemptID,
      payload: { ...operation },
      pendingMap: this.#pendingParent,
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
    return this.#dispatch({
      role: "child",
      attemptID,
      payload: { ...operation },
      pendingMap: this.#pendingChild,
      timeoutMS,
      beforeSend,
      conflictError: "Runtime child operation identity already has different input",
      connectionChangedError: "Runtime child changed before dispatch",
    });
  }

  hasPendingForAttempt(attemptID: string) {
    for (const map of [this.#pendingParent, this.#pendingChild] as const)
      for (const op of map.values()) if (op.meta.attemptID === attemptID) return true;
    return false;
  }

  failAttemptOperations(
    attemptID: string,
    message: string,
    connector?: ServerWebSocket<RuntimeSocketData>,
  ) {
    const error = new Error(message);
    const match = (e: { meta: OperationMeta }) =>
      e.meta.attemptID === attemptID && (!connector || e.meta.connector === connector);
    this.#pendingParent.failAll(error, match);
    this.#pendingChild.failAll(error, match);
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

  onAppRunning = (listener: (attemptID: string, app: string) => void) =>
    this.#channels.onAppRunning(listener);
  onConnectivityChange = (listener: (attemptID: string, event: RuntimeConnectivityEvent) => void) =>
    this.#channels.onConnectivityChange(listener);
  waitForUpdate = (attemptID: string, timeoutMS: number, signal?: AbortSignal) =>
    this.#channels.waitForUpdate(attemptID, timeoutMS, signal);
  authorize = (request: Request, hashToken: (token: string) => string): RuntimeSocketData | null =>
    this.#channels.authorize(request, hashToken);
  onCommandState = (listener: (attemptID: string, data: string) => void) =>
    this.#channels.onCommandState(listener);
  connected = (attemptID: string) => this.#channels.connected(attemptID);
  ready = (attemptID: string) => this.#channels.ready(attemptID);
  parentConnected = (attemptID: string) => this.#channels.parentConnected(attemptID);
  sourceConnected = (attemptID: string) => this.#channels.sourceConnected(attemptID);
  sourceEpoch = (attemptID: string) => this.#channels.sourceEpoch(attemptID);
  use = (attemptID: string) => this.#channels.use(attemptID);
  attended = (attemptID: string) => this.#streams.attended(attemptID);
  releaseIdle = (attemptID: string) => this.#channels.releaseIdle(attemptID);
  processes = (attemptID: string): RuntimeProcessSnapshot[] => this.#channels.processes(attemptID);
  hasAppChannel = (attemptID: string, channel: string) =>
    this.#channels.hasAppChannel(attemptID, channel);
  appChannels = (attemptID: string) => this.#channels.appChannels(attemptID);
  parentOperation = (
    attemptID: string,
    operation: Record<string, string | number> & { operationId: string; action: string },
    beforeSend?: (send: () => void) => Promise<void>,
  ): Promise<ParentOperationResult> =>
    this.#operations.parentOperation(attemptID, operation, beforeSend);
  childOperation = (
    attemptID: string,
    operation: Record<string, string>,
    timeoutMS?: number,
  ): Promise<void> => this.#operations.childOperation(attemptID, operation, timeoutMS);
  childRequest = (
    attemptID: string,
    operation: Record<string, string>,
    beforeSend?: (send: () => void) => Promise<void>,
    timeoutMS?: number,
  ): Promise<string | undefined> =>
    this.#operations.childRequest(attemptID, operation, beforeSend, timeoutMS);
  openBrowserAppSocket = (
    attemptID: string,
    channel: string,
    request: Request,
    path: string,
    identity: BrowserAppIdentity,
    beforeSend?: (send: () => void) => Promise<void>,
  ) => this.#streams.openBrowserApp(attemptID, channel, request, path, identity, beforeSend);

  allow(
    attemptID: string,
    generation: number,
    parentHash: string,
    childHash: string,
    actorUID?: string,
  ) {
    this.#channels.allow(attemptID, generation, parentHash, childHash, actorUID);
    this.#streams.checkBrowserApps(attemptID);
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
        this.#streams.checkBrowserApps(attemptID),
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
      () => {
        const pathname = new URL(request.url).pathname;
        return this.hasAppChannel(attemptID, channel) && pathname.startsWith("/runtime/")
          ? {
              appPath: pathname.slice(
                0,
                pathname.length - new URL(path, request.url).pathname.length,
              ),
              originScopedCookies: originScoped,
            }
          : {};
      },
    );
  }

  async requestBrowserApp(
    attemptID: string,
    channel: string,
    request: Request,
    path: string,
    beforeSend?: (send: () => void) => Promise<void>,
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
      beforeSend,
    );
  }

  stop(attemptID: string) {
    this.#channels.revokeAuthority(attemptID);
    this.#streams.closeBrowserApps(attemptID, "Browser App WebSocket authority ended");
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

  #hasActiveWork(attemptID: string) {
    return (
      this.#streams.hasAwakeHTTP(attemptID) || this.#operations.hasPendingForAttempt(attemptID)
    );
  }

  isIdleCandidate(attemptID: string, idleMS: number, quietMS = idleMS): boolean {
    return this.#channels.isIdleCandidate(
      attemptID,
      idleMS,
      quietMS,
      this.attended(attemptID),
      this.#hasActiveWork(attemptID),
    );
  }

  claimIdle(attemptID: string, idleMS: number, quietMS = idleMS) {
    return this.#channels.claimIdle(
      attemptID,
      idleMS,
      quietMS,
      this.attended(attemptID),
      this.#hasActiveWork(attemptID),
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
