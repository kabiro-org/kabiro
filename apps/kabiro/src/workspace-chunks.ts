// One loader per developer-only chunk, shared by the lazy components and the idle prefetch.
export const loadRuntimeWorkspace = () => import("./runtime/runtime-workspace");
export const loadDeveloperIDEWorkspace = () => import("./workspace/developer-ide-workspace");

export function prefetchDeveloperWorkspaceChunks() {
  void loadRuntimeWorkspace().catch(() => undefined);
  void loadDeveloperIDEWorkspace().catch(() => undefined);
}
