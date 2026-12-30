export function createTaskSupervisor(options?: { onError?: (cause: unknown) => void }) {
  const controller = new AbortController();
  const { signal } = controller;
  const tasks = new Set<Promise<unknown>>();
  return {
    isClosed: () => signal.aborted,
    spawn<T>(fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
      if (signal.aborted) return Promise.reject(signal.reason);
      const task = Promise.resolve()
        .then(() => fn(signal))
        .finally(() => tasks.delete(task));
      tasks.add(task);
      void task.catch((cause) => {
        if (!signal.aborted) options?.onError?.(cause);
      });
      return task;
    },
    async close() {
      controller.abort();
      while (tasks.size) await Promise.allSettled([...tasks]);
    },
  };
}
