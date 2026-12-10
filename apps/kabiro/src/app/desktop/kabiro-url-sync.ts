import type { Accessor, Setter, SourceAccessor } from "solid-js";
import { flush, untrack } from "solid-js";
import type { ConversationView } from "../../agents/orchestrator/contracts";
import type { Change } from "../../coding/change/contracts";
import type { DeliveryView } from "../../coding/delivery/contracts";
import type { AppPreview, RuntimeAttempt } from "../../coding/runtime/contracts";
import type { createKnowledgeState } from "../../planning/knowledge/state";
import type { createProjectPlanning } from "../../planning/projects/planning";
import { takeSettingsReturn } from "../../platform/access/settings-return";
import type { createProjectSetupInteraction } from "../../platform/setup/panel";
import type {
  ProjectWorkspaceState,
  WorkspaceTab,
  WorkspaceView,
} from "../../shared/workspace-tabs";
import { t } from "../i18n/client";
import { createDesktopNavigation, unavailableLink } from "../navigation/desktop";
import { type KabiroLocation, kabiroPath } from "../navigation/location";
import type { KabiroNavigation } from "../navigation/router";
import { createChangeEffect } from "../realtime/reads";
import type { ReadTicketDetail, TicketDetail } from "./contracts";

export interface KabiroUrlSyncDependencies {
  userID: string;
  systemManager: boolean;
  navigation: KabiroNavigation | undefined;
  projects: ReturnType<typeof createProjectPlanning>["projects"];
  projectWorkspaces: Accessor<Record<string, ProjectWorkspaceState>>;
  selectedProjectID: SourceAccessor<string | undefined>;
  setSelectedProjectID: Setter<string | undefined>;
  selectedTicketID: SourceAccessor<string | undefined>;
  setSelectedTicketID: Setter<string | undefined>;
  detail: Accessor<TicketDetail | undefined>;
  setDetail: Setter<TicketDetail | undefined>;
  setConversation: (value: ConversationView | undefined) => void;
  setChanges: Setter<Change[]>;
  setAttempts: Setter<RuntimeAttempt[]>;
  setAppPreviews: Setter<AppPreview[]>;
  setDelivery: Setter<DeliveryView | undefined>;
  resetAgentView: () => void;
  invalidateConversation: () => void;
  bumpTicketReadGeneration: () => void;
  setWorkspaceVisible: (value: boolean) => void;
  activeWorkspaceTab: () => WorkspaceTab | undefined;
  workspaceView: () => WorkspaceView | undefined;
  openWorkspaceTab: (tab: WorkspaceTab, publish?: boolean) => void;
  updateWorkspaceTab: (tab: WorkspaceTab, key?: string | undefined) => void;
  discardUnavailableTicket: (ticketID: string) => void;
  selectProject: (projectID: string, fromInbox?: boolean, publish?: boolean) => void;
  selectTicket: (ticketID: string, fromInbox?: boolean, read?: boolean, publish?: boolean) => void;
  returnToInbox: (publish?: boolean) => void;
  refreshTicketDetail: ReadTicketDetail;
  refreshConversation: (projectID?: string, ticketID?: string) => Promise<unknown>;
  projectSetup: ReturnType<typeof createProjectSetupInteraction> | undefined;
  knowledge: ReturnType<typeof createKnowledgeState>;
}

function clearUnavailableProjectState(dependencies: KabiroUrlSyncDependencies) {
  dependencies.bumpTicketReadGeneration();
  dependencies.invalidateConversation();
  dependencies.setSelectedProjectID(undefined);
  dependencies.setSelectedTicketID(undefined);
  dependencies.setDetail(undefined);
  dependencies.setConversation(undefined);
  dependencies.setChanges([]);
  dependencies.setAttempts([]);
  dependencies.setAppPreviews([]);
  dependencies.setDelivery(undefined);
  dependencies.resetAgentView();
  const view = dependencies.workspaceView();
  if (view !== "settings" && view !== "inbox") dependencies.setWorkspaceVisible(false);
}

