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
const canonicalFingerprint = (payload: Record<string, string | number>) =>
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
    msg: ConnectorMessage,
  ): boolean {
    if (socket.data.kind !== "connector" || msg.type !== "operation-response" || !msg.operationId)
      return false;
    const { attemptID, role } = socket.data;
    if (role === "child") {
      const pending = this.#pendingChild.take(
        msg.operationId,
        (e) => e.meta.attemptID === attemptID && e.meta.connector === socket,
      );
      if (!pending) return true;
      if (msg.error) pending.reject(new Error(msg.error));
      else pending.resolve(msg.data);
      return true;
    }
    const pending = this.#pendingParent.take(
      msg.operationId,
      (e) =>
        e.meta.attemptID === attemptID &&
        e.meta.connector === socket &&
        this.#channels.connector(attemptID, "parent") === socket &&
        e.meta.action === msg.action,
    );
    if (!pending) return true;
    if (msg.error) pending.reject(new RuntimeParentOperationError(pending.meta.action, msg.error));
    else
      pending.resolve({
        ...(msg.commitSha ? { commitSHA: msg.commitSha } : {}),
        ...(msg.remoteSha ? { remoteSHA: msg.remoteSha } : {}),
        ...(msg.data !== undefined ? { data: msg.data } : {}),
      });
    return true;
  }

  #dispatch<T>(opts: {
    role: "parent" | "child";
    attemptID: string;
    payload: Record<string, string | number>;
    pendingMap: ReturnType<typeof createPendingRpcMap<T, OperationMeta>>;
    timeoutMS: number;
    beforeSend?: ((send: () => void) => Promise<void>) | undefined;
    conflictError: string;
    connectionChangedError: string;
  }): Promise<T> {
    const { role, attemptID, payload, pendingMap, timeoutMS, beforeSend } = opts;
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
    const fingerprint = canonicalFingerprint(payload);
    const existing = pendingMap.get(operationID);
    if (existing) {
      if (existing.meta.attemptID !== attemptID || existing.meta.fingerprint !== fingerprint)
        return Promise.reject(new Error(opts.conflictError));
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
        throw new Error(isParent ? "Runtime is stopping" : opts.connectionChangedError);
      if (this.#channels.connector(attemptID, role) !== connector)
        throw new Error(opts.connectionChangedError);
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
    op: Record<string, string | number> & { operationId: string; action: string },
    beforeSend?: (send: () => void) => Promise<void>,
  ) {
    return this.#dispatch({
      role: "parent",
      attemptID,
      payload: { ...op },
      pendingMap: this.#pendingParent,
      timeoutMS: op.action === "browser-renew" ? 5_000 : 60_000,
      beforeSend,
      conflictError: "Runtime parent operation identity has conflicting input",
      connectionChangedError: "Runtime parent connection changed before dispatch",
    });
  }

  async childOperation(
    attemptID: string,
    op: Record<string, string>,
    timeoutMS = 20_000,
  ): Promise<void> {
    if (op["operationId"] && this.#pendingChild.has(op["operationId"]))
      throw new Error("Runtime child operation is already pending");
    await this.childRequest(attemptID, op, undefined, timeoutMS);
  }

  childRequest(
    attemptID: string,
    op: Record<string, string>,
    beforeSend?: (send: () => void) => Promise<void>,
    timeoutMS = 20_000,
  ) {
    return this.#dispatch({
      role: "child",
      attemptID,
      payload: { ...op },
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

  onAppRunning = (l: (attemptID: string, app: string) => void) => this.#channels.onAppRunning(l);
  onConnectivityChange = (l: (attemptID: string, event: RuntimeConnectivityEvent) => void) =>
    this.#channels.onConnectivityChange(l);
  waitForUpdate = (attemptID: string, timeoutMS: number, signal?: AbortSignal) =>
    this.#channels.waitForUpdate(attemptID, timeoutMS, signal);
  authorize = (request: Request, hashToken: (token: string) => string) =>
    this.#channels.authorize(request, hashToken);
  onCommandState = (l: (attemptID: string, data: string) => void) =>
    this.#channels.onCommandState(l);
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
    op: Record<string, string | number> & { operationId: string; action: string },
    beforeSend?: (send: () => void) => Promise<void>,
  ) => this.#operations.parentOperation(attemptID, op, beforeSend);
  childOperation = (attemptID: string, op: Record<string, string>, timeoutMS?: number) =>
    this.#operations.childOperation(attemptID, op, timeoutMS);
  childRequest = (
    attemptID: string,
    op: Record<string, string>,
    beforeSend?: (send: () => void) => Promise<void>,
    timeoutMS?: number,
  ) => this.#operations.childRequest(attemptID, op, beforeSend, timeoutMS);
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
    this.#channels.openConnector(socket, (id, msg, conn) =>
      this.#failAttemptStreams(id, msg, conn),
    );
  }

  message(socket: ServerWebSocket<RuntimeSocketData>, raw: string | Buffer) {
    if (socket.data.kind === "browser") return this.#streams.messageBrowser(socket, raw);
    if (!this.#channels.isCurrentConnector(socket)) return;
    let msg: ConnectorMessage;
    try {
      const parsed: unknown = JSON.parse(String(raw));
      if (!parsed || typeof parsed !== "object") return;
      msg = parsed as ConnectorMessage;
    } catch {
      return;
    }
    if (
      this.#channels.handleLifecycleMessage(socket, msg, (id) =>
        this.#streams.checkBrowserApps(id),
      ) ||
      this.#operations.handleOperationResponse(socket, msg)
    )
      return;
    this.#streams.handleStreamMessage(socket, msg);
  }

  close(socket: ServerWebSocket<RuntimeSocketData>) {
    if (socket.data.kind === "browser") return this.#streams.closeBrowser(socket);
    this.#channels.closeConnector(socket, (id, msg, conn) =>
      this.#failAttemptStreams(id, msg, conn),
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

  suspend = (attemptID: string) => this.#failAttemptStreams(attemptID, "Runtime is stopping");
  revokeAccess(accessToken: string) {
    this.processEvents.revokeAccess(accessToken);
    this.#streams.revokeAccess(accessToken);
  }
  revoke(attemptID: string) {
    this.#channels.revoke(attemptID);
    this.#failAttemptStreams(attemptID, "Runtime stopped");
  }
  #hasActiveWork = (attemptID: string) =>
    this.#streams.hasAwakeHTTP(attemptID) || this.#operations.hasPendingForAttempt(attemptID);
  isIdleCandidate = (attemptID: string, idleMS: number, quietMS = idleMS) =>
    this.#channels.isIdleCandidate(
      attemptID,
      idleMS,
      quietMS,
      this.attended(attemptID),
      this.#hasActiveWork(attemptID),
    );
  claimIdle = (attemptID: string, idleMS: number, quietMS = idleMS) =>
    this.#channels.claimIdle(
      attemptID,
      idleMS,
      quietMS,
      this.attended(attemptID),
      this.#hasActiveWork(attemptID),
    );
  static protocol = () => HUB_PROTOCOL;

  #failAttemptStreams(
    attemptID: string,
    message: string,
    connector?: ServerWebSocket<RuntimeSocketData>,
  ) {
    this.#streams.failAttemptStreams(attemptID, message, connector);
    this.#operations.failAttemptOperations(attemptID, message, connector);
  }
}
