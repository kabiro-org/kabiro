type TimerAPI = {
  setTimeout: (callback: () => void, milliseconds: number) => ReturnType<typeof setTimeout>;
  clearTimeout: (id: ReturnType<typeof setTimeout>) => void;
};

const WORKSPACE_SELECTION_RETRY_DELAYS_MS = [500, 1_500, 3_000, 5_000] as const;

/**
 * Runs a Personal Workspace start/wake request once without manual client retry loops;
 * transient startup errors settle silently while SSE live queries reflect state changes.
 */
export async function retryPersonalWorkspaceStart(
  invoke: (signal?: AbortSignal) => Promise<{ workspaceId?: string | null | undefined }>,
  options?: {
    signal?: AbortSignal | undefined;
    onWorkspaceID?: ((workspaceID: string) => void) | undefined;
  },
): Promise<string | undefined> {
  const signal = options?.signal;
  if (signal?.aborted) return undefined;
  try {
    const res = await invoke(signal);
    if (signal?.aborted) return undefined;
    const workspaceID = res?.workspaceId ?? undefined;
    if (workspaceID) options?.onWorkspaceID?.(workspaceID);
    return workspaceID;
  } catch {
    return undefined;
  }
}

export function scheduleWorkspaceSelectionHandshake(options: {
  send: () => void;
  onStalled?: (() => void) | undefined;
  timers?: TimerAPI | undefined;
  delaysMS?: readonly number[] | undefined;
}): () => void {
  const timers = options.timers ?? {
    setTimeout: (cb, ms) => globalThis.setTimeout(cb, ms),
    clearTimeout: (id) => globalThis.clearTimeout(id),
  };
  const delays = options.delaysMS ?? WORKSPACE_SELECTION_RETRY_DELAYS_MS;
  let [canceled, step] = [false, 0];
  let timer: ReturnType<typeof setTimeout> | undefined;
  const next = () => {
    if (canceled) return;
    if (step >= delays.length) {
      if (!options.onStalled) return;
      timer = timers.setTimeout(
        () => {
          timer = undefined;
          if (!canceled) options.onStalled?.();
        },
        delays[delays.length - 1] ?? 5_000,
      );
      return;
    }
    timer = timers.setTimeout(() => {
      timer = undefined;
      if (canceled) return;
      options.send();
      next();
    }, delays[step++] ?? 5_000);
  };
  options.send();
  next();
  return () => {
    canceled = true;
    if (timer !== undefined) timers.clearTimeout(timer);
    timer = undefined;
  };
}
