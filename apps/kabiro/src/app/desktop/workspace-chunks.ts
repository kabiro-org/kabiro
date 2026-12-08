import { lazy } from "solid-js";

// One loader per developer-only chunk, shared by the lazy components and the idle prefetch.
export const loadRuntimeWorkspace = () => import("../../coding/runtime/runtime-workspace");
export const loadDeveloperIDEWorkspace = () =>
  import("../../coding/workspace/developer-ide-workspace");

export const LazyRuntimeWorkspaceTabs = lazy(async () => ({
  default: (await loadRuntimeWorkspace()).RuntimeWorkspaceTabs,
}));

export const LazyDeveloperIDEWorkspace = lazy(async () => ({
  default: (await loadDeveloperIDEWorkspace()).DeveloperIDEWorkspace,
}));

export function prefetchDeveloperWorkspaceChunks() {
  void loadRuntimeWorkspace().catch(() => undefined);
  void loadDeveloperIDEWorkspace().catch(() => undefined);
}
