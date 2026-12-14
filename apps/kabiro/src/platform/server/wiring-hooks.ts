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

function createLateBinding<T>(name: string) {
  let bound: T | undefined;
  return {
    bind(value: T) {
      if (bound !== undefined)
        throw new Error(`Kabiro wiring hook "${name}" is already registered`);
      bound = value;
    },
    get(): T {
      if (bound === undefined)
        throw new Error(`Kabiro wiring hook "${name}" was invoked before registration`);
      return bound;
    },
    peek: () => bound,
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
    registerAdmitTechnical: (
      handler: (sql: DatabaseTransaction, input: AdmitTechnicalInput) => Promise<unknown>,
    ) => admitTechnical.bind(handler),
    registerVoiceRevocation: (handler: (userID: string) => void) => voiceRevocation.bind(handler),
    registerSessionInvalidation: (listener: () => Promise<void>) =>
      void sessionInvalidationListeners.push(listener),
    onRuntimeActivity: () => runtimeActivity.peek()?.(),
    onRuntimeReady: async (attemptID: string) => void (await agentRuntimeReady.peek()?.(attemptID)),
    async stopCoding(changeID: string, optional = false) {
      const stop = stopCoding.peek();
      if (!stop) {
        if (optional) return undefined;
        throw new CommandError("unavailable", "Coding Stop is not ready; compute was retained");
      }
      return stop(changeID);
    },
    dispatchPendingCoding: async (changeID: string) =>
      void (await dispatchPendingCoding.peek()?.(changeID)),
    admitTechnical: (sql: DatabaseTransaction, input: AdmitTechnicalInput) =>
      admitTechnical.get()(sql, input),
    revokeVoiceUser: (userID: string) => voiceRevocation.peek()?.(userID),
    onSessionsInvalidated: async () =>
      void (await Promise.allSettled(sessionInvalidationListeners.map((listener) => listener()))),
  };
}

export type WiringHooks = ReturnType<typeof createWiringHooks>;
