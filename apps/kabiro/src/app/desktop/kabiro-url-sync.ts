import { flush, untrack } from "solid-js";
import type { createKnowledgeState } from "../../planning/knowledge/state";
import { takeSettingsReturn } from "../../platform/access/settings-return";
import type { WorkspaceTab } from "../../shared/workspace-tabs";
import { t } from "../i18n/client";
import { createDesktopNavigation, unavailableLink } from "../navigation/desktop";
import { type KabiroLocation, kabiroPath } from "../navigation/location";
import { createChangeEffect } from "../realtime/reads";
import type { createKabiroAgentState } from "./kabiro-agent-state";
import type { DesktopCore } from "./kabiro-workspace-state";
import type { createDesktopReads } from "./reads";

export interface KabiroUrlSyncDependencies {
  core: Pick<
    DesktopCore,
    | "userID"
    | "systemManager"
    | "navigation"
    | "planning"
    | "workspaces"
    | "signals"
    | "windowState"
    | "conversationState"
    | "projectSetup"
    | "lifecycle"
  >;
  agentState: Pick<ReturnType<typeof createKabiroAgentState>, "resetAgentView">;
  knowledge: ReturnType<typeof createKnowledgeState>;
  reads: Pick<ReturnType<typeof createDesktopReads>, "refreshTicketDetail" | "refreshConversation">;
  returnToInbox: (publish?: boolean) => void;
  openWorkspaceTab: (tab: WorkspaceTab, publish?: boolean) => void;
  discardUnavailableTicket: (ticketID: string) => void;
  selectProject: (projectID: string, fromInbox?: boolean, publish?: boolean) => void;
  selectTicket: (ticketID: string, fromInbox?: boolean, read?: boolean, publish?: boolean) => void;
}

function clearUnavailableProjectState(dependencies: KabiroUrlSyncDependencies) {
  const { signals, conversationState, windowState, lifecycle } = dependencies.core;
  lifecycle.bumpTicketReadGeneration();
  conversationState.invalidate();
  signals.setSelectedProjectID(undefined);
  signals.setSelectedTicketID(undefined);
  signals.setDetail(undefined);
  conversationState.replace(undefined);
  signals.setChanges([]);
  signals.setAttempts([]);
  signals.setAppPreviews([]);
  signals.setDelivery(undefined);
  dependencies.agentState.resetAgentView();
  const view = windowState.workspaceView();
  if (view !== "settings" && view !== "inbox") windowState.setWorkspaceVisible(false);
}

