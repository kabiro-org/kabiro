import { createHash } from "node:crypto";
import type { ServerWebSocket } from "bun";
import type { RuntimeChannelState } from "./hub-channels";
import {
  type ConnectorMessage,
  type ParentOperationResult,
  RuntimeParentOperationError,
  type RuntimeSocketData,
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

export class RuntimeOperationManager {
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
      this.#channels.parents.get(pending.attemptID) !== socket ||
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
    const connections = isParent ? this.#channels.parents : this.#channels.children;
    const action = String(payload["action"] ?? "");
    const checkpointDrain = () =>
      action === "source-drain" && this.#channels.sourceConnected(attemptID);
    if (this.#channels.idleClaims.has(attemptID) && !checkpointDrain())
      return Promise.reject(new Error("Runtime is stopping"));
    const connector = connections.get(attemptID);
    if (!connector) return Promise.reject(new Error(`Runtime ${role} is not ready`));
    if (isParent && !this.#channels.isParentOperationPermitted(connector, action))
      return Promise.reject(
        new Error("Failed Parent permits only retained Source checkpoint operations"),
      );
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
      if (this.#channels.idleClaims.has(attemptID) && !checkpointDrain())
        throw new Error(isParent ? "Runtime is stopping" : options.connectionChangedError);
      if (connections.get(attemptID) !== connector) throw new Error(options.connectionChangedError);
      if (isParent && !this.#channels.isParentOperationPermitted(connector, action))
        throw new Error("Failed Parent permits only retained Source checkpoint operations");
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

  async childOperation(attemptID: string, operation: Record<string, string>): Promise<void> {
    const operationID = operation["operationId"];
    if (operationID && this.#pendingChild.has(operationID))
      throw new Error("Runtime child operation is already pending");
    await this.childRequest(attemptID, operation);
  }

  childRequest(
    attemptID: string,
    operation: Record<string, string>,
    beforeSend?: (send: () => void) => Promise<void>,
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
      timeoutMS: 20_000,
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
