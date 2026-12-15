import { type ProjectAgentProgress, projectAgentProgressInput } from "#domain/conversation";

export type ProjectStreamRuntime = ReturnType<typeof createProjectStreamRuntime>;

export function createProjectStreamRuntime() {
  const listeners = new Map<string, Set<(progress: ProjectAgentProgress) => void>>();

  return {
    async publishProgress(runId: string, progress: ProjectAgentProgress) {
      const parsed = projectAgentProgressInput.safeParse(progress);
      if (!parsed.success) return;
      const set = listeners.get(runId);
      if (!set) return;
      for (const listener of [...set]) listener(parsed.data);
    },
    async subscribeProgress(runId: string, onProgress: (progress: ProjectAgentProgress) => void) {
      let set = listeners.get(runId);
      if (!set) {
        set = new Set();
        listeners.set(runId, set);
      }
      set.add(onProgress);
      return async () => {
        set.delete(onProgress);
        if (set.size === 0 && listeners.get(runId) === set) listeners.delete(runId);
      };
    },
    async shutdown() {
      listeners.clear();
    },
  };
}
