import { type Accessor, createSignal } from "solid-js";
import {
  closeWorkspaceTabState,
  followStagingPromotion,
  openWorkspaceTabState,
  type ProjectWorkspaceState,
  updateWorkspaceTabState,
  type WorkspaceTab,
} from "../../shared/workspace-tabs";

export function createWorkspaceState(projectID: Accessor<string | undefined>) {
  const [states, setStates] = createSignal<Record<string, ProjectWorkspaceState>>({});
  const current = () => states()[projectID() ?? "kabiro"];
  const updateKey = (key: string, fn: (state: ProjectWorkspaceState) => ProjectWorkspaceState) =>
    setStates((all) => ({ ...all, [key]: fn(all[key] ?? { tabs: [] }) }));

  return {
    states,
    current,
    tabs: () => current()?.tabs ?? [],
    open: (tab: WorkspaceTab) =>
      updateKey(projectID() ?? "kabiro", (s) => openWorkspaceTabState(s, tab)),
    activate: (tab: WorkspaceTab) =>
      updateKey(projectID() ?? "kabiro", (s) => ({ ...s, activeTabID: tab.id })),
    update: (tab: WorkspaceTab, key = projectID()) =>
      key && updateKey(key, (s) => updateWorkspaceTabState(s, tab)),
    close(tabID: string) {
      const state = current();
      if (!state) return;
      const result = closeWorkspaceTabState(state, tabID);
      if (result.closed) updateKey(projectID() ?? "kabiro", () => result.state);
      return result;
    },
    followStaging(key: string, readyAttemptID: string | undefined) {
      setStates((all) => {
        const state = all[key];
        const next = state ? followStagingPromotion(state, key, readyAttemptID) : state;
        return !next || next === state ? all : { ...all, [key]: next };
      });
    },
  };
}
