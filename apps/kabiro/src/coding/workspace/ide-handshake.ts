import { APIRequestError } from "../../shared/api-client";
import { CommandError } from "../../shared/command-error";

const POLL_BACKOFF_STEPS_MS = [250, 500, 1_000, 1_500] as const;

export type WaitTimers = {
  pause(signal: AbortSignal): Promise<void>;
  outagePause(signal: AbortSignal): Promise<void>;
  resetBackoff?(): void;
};

type TimerAPI = {
  setTimeout: (callback: () => void, milliseconds: number) => ReturnType<typeof setTimeout>;
  clearTimeout: (id: ReturnType<typeof setTimeout>) => void;
};

export function createWaitTimers(
  timers: TimerAPI = {
    setTimeout: (callback, milliseconds) => globalThis.setTimeout(callback, milliseconds),
    clearTimeout: (id) => globalThis.clearTimeout(id),
  },
): WaitTimers {
  const { setTimeout: schedule, clearTimeout: cancel } = timers;
  const backoffBySignal = new WeakMap<AbortSignal, { epoch: number; step: number }>();
  let backoffEpoch = 0;
  return {
    resetBackoff() {
      backoffEpoch++;
    },
    pause(signal) {
      const current = backoffBySignal.get(signal);
      const stepIndex = current && current.epoch === backoffEpoch ? current.step : 0;
      const delay =
        POLL_BACKOFF_STEPS_MS[Math.min(stepIndex, POLL_BACKOFF_STEPS_MS.length - 1)] ?? 1_500;
      backoffBySignal.set(signal, {
        epoch: backoffEpoch,
        step: Math.min(stepIndex + 1, POLL_BACKOFF_STEPS_MS.length - 1),
      });
      return new Promise<void>((resolve, reject) => {
        const abort = () => {
          cancel(timer);
          reject(signal.reason);
        };
        const timer = schedule(() => {
          signal.removeEventListener("abort", abort);
          resolve();
        }, delay);
        if (signal.aborted) abort();
        else signal.addEventListener("abort", abort, { once: true });
      });
    },
    // Waits for the browser to report a connection again, or two seconds, whichever comes first.
    outagePause(signal) {
      return new Promise<void>((resolve, reject) => {
        const finish = () => {
          cancel(timer);
          window.removeEventListener("online", finish);
          signal.removeEventListener("abort", abort);
          resolve();
        };
        const abort = () => {
          cancel(timer);
          window.removeEventListener("online", finish);
          reject(signal.reason);
        };
        const timer = schedule(finish, 2_000);
        window.addEventListener("online", finish, { once: true });
        if (signal.aborted) abort();
        else signal.addEventListener("abort", abort, { once: true });
      });
    },
  };
}

export const WORKSPACE_SELECTION_RETRY_DELAYS_MS = [500, 1_500, 3_000, 5_000] as const;
const PERSONAL_WORKSPACE_RETRY_DELAYS_MS = [3_000, 8_000, 15_000] as const;

function waitWithAbort(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function isNonTransientClientStatus(status: number): boolean {
  return status >= 400 && status < 500 && status !== 408 && status !== 429;
}

function isNonTransientError(cause: unknown): boolean {
  if (cause instanceof CommandError) {
    return cause.status >= 400 && cause.status < 500;
  }
  if (cause instanceof APIRequestError) {
    return isNonTransientClientStatus(cause.status);
  }
  if (cause && typeof cause === "object" && "status" in cause && typeof cause.status === "number") {
    return isNonTransientClientStatus(cause.status);
  }
  return false;
}

/**
 * Runs a Personal Workspace start/wake request with bounded silent exponential backoff
 * so transient startup glitches self-heal without surfacing noisy Retry controls.
 */
export async function retryPersonalWorkspaceStart(
  invoke: (signal?: AbortSignal) => Promise<{ workspaceId?: string | null | undefined }>,
  options?: {
    signal?: AbortSignal | undefined;
    delaysMS?: readonly number[] | undefined;
    onWorkspaceID?: ((workspaceID: string) => void) | undefined;
  },
): Promise<string | undefined> {
  const signal = options?.signal;
  const delays = options?.delaysMS ?? PERSONAL_WORKSPACE_RETRY_DELAYS_MS;
  for (let attempt = 0; attempt <= delays.length; attempt++) {
    if (signal?.aborted) return undefined;
    try {
      const res = await invoke(signal);
      if (signal?.aborted) return undefined;
      const workspaceID = res?.workspaceId ?? undefined;
      if (workspaceID) options?.onWorkspaceID?.(workspaceID);
      return workspaceID;
    } catch (cause) {
      if (isNonTransientError(cause) || signal?.aborted || attempt >= delays.length) {
        return undefined;
      }
      const delay = delays[attempt] ?? 15_000;
      const continued = await waitWithAbort(delay, signal);
      if (!continued) return undefined;
    }
  }
  return undefined;
}

export function scheduleWorkspaceSelectionHandshake(options: {
  send: () => void;
  onStalled?: (() => void) | undefined;
  timers?: TimerAPI | undefined;
  delaysMS?: readonly number[] | undefined;
}): () => void {
  const timers = options.timers ?? {
    setTimeout: (callback, milliseconds) => globalThis.setTimeout(callback, milliseconds),
    clearTimeout: (id) => globalThis.clearTimeout(id),
  };
  const delays = options.delaysMS ?? WORKSPACE_SELECTION_RETRY_DELAYS_MS;
  let canceled = false;
  let step = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const scheduleNext = () => {
    if (canceled) return;
    if (step >= delays.length) {
      if (!options.onStalled) return;
      const finalWait = delays[delays.length - 1] ?? 5_000;
      timer = timers.setTimeout(() => {
        timer = undefined;
        if (!canceled) options.onStalled?.();
      }, finalWait);
      return;
    }
    const delay = delays[step++] ?? 5_000;
    timer = timers.setTimeout(() => {
      timer = undefined;
      if (canceled) return;
      options.send();
      scheduleNext();
    }, delay);
  };

  options.send();
  scheduleNext();

  return () => {
    canceled = true;
    if (timer !== undefined) {
      timers.clearTimeout(timer);
      timer = undefined;
    }
  };
}
