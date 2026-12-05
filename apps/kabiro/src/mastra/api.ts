let runtimeShutdown: (() => Promise<void>) | undefined;
let runtimePrune: (() => Promise<void>) | undefined;

/**
 * Registers the active Mastra runtime lifecycle hooks without statically
 * importing `@mastra/*` into the server bootstrap graph.
 */
export function registerMastraRuntimeLifecycle(hooks: {
  shutdown: () => Promise<void>;
  prune?: () => Promise<void>;
}) {
  runtimeShutdown = hooks.shutdown;
  runtimePrune = hooks.prune;
}

export async function pruneMastraStorage() {
  await runtimePrune?.();
}

export async function shutdownMastraRuntime() {
  const close = runtimeShutdown;
  runtimeShutdown = undefined;
  runtimePrune = undefined;
  await close?.();
}
