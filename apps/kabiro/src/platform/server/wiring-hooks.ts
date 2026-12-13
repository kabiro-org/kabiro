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
 * Explicit, typed cross-subsystem hook registry for genuinely cyclic Kabiro
 * application wiring (agent <-> runtime/application, voice <-> runtime).
 */
export function createWiringHooks() {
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
  const voiceRevocation = createLateBinding<(userID: string) => void>("revokeVoiceUser");
  const sessionInvalidationListeners: Array<() => Promise<void>> = [];

  return {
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

    registerVoiceRevocation(handler: (userID: string) => void) {
      voiceRevocation.bind(handler);
    },

    registerSessionInvalidation(listener: () => Promise<void>) {
      sessionInvalidationListeners.push(listener);
    },

    onRuntimeActivity() {
      runtimeActivity.peek()?.();
    },

    async onRuntimeReady(attemptID: string) {
      await agentRuntimeReady.peek()?.(attemptID);
    },

    async stopCoding(changeID: string, optional = false) {
      const stop = stopCoding.peek();
      if (!stop) {
        if (optional) return undefined;
        throw new CommandError("unavailable", "Coding Stop is not ready; compute was retained");
      }
      return stop(changeID);
    },

    async dispatchPendingCoding(changeID: string) {
      await dispatchPendingCoding.peek()?.(changeID);
    },

    admitTechnical(sql: DatabaseTransaction, input: AdmitTechnicalInput) {
      return admitTechnical.get()(sql, input);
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
