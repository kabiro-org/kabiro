import type { DatabaseTransaction } from "#db/client";
import { CommandError } from "../../shared/command-error";

export type AdmitTechnicalInput = {
  commandID: string;
  projectID: string;
  ticketID: string;
  userID: string;
  sourceCommit: string;
  contextID?: string;
};

type LateBinding<T> = {
  bind(value: T): void;
  get(): T;
  peek(): T | undefined;
};

function createLateBinding<T>(name: string): LateBinding<T> {
  let bound: T | undefined;
  return {
    bind(value) {
      if (bound !== undefined) {
        throw new Error(`Kabiro wiring hook "${name}" is already registered`);
      }
      bound = value;
    },
    get() {
      if (bound === undefined) {
        throw new Error(`Kabiro wiring hook "${name}" was invoked before registration`);
      }
      return bound;
    },
    peek() {
      return bound;
    },
  };
}

/**
 * Explicit, typed cross-subsystem hook registry for Kabiro application wiring.
 * Replaces ad-hoc late-bound `let` controller declarations with single-assignment
 * slots that fail loudly if double-registered or invoked before being wired.
 */
export function createWiringHooks() {
  const runtimeStatus =
    createLateBinding<(attemptID: string, phase: string, error?: string) => Promise<void>>(
      "runtimeStatus",
    );
  const wakeForAccess =
    createLateBinding<
      (
        workspaceID: string,
        userID: string,
        signal?: AbortSignal,
        write?: boolean,
      ) => Promise<string | undefined>
    >("wakeForAccess");

  const browserRuntimeReady =
    createLateBinding<(attemptID: string) => Promise<unknown>>("browserRuntimeReady");
  const agentRuntimeReady =
    createLateBinding<(attemptID: string) => Promise<void>>("agentRuntimeReady");
  const runtimeActivity = createLateBinding<() => void>("onRuntimeActivity");
  const stopCoding = createLateBinding<(changeID: string) => Promise<unknown>>("stopCoding");
  const dispatchPendingCoding =
    createLateBinding<(changeID: string) => Promise<void>>("dispatchPendingCoding");

  const admitTechnical =
    createLateBinding<(sql: DatabaseTransaction, input: AdmitTechnicalInput) => Promise<unknown>>(
      "admitTechnical",
    );
  const monitoringTrigger = createLateBinding<(projectID: string) => void>("onMonitoringTrigger");
  const projectRegistered =
    createLateBinding<(projectID: string, userID: string, recovering: boolean) => Promise<void>>(
      "onProjectRegistered",
    );
  const voiceRevocation = createLateBinding<(userID: string) => void>("revokeVoiceUser");
  const sessionInvalidationListeners: Array<() => Promise<void>> = [];

  return {
    registerRuntime(handlers: {
      runtimeStatus: (attemptID: string, phase: string, error?: string) => Promise<void>;
      wakeForAccess: (
        workspaceID: string,
        userID: string,
        signal?: AbortSignal,
        write?: boolean,
      ) => Promise<string | undefined>;
    }) {
      runtimeStatus.bind(handlers.runtimeStatus);
      wakeForAccess.bind(handlers.wakeForAccess);
    },

    registerBuildBrowserReady(handler: (attemptID: string) => Promise<unknown>) {
      browserRuntimeReady.bind(handler);
    },

    registerAgent(handlers: {
      stopCoding: (changeID: string) => Promise<unknown>;
      onRuntimeActivity: () => void;
      onRuntimeReady: (attemptID: string) => Promise<void>;
      dispatchPendingCoding: (changeID: string) => Promise<void>;
    }) {
      stopCoding.bind(handlers.stopCoding);
      runtimeActivity.bind(handlers.onRuntimeActivity);
      agentRuntimeReady.bind(handlers.onRuntimeReady);
      dispatchPendingCoding.bind(handlers.dispatchPendingCoding);
    },

    registerAdmitTechnical(
      handler: (sql: DatabaseTransaction, input: AdmitTechnicalInput) => Promise<unknown>,
    ) {
      admitTechnical.bind(handler);
    },

    registerMonitoringTrigger(handler: (projectID: string) => void) {
      monitoringTrigger.bind(handler);
    },

    registerProjectRegistered(
      handler: (projectID: string, userID: string, recovering: boolean) => Promise<void>,
    ) {
      projectRegistered.bind(handler);
    },

    registerVoiceRevocation(handler: (userID: string) => void) {
      voiceRevocation.bind(handler);
    },

    registerSessionInvalidation(listener: () => Promise<void>) {
      sessionInvalidationListeners.push(listener);
    },

    runtimeStatus(attemptID: string, phase: string, error?: string) {
      return runtimeStatus.get()(attemptID, phase, error);
    },

    wakeForAccess(workspaceID: string, userID: string, signal?: AbortSignal, write = true) {
      return wakeForAccess.get()(workspaceID, userID, signal, write);
    },

    onRuntimeActivity() {
      runtimeActivity.peek()?.();
    },

    async onRuntimeReady(attemptID: string) {
      const agentReady = agentRuntimeReady.peek();
      if (agentReady) await agentReady(attemptID);
      const browserReady = browserRuntimeReady.peek();
      if (browserReady) await browserReady(attemptID);
    },

    async stopCoding(changeID: string) {
      const stop = stopCoding.peek();
      if (!stop) {
        throw new CommandError("unavailable", "Coding Stop is not ready; compute was retained");
      }
      await stop(changeID);
    },

    stopAgent(changeID: string) {
      return stopCoding.get()(changeID);
    },

    async tryStopCoding(changeID: string) {
      const stop = stopCoding.peek();
      if (!stop) return undefined;
      return stop(changeID);
    },

    async dispatchPendingCoding(changeID: string) {
      await dispatchPendingCoding.peek()?.(changeID);
    },

    admitTechnical(sql: DatabaseTransaction, input: AdmitTechnicalInput) {
      return admitTechnical.get()(sql, input);
    },

    onMonitoringTrigger(projectID: string) {
      monitoringTrigger.get()(projectID);
    },

    onProjectRegistered(projectID: string, userID: string, recovering: boolean) {
      return projectRegistered.get()(projectID, userID, recovering);
    },

    revokeVoiceUser(userID: string) {
      voiceRevocation.peek()?.(userID);
    },

    async onSessionsInvalidated() {
      await Promise.allSettled(sessionInvalidationListeners.map((listener) => listener()));
    },
  };
}

export type WiringHooks = ReturnType<typeof createWiringHooks>;