export function createKabiroUrlSync(dependencies: KabiroUrlSyncDependencies) {
  const securityReturn = takeSettingsReturn(dependencies.userID);
  let securityReturnRestored = false;
  let restoredLocation = false;

  createChangeEffect(
    () => ({
      list: dependencies.projects.data()?.map((project) => ({ ...project })),
      completeness: dependencies.projects.completeness(),
      // Reconcile external availability, not an optimistic local selection.
      selected: untrack(dependencies.selectedProjectID),
      home: untrack(
        () => !dependencies.navigation || dependencies.navigation.location().view === "home",
      ),
      kabiroTabs: untrack(() => Boolean(dependencies.projectWorkspaces()["kabiro"]?.tabs.length)),
      manager: dependencies.systemManager,
    }),
    ({ list, completeness, selected, home, kabiroTabs, manager }) => {
      if (
        completeness === "complete" &&
        selected &&
        !list?.some((project) => project.id === selected)
      )
        clearUnavailableProjectState(dependencies);
      if (list && securityReturn && !securityReturnRestored) {
        securityReturnRestored = true;
        const project =
          securityReturn.project && list.find((item) => item.id === securityReturn.project?.id);
        if (
          (!securityReturn.project || project) &&
          (securityReturn.scope !== "system" || manager)
        ) {
          dependencies.setSelectedProjectID(project?.id);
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
      if (home && !selected && !kabiroTabs && list?.[0])
        dependencies.setSelectedProjectID(list[0].id);
    },
  );

  function workspaceLocation(tab?: WorkspaceTab): Exclude<KabiroLocation, { view: "unavailable" }> {
    const projectID = dependencies.selectedProjectID();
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
    if (!dependencies.projects.data()?.some((project) => project.id === projectID))
      throw new Error(unavailableLink);
    if (dependencies.selectedProjectID() === projectID) return true;
    // Initial binding can finish under a user-open menu. It is not a
    // manual switch that dismisses controls and resets local work.
    if (initialRestoration) dependencies.setSelectedProjectID(projectID);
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
      dependencies.selectedTicketID() === destination.ticketID &&
      dependencies.detail()?.ticket.id === destination.ticketID &&
      dependencies.workspaceView() === "ticket"
    ) {
      dependencies.setWorkspaceVisible(true);
      return;
    }
    dependencies.selectTicket(destination.ticketID, false, false, false);
    flush();
    if (!current()) return;
    const loaded = await dependencies.refreshTicketDetail(destination.ticketID).catch((cause) => {
      if (current()) dependencies.discardUnavailableTicket(destination.ticketID);
      throw cause;
    });
    if (!current()) return;
    if (!loaded) {
      dependencies.discardUnavailableTicket(destination.ticketID);
      throw new Error(unavailableLink);
    }
    dependencies.updateWorkspaceTab({
      id: `ticket:${destination.ticketID}`,
      view: "ticket",
      label: loaded.ticket.title,
      ticketID: destination.ticketID,
    });
    await dependencies.refreshConversation(destination.projectID, destination.ticketID);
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
          { id: `system:${destination.projectID}`, view: "system", label: t("desktop.system") },
          false,
        );
        return;
      case "knowledge":
        dependencies.knowledge.select(destination.pageID);
        await dependencies.knowledge.open(false);
        return;
      case "settings": {
        const project = destination.projectID
          ? dependencies.projects
              .data()
              ?.find((candidate) => candidate.id === destination.projectID)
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
        dependencies.setWorkspaceVisible(false);
    }
  }

  const desktopNavigation = createDesktopNavigation({
    navigation: dependencies.navigation,
    ready: () => {
      if (securityReturn && !securityReturnRestored) return false;
      if (dependencies.projects.completeness() === "complete") return true;
      const destination = dependencies.navigation?.location();
      if (destination && "projectID" in destination && destination.projectID) {
        return Boolean(
          dependencies.projects.data()?.some((project) => project.id === destination.projectID),
        );
      }
      return false;
    },
    accessKey: () => {
      const destination = dependencies.navigation?.location();
      return destination && "projectID" in destination && destination.projectID
        ? String(
            dependencies.projects.data()?.some((project) => project.id === destination.projectID),
          )
        : "personal";
    },
    async apply(destination, current) {
      if (destination.view === "unavailable") throw new Error(unavailableLink);
      const initialRestoration = !restoredLocation;
      // Initial Board hydration is not a human decision to leave retained
      // setup. Explicit resource links and later history navigation are.
      if (restoredLocation || !["home", "project"].includes(destination.view))
        dependencies.projectSetup?.show(false);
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
    const projectID = dependencies.selectedProjectID();
    if (!projectID) return;
    dependencies.knowledge.select(pageID);
    publishLocation({
      view: "knowledge",
      projectID,
      pageID,
    });
  }

  async function archiveKnowledgePage() {
    const projectID = dependencies.selectedProjectID();
    if (
      (await dependencies.knowledge.archive()) &&
      projectID &&
      dependencies.selectedProjectID() === projectID &&
      dependencies.workspaceView() === "knowledge"
    )
      publishLocation({ view: "knowledge", projectID });
  }

  async function openDocument(path: string) {
    const projectID = dependencies.selectedProjectID();
    if (
      (await dependencies.knowledge.openDocument(path)) &&
      projectID &&
      dependencies.selectedProjectID() === projectID &&
      dependencies.workspaceView() === "knowledge"
    )
      publishLocation({ view: "knowledge", projectID });
  }

  const missingWikiLink = () => {
    const destination = dependencies.navigation?.location();
    return (
      destination?.view === "knowledge" &&
      destination.pageID &&
      dependencies.knowledge.selectedPageID() === destination.pageID &&
      dependencies.knowledge.page.completeness() === "complete" &&
      !dependencies.knowledge.page.data()
    );
  };

  const shareableURL = () => {
    const tab = dependencies.activeWorkspaceTab();
    return dependencies.navigation &&
      tab &&
      ["ticket", "knowledge", "settings", "inbox"].includes(tab.view) &&
      !(tab.view === "knowledge" && dependencies.knowledge.document()) &&
      !desktopNavigation.pending() &&
      !desktopNavigation.failure() &&
      !dependencies.navigation.failure() &&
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
