export type WorkspaceView =
  | "ticket-draft"
  | "ticket"
  | "epic-proposal"
  | "system"
  | "knowledge"
  | "ide"
  | "preview"
  | "settings"
  | "trash";

export type WorkspaceTab = {
  id: string;
  view: WorkspaceView;
  label: string;
  ticketID?: string;
  attemptID?: string;
  workspaceID?: string;
  preparationFailure?: string;
  appChannel?: string;
  changeID?: string;
  settingsProject?: { id: string; name: string };
  settingsSelection?: {
    scope: "personal" | "project" | "system";
    category: "people" | "security" | "monitoring" | "environment" | "limits";
  };
  proposalID?: string;
};

export type ProjectWorkspaceState = { tabs: WorkspaceTab[]; activeTabID?: string };
export type ClosedWorkspaceTab = {
  state: ProjectWorkspaceState;
  next?: WorkspaceTab;
  closed: boolean;
};

export function workspaceTabRuntimeURL(tab: WorkspaceTab, embedded = false) {
  const embed = embedded ? "embed=1&" : "";
  if (tab.view === "ide")
    return tab.workspaceID
      ? `/api/developer-ide/access?${embed}workspace=${encodeURIComponent(tab.workspaceID)}`
      : undefined;
  if (!tab.attemptID || tab.view !== "preview") return undefined;
  const path = tab.appChannel
    ? `/runtime/${tab.attemptID}/preview/${tab.appChannel}/`
    : `/runtime/${tab.attemptID}/app/`;
  return `/api/runtime-access?${embed}path=${encodeURIComponent(path)}`;
}

export const selectedWorkspaceTab = (state: ProjectWorkspaceState | undefined) =>
  state?.tabs.find((t) => t.id === state.activeTabID) ?? state?.tabs[0];

export const openWorkspaceTabState = (
  state: ProjectWorkspaceState,
  tab: WorkspaceTab,
): ProjectWorkspaceState => ({
  tabs: state.tabs.some((t) => t.id === tab.id)
    ? state.tabs.map((t) => (t.id === tab.id ? tab : t))
    : [...state.tabs, tab],
  activeTabID: tab.id,
});

export const updateWorkspaceTabState = (
  state: ProjectWorkspaceState,
  tab: WorkspaceTab,
): ProjectWorkspaceState => ({
  ...state,
  tabs: state.tabs.map((t) => (t.id === tab.id ? tab : t)),
});

export function followStagingPromotion(
  state: ProjectWorkspaceState,
  projectID: string,
  readyAttemptID: string | undefined,
): ProjectWorkspaceState {
  if (!readyAttemptID) return state;
  const stagingID = `preview:staging:${projectID}`;
  let changed = false;
  const tabs = state.tabs.map((tab) => {
    if (
      tab.view === "preview" &&
      (tab.id === stagingID || tab.id.startsWith(`${stagingID}:`)) &&
      tab.attemptID !== readyAttemptID
    ) {
      changed = true;
      return { ...tab, attemptID: readyAttemptID };
    }
    return tab;
  });
  return changed ? { ...state, tabs } : state;
}

export function closeWorkspaceTabState(
  state: ProjectWorkspaceState,
  tabID: string,
): ClosedWorkspaceTab {
  const idx = state.tabs.findIndex((t) => t.id === tabID);
  if (idx < 0) return { state, closed: false };
  const tabs = state.tabs.filter((t) => t.id !== tabID);
  const activeTabID =
    state.activeTabID === tabID
      ? (tabs[Math.min(idx, tabs.length - 1)]?.id ?? tabs.at(-1)?.id)
      : state.activeTabID;
  const next = tabs.find((t) => t.id === activeTabID);
  return {
    state: { tabs, ...(activeTabID ? { activeTabID } : {}) },
    ...(next ? { next } : {}),
    closed: true,
  };
}