export function createKabiroUrlSync(dependencies: KabiroUrlSyncDependencies) {
  const {
    userID,
    systemManager,
    navigation,
    planning,
    workspaces,
    signals,
    windowState,
    projectSetup,
  } = dependencies.core;
  const securityReturn = takeSettingsReturn(userID);
  let securityReturnRestored = false;
  let restoredLocation = false;

  createChangeEffect(
    () => ({
      list: planning.projects.data()?.map((project) => ({ ...project })),
      loading: planning.projects.loading(),
      // Reconcile external availability, not an optimistic local selection.
      selected: untrack(signals.selectedProjectID),
      home: untrack(() => !navigation || navigation.location().view === "home"),
      kabiroTabs: untrack(() => Boolean(workspaces.states()["kabiro"]?.tabs.length)),
      manager: systemManager,
    }),
    ({ list, loading, selected, home, kabiroTabs, manager }) => {
      if (!loading && selected && !list?.some((project) => project.id === selected))
        clearUnavailableProjectState(dependencies);
      if (list && securityReturn && !securityReturnRestored) {
        securityReturnRestored = true;
        const project =
          securityReturn.project && list.find((item) => item.id === securityReturn.project?.id);
        if (
          (!securityReturn.project || project) &&
          (securityReturn.scope !== "system" || manager)
        ) {
          signals.setSelectedProjectID(project?.id);
          dependencies.openWorkspaceTab({
            id: `settings:${project?.id ?? "kabiro"}`,
            view: "settings",
            label: t("common.settings"),
            ...(project ? { settingsProject: { id: project.id, name: project.name } } : {}),
            settingsSelection: { scope: securityReturn.scope, category: securityReturn.category },
          });
          return;
        }
      }
      // A slow planning projection must not replace Settings already opened at Kabiro scope.
      if (home && !selected && !kabiroTabs && list?.[0]) signals.setSelectedProjectID(list[0].id);
    },
  );

  function workspaceLocation(tab?: WorkspaceTab): Exclude<KabiroLocation, { view: "unavailable" }> {
    const projectID = signals.selectedProjectID();
    if (tab?.view === "inbox") return { view: "inbox" };
    if (tab?.view === "settings")
      return {
        view: "settings",
        ...(tab.settingsProject ? { projectID: tab.settingsProject.id } : {}),
      };
    if (projectID && tab?.view === "ticket" && tab.ticketID)
      return { view: "ticket", projectID, ticketID: tab.ticketID };
    if (projectID && tab?.view === "agents") return { view: "agents", projectID };
    if (projectID && tab?.view === "system") return { view: "system", projectID };
    if (projectID && tab?.view === "knowledge") {
      const pageID = dependencies.knowledge.selectedPageID();
      return { view: "knowledge", projectID, ...(pageID ? { pageID } : {}) };
    }
    return projectID ? { view: "project", projectID } : { view: "home" };
  }

  async function applyProjectSelection(
    projectID: string,
    initialRestoration: boolean,
    current: () => boolean,
  ): Promise<boolean> {
    if (!planning.projects.data()?.some((project) => project.id === projectID))
      throw new Error(unavailableLink);
    if (signals.selectedProjectID() === projectID) return true;
    // Initial binding can finish under a user-open menu. It is not a
    // manual switch that dismisses controls and resets local work.
    if (initialRestoration) signals.setSelectedProjectID(projectID);
    else dependencies.selectProject(projectID, false, false);
    // Solid 2 batches writes. Commit the Project before reading scoped
    // state or opening a tab, without publishing an intermediate URL.
    flush();
    return current();
  }

  async function applyTicketDestination(
    destination: Extract<KabiroLocation, { view: "ticket" }>,
    current: () => boolean,
  ) {
    if (
      signals.selectedTicketID() === destination.ticketID &&
      signals.detail()?.ticket.id === destination.ticketID &&
      windowState.workspaceView() === "ticket"
    ) {
      windowState.setWorkspaceVisible(true);
      return;
    }
    dependencies.selectTicket(destination.ticketID, false, false, false);
    flush();
    if (!current()) return;
    const loaded = await dependencies.reads
      .refreshTicketDetail(destination.ticketID)
      .catch((cause) => {
        if (current()) dependencies.discardUnavailableTicket(destination.ticketID);
        throw cause;
      });
    if (!current()) return;
    if (!loaded) {
      dependencies.discardUnavailableTicket(destination.ticketID);
      throw new Error(unavailableLink);
    }
    workspaces.update({
      id: `ticket:${destination.ticketID}`,
      view: "ticket",
      label: loaded.ticket.title,
      ticketID: destination.ticketID,
    });
    await dependencies.reads.refreshConversation(destination.projectID, destination.ticketID);
  }

  async function applyDestinationView(
    destination: Exclude<KabiroLocation, { view: "unavailable" }>,
    current: () => boolean,
  ) {
    switch (destination.view) {
      case "ticket":
        await applyTicketDestination(destination, current);
        return;
      case "agents":
        dependencies.openWorkspaceTab(
          { id: `agents:${destination.projectID}`, view: "agents", label: t("desktop.agents") },
          false,
        );
        return;
      case "system":
        dependencies.openWorkspaceTab(
          { id: `system:${destination.projectID}`, view: "system", label: t("common.system") },
          false,
        );
        return;
      case "knowledge":
        dependencies.knowledge.select(destination.pageID);
        await dependencies.knowledge.open(false);
        return;
      case "settings": {
        const project = destination.projectID
          ? planning.projects.data()?.find((candidate) => candidate.id === destination.projectID)
          : undefined;
        dependencies.openWorkspaceTab(
          {
            id: `settings:${destination.projectID ?? "kabiro"}`,
            view: "settings",
            label: t("common.settings"),
            ...(project ? { settingsProject: { id: project.id, name: project.name } } : {}),
          },
          false,
        );
        return;
      }
      case "inbox":
        dependencies.returnToInbox(false);
        return;
      default:
        // Home uses the normal default-Project selection. Do not replay a
        // Project switch when its initial projection completes under an open
        // menu, or discard the retained tabs when returning to the Board.
        windowState.setWorkspaceVisible(false);
    }
  }

  const desktopNavigation = createDesktopNavigation({
    navigation,
    ready: () => {
      if (securityReturn && !securityReturnRestored) return false;
      if (!planning.projects.loading()) return true;
      const destination = navigation?.location();
      if (destination && "projectID" in destination && destination.projectID) {
        return Boolean(
          planning.projects.data()?.some((project) => project.id === destination.projectID),
        );
      }
      return false;
    },
    accessKey: () => {
      const destination = navigation?.location();
      return destination && "projectID" in destination && destination.projectID
        ? String(planning.projects.data()?.some((project) => project.id === destination.projectID))
        : "personal";
    },
    async apply(destination, current) {
      if (destination.view === "unavailable") throw new Error(unavailableLink);
      const initialRestoration = !restoredLocation;
      // Initial Board hydration is not a human decision to leave retained
      // setup. Explicit resource links and later history navigation are.
      if (restoredLocation || !["home", "project"].includes(destination.view))
        projectSetup?.show(false);
      restoredLocation = true;
      if ("projectID" in destination && destination.projectID) {
        if (!(await applyProjectSelection(destination.projectID, initialRestoration, current)))
          return;
      }
      await applyDestinationView(destination, current);
    },
  });

  function publishLocation(
    destination: Exclude<KabiroLocation, { view: "unavailable" }>,
    replace = false,
  ) {
    restoredLocation = true;
    desktopNavigation.publish(destination, replace);
  }

  function publishWorkspaceLocation(tab?: WorkspaceTab) {
    publishLocation(workspaceLocation(tab));
  }

  function selectKnowledgePage(pageID: string) {
    const projectID = signals.selectedProjectID();
    if (!projectID) return;
    dependencies.knowledge.select(pageID);
    publishLocation({ view: "knowledge", projectID, pageID });
  }

  async function archiveKnowledgePage() {
    const projectID = signals.selectedProjectID();
    if (
      (await dependencies.knowledge.archive()) &&
      projectID &&
      signals.selectedProjectID() === projectID &&
      windowState.workspaceView() === "knowledge"
    )
      publishLocation({ view: "knowledge", projectID });
  }

  async function openDocument(path: string) {
    const projectID = signals.selectedProjectID();
    if (
      (await dependencies.knowledge.openDocument(path)) &&
      projectID &&
      signals.selectedProjectID() === projectID &&
      windowState.workspaceView() === "knowledge"
    )
      publishLocation({ view: "knowledge", projectID });
  }

  const missingWikiLink = () => {
    const destination = navigation?.location();
    return (
      destination?.view === "knowledge" &&
      destination.pageID &&
      dependencies.knowledge.selectedPageID() === destination.pageID &&
      !dependencies.knowledge.page.loading() &&
      !dependencies.knowledge.page.data()
    );
  };

  const shareableURL = () => {
    const tab = windowState.activeWorkspaceTab();
    return navigation &&
      tab &&
      ["ticket", "knowledge", "settings", "inbox"].includes(tab.view) &&
      !(tab.view === "knowledge" && dependencies.knowledge.document()) &&
      !desktopNavigation.pending() &&
      !desktopNavigation.failure() &&
      !navigation.failure() &&
      !missingWikiLink()
      ? new URL(kabiroPath(workspaceLocation(tab)), location.origin).href
      : undefined;
  };

  return {
    desktopNavigation,
    publishLocation,
    publishWorkspaceLocation,
    selectKnowledgePage,
    archiveKnowledgePage,
    openDocument,
    missingWikiLink,
    shareableURL,
  };
}
