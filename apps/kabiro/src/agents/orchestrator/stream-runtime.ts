import { type ProjectAgentProgress, projectAgentProgressInput } from "#domain/conversation";

type RunStreamState = {
  opened: boolean;
  done: boolean;
  latestText: string | undefined;
  waiters: Set<() => void>;
  progressListeners: Set<(progress: ProjectAgentProgress) => void>;
  timer: ReturnType<typeof setTimeout> | undefined;
};

export type ProjectStreamRuntime = ReturnType<typeof createProjectStreamRuntime>;

export function createProjectStreamRuntime(options?: { cleanupTimeoutMs?: number }) {
  const cleanupTimeoutMs = options?.cleanupTimeoutMs ?? 30_000;
  const runs = new Map<string, RunStreamState>();

  const notifyWaiters = (entry: RunStreamState) => {
    for (const wake of [...entry.waiters]) wake();
    entry.waiters.clear();
  };

  const getOrCreate = (runId: string): RunStreamState => {
    let entry = runs.get(runId);
    if (!entry) {
      entry = {
        opened: false,
        done: false,
        latestText: undefined,
        waiters: new Set(),
        progressListeners: new Set(),
        timer: undefined,
      };
      runs.set(runId, entry);
    }
    return entry;
  };

  const pruneIfIdle = (runId: string, entry: RunStreamState) => {
    if (
      !entry.opened &&
      !entry.done &&
      entry.waiters.size === 0 &&
      entry.progressListeners.size === 0 &&
      runs.get(runId) === entry
    ) {
      runs.delete(runId);
    }
  };

  return {
    openRun(runId: string) {
      const entry = getOrCreate(runId);
      clearTimeout(entry.timer);
      entry.timer = undefined;
      entry.opened = true;
      entry.done = false;
      return {
        pushText(text: string) {
          if (entry.done || entry.latestText === text) return;
          entry.latestText = text;
          notifyWaiters(entry);
        },
        finish() {
          if (entry.done) return;
          entry.done = true;
          notifyWaiters(entry);
          entry.timer = setTimeout(() => {
            if (runs.get(runId) === entry) runs.delete(runId);
          }, cleanupTimeoutMs);
          entry.timer.unref();
        },
      };
    },
    async publishProgress(runId: string, progress: ProjectAgentProgress) {
      const parsed = projectAgentProgressInput.safeParse(progress);
      const entry = parsed.success ? runs.get(runId) : undefined;
      if (!entry || !parsed.success) return;
      for (const listener of [...entry.progressListeners]) listener(parsed.data);
    },
    async subscribeProgress(runId: string, onProgress: (progress: ProjectAgentProgress) => void) {
      const entry = getOrCreate(runId);
      entry.progressListeners.add(onProgress);
      return async () => {
        entry.progressListeners.delete(onProgress);
        pruneIfIdle(runId, entry);
      };
    },
    async observeAnswerText(
      runId: string,
      input: {
        signal: AbortSignal;
        authorize?: (() => Promise<void>) | undefined;
        onText: (text: string) => Promise<void> | void;
      },
    ) {
      if (input.signal.aborted) return;
      const entry = getOrCreate(runId);
      let delivered: string | undefined;
      try {
        while (!input.signal.aborted) {
          if (entry.latestText !== undefined && entry.latestText !== delivered) {
            const text = entry.latestText;
            await input.authorize?.();
            if (input.signal.aborted) return;
            await input.onText(text);
            delivered = text;
            continue;
          }
          if (entry.done) return;
          await new Promise<void>((resolve) => {
            const done = () => {
              entry.waiters.delete(done);
              input.signal.removeEventListener("abort", done);
              resolve();
            };
            entry.waiters.add(done);
            input.signal.addEventListener("abort", done, { once: true });
          });
        }
      } finally {
        pruneIfIdle(runId, entry);
      }
    },
    async shutdown() {
      for (const entry of runs.values()) {
        clearTimeout(entry.timer);
        entry.done = true;
        entry.progressListeners.clear();
        notifyWaiters(entry);
      }
      runs.clear();
    },
  };
}
