import type { Ticket } from "../../coding/change/contracts";
import type { KabiroViewModelsDependencies, SharedDesktopViewContext } from "./kabiro-view-models";

export function buildProjectBoardModel(
  dependencies: KabiroViewModelsDependencies,
  shared: SharedDesktopViewContext,
) {
  const {
    navigation,
    planning,
    board,
    windowState,
    workspaceActions,
    urlSync,
    projectCommands,
    ticketCommands,
    spaceActions,
  } = dependencies;

  return {
    workspaceVisible: windowState.workspaceVisible,
    selectedProject: board.selectedProject,
    selectedProjectID: dependencies.selectedProjectID,
    projectsLoading: () => {
      const destination = navigation?.location();
      return (
        planning.projects.completeness() !== "complete" ||
        urlSync.desktopNavigation.pending() ||
        Boolean(destination && "projectID" in destination && destination.projectID)
      );
    },
    setProjectMenuOpen: windowState.setProjectMenuOpen,
    historyTickets: board.historyTickets,
    boardHasMore: board.boardHasMore,
    ticketLimit: planning.ticketLimit,
    boardHistoryOpen: dependencies.boardHistoryOpen,
    setBoardHistoryOpen: dependencies.setBoardHistoryOpen,
    history: planning.history,
    historyLimit: planning.historyLimit,
    boardPageLoading: board.boardPageLoading,
    setHistoryLimit: planning.setHistoryLimit,
    setTicketLimit: planning.setTicketLimit,
    boardPageLabel: board.boardPageLabel,
    boardStatus: board.boardStatus,
    selectTicket: workspaceActions.selectTicket,
    openTicketBeside: shared.openTicketBeside,
    openTicketThread: (ticketID: string) => void spaceActions.openTicketThread(ticketID),
    changes: dependencies.runtimeState.changes,
    trashTicket: async (ticket: Ticket) => {
      await ticketCommands.ticketTrashCommand(ticket.id, "trash");
    },
    needsYouItems: shared.needsYouItems,
    openInboxItem: shared.openInboxFromHome,
    askFromHome: shared.askFromHome,
    chatOpen: shared.chatOpen,
    openOrchestrator: () => void spaceActions.openOrchestrator(true),
    pending: dependencies.pending,
    openTicketDraft: projectCommands.openTicketDraft,
    openWorkspaceTab: workspaceActions.openWorkspaceTab,
    activeMenu: windowState.activeMenu,
    setActiveMenu: windowState.setActiveMenu,
    canManageProject: dependencies.canManageProject,
    backgroundSaves: windowState.backgroundSaves,
    backgroundChoices: windowState.backgroundChoices,
    backgroundPickerExpanded: windowState.backgroundPickerExpanded,
    desktopBackgroundKey: windowState.desktopBackgroundKey,
    chooseDesktopBackground: windowState.chooseDesktopBackground,
    setBackgroundPickerExpanded: windowState.setBackgroundPickerExpanded,
    scopedTickets: board.scopedTickets,
    epicList: board.epicList,
    lane: board.lane,
    selectedTicketID: dependencies.selectedTicketID,
    blockersFor: board.blockersFor,
    selectedEpicID: planning.selectedEpicID,
    setSelectedEpicID: planning.setSelectedEpicID,
    saveEpic: projectCommands.saveEpic,
    tickets: planning.tickets,
  };
}

export function buildTopDockModel(
  dependencies: KabiroViewModelsDependencies,
  shared: SharedDesktopViewContext,
) {
  const {
    bootstrap,
    planning,
    workspaces,
    board,
    windowState,
    workspaceActions,
    projectSetup,
    spaceActions,
  } = dependencies;

  return {
    bootstrap,
    userProfile: dependencies.userProfile,
    space: windowState.desktopSpace,
    activeSlots: shared.activeSlots,
    orchestratorActive: shared.chatOpen,
    needsYouCount: () => shared.needsYouItems().length,
    runningBuildCount: shared.runningBuildCount,
    settingsAlertCount: shared.settingsAlertCount,
    selectedProject: board.selectedProject,
    selectedProjectID: dependencies.selectedProjectID,
    projects: () => planning.projects.data() ?? [],
    filteredProjects: board.filteredProjects,
    projectSearchQuery: dependencies.projectSearchQuery,
    setProjectSearchQuery: dependencies.setProjectSearchQuery,
    setPreloadProjectID: planning.setPreloadProjectID,
    selectProject: workspaceActions.selectProject,
    openCreateProject: () => {
      dependencies.setError("");
      void projectSetup?.open();
    },
    canCreateProject: () => Boolean(bootstrap.session.systemManager && projectSetup),
    canDevelopProject: dependencies.canDevelopProject,
    hasLiveApp: () => Boolean(spaceActions.mainPreviewTarget()),
    activeMenu: windowState.activeMenu,
    toggleMenu: windowState.toggleMenu,
    closeMenus: windowState.closeMenus,
    openTicketPills: shared.openTicketPills,
    openHome: spaceActions.openHome,
    openOrchestrator: (beside = true) =>
      void spaceActions.openOrchestrator(beside, { toggle: true }),
    openAgents: (beside = false) => shared.openAgentsSpace(beside),
    openSystem: (beside = false) => shared.openSystemSpace(beside),
    openWiki: (beside = false) => void dependencies.openWikiSpace(beside),
    openIDE: (beside = false) => void spaceActions.openPersonalIDE(beside),
    openPreview: (beside = false) => void spaceActions.openLiveApp(beside),
    openTicketPill: (ticketID: string, beside = false) => {
      const draftTab = workspaces
        .tabs()
        .find((tab) => tab.view === "ticket-draft" && tab.id === ticketID);
      if (draftTab) {
        if (beside) {
          shared.openDraftBeside(draftTab.id);
          return;
        }
        windowState.clearStageSplit();
        workspaceActions.activateWorkspaceTab(draftTab);
        return;
      }
      if (beside) shared.openTicketBeside(ticketID);
      else workspaceActions.selectTicket(ticketID, false, true, true);
    },
    closeTicketPill: (ticketID: string) => {
      const tab = workspaces
        .tabs()
        .find(
          (t) =>
            (t.view === "ticket" && t.ticketID === ticketID) ||
            (t.view === "ticket-draft" && t.id === ticketID),
        );
      if (tab) workspaceActions.closeWorkspaceTab(tab.id);
    },
    openSettings: workspaceActions.openSettings,
    canManageProject: dependencies.canManageProject,
    backgroundSaves: windowState.backgroundSaves,
    desktopBackgroundKey: windowState.desktopBackgroundKey,
    chooseDesktopBackground: windowState.chooseDesktopBackground,
    setError: dependencies.setError,
  };
}
