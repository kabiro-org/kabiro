import type { Accessor, ParentProps, SourceAccessor } from "solid-js";
import { createContext, createMemo, createSignal, onSettled, useContext } from "solid-js";
import type { InterviewQuestion, StudioFocus } from "#domain/conversation";
import type { Change } from "../../coding/change/contracts";
import type { InboxItem } from "../../planning/inbox/contracts";
import { ticketReference } from "../../planning/projects/contracts";
import type { createProjectPlanning } from "../../planning/projects/planning";
import type { UserProfileSnapshot } from "../../platform/access/profile-settings";
import type { WorkspaceTab } from "../../shared/workspace-tabs";
import { t } from "../i18n/client";
import type { createAssistantPresentation } from "./assistant-presentation";
import type { KabiroDesktopProps } from "./contracts";
import type { DesktopSpaceKind, SplitPaneSlot } from "./desktop-space-state";
import type { createKabiroAgentState } from "./kabiro-agent-state";
import { resolveBesideCompanion } from "./kabiro-window-state";
import type { DesktopCommands } from "./kabiro-workspace-commands";
import type { DesktopControllers, DesktopCore } from "./kabiro-workspace-state";
import type { OpenTicketPill } from "./top-dock";

export type { ComposerRequest } from "./kabiro-workspace-commands";

export interface InterviewReplyTarget {
  readonly entryID: string;
  readonly question: InterviewQuestion;
  readonly selectedOptionIds: string[];
  readonly label: string;
}

export interface DesktopContextDependencies {
  readonly bootstrap: KabiroDesktopProps;
  readonly userProfile: Accessor<UserProfileSnapshot>;
  readonly onProfileSaved: (profile: UserProfileSnapshot) => void;
  readonly recordCompletedReceipt: (receipt: {
    id: string;
    ticketId?: string | null | undefined;
    ref?: string | null | undefined;
    label: string;
  }) => void;
  readonly trashTickets: ReturnType<typeof createProjectPlanning>["tickets"];
  readonly modelRelayConfigured: SourceAccessor<boolean>;
  readonly refreshModelAvailability: () => Promise<void>;
  readonly browserRepository: () => string | undefined;
  readonly core: DesktopCore;
  readonly agentState: ReturnType<typeof createKabiroAgentState>;
  readonly presentation: ReturnType<typeof createAssistantPresentation>;
  readonly controllers: DesktopControllers;
  readonly commands: DesktopCommands;
}

export function isRunningProjectChange(change: Change, projectID: string | undefined): boolean {
  if (!projectID || change.projectId !== projectID) return false;
  return (
    change.buildTurnState === "running" ||
    change.buildTurnState === "queued" ||
    change.state === "working" ||
    change.state === "verifying" ||
    change.state === "delivering"
  );
}

export function selectOpenTicketPills(params: {
  tabs: readonly WorkspaceTab[];
  desktopSpace: DesktopSpaceKind;
  activeTab: WorkspaceTab | undefined;
  selectedTicketID: string | undefined;
}): OpenTicketPill[] {
  const activeTicketID =
    params.desktopSpace === "ticket"
      ? (params.activeTab?.ticketID ?? params.selectedTicketID)
      : undefined;
  const activeDraftTabID =
    params.desktopSpace === "ticket-draft" ? params.activeTab?.id : undefined;
  const draftTabs = params.tabs.filter((tab) => tab.view === "ticket-draft");
  const recentTicketTabs = params.tabs
    .filter((tab): tab is WorkspaceTab & { ticketID: string } =>
      Boolean(tab.view === "ticket" && tab.ticketID),
    )
    .slice(-3);
  const allowedIDs = new Set([
    ...draftTabs.map((tab) => tab.id),
    ...recentTicketTabs.map((tab) => tab.id),
  ]);
  return params.tabs
    .filter((tab) => allowedIDs.has(tab.id))
    .map((tab): OpenTicketPill => {
      if (tab.view === "ticket-draft") {
        return {
          id: tab.id,
          kind: "draft",
          ticketID: tab.id,
          ref: t("common.draft"),
          title: tab.label || t("common.newTicket"),
          active: tab.id === activeDraftTabID,
        };
      }
      const ticketID = tab.ticketID ?? "";
      return {
        id: tab.id,
        kind: "ticket",
        ticketID,
        ref: ticketReference(ticketID),
        title: tab.label,
        active: ticketID === activeTicketID,
      };
    });
}

export function createDesktopContext(dependencies: DesktopContextDependencies) {
  const { core, controllers, commands } = dependencies;
  const { workspaces, windowState, signals, permissions, studio, planning, navigation } = core;
  const { workspaceActions, inboxState, urlSync } = controllers;
  const { projectCommands, conversationCommands, spaceActions, composerRequests } = commands;

  const allNeedsYouItems = createMemo<InboxItem[]>(() => {
    const items = inboxState.inbox.view()?.items ?? [];
    return items.filter((item) => item.needsAction && item.target !== "inputs");
  });

  const needsYouItems = createMemo<InboxItem[]>(() => {
    const projectID = signals.selectedProjectID();
    return allNeedsYouItems().filter((item) => !projectID || item.projectId === projectID);
  });

  const otherProjectsNeedsYouItems = createMemo<InboxItem[]>(() => {
    const projectID = signals.selectedProjectID();
    if (!projectID) return [];
    return allNeedsYouItems().filter((item) => item.projectId !== projectID);
  });

  const runningBuildCount = createMemo(() => {
    const projectID = signals.selectedProjectID();
    if (!projectID) return 0;
    return signals.changes().filter((change) => isRunningProjectChange(change, projectID)).length;
  });

  const settingsAlertCount = createMemo(() => {
    const items = inboxState.inbox.view()?.items ?? [];
    return items.filter(
      (item) => item.target === "inputs" && (item.needsAction || (item.unread && !item.archived)),
    ).length;
  });

  const activeSlots = createMemo<SplitPaneSlot[]>(() => {
    const current = windowState.layout();
    return current.secondary ? [current.primary, current.secondary] : [current.primary];
  });

  const openTicketPills = createMemo<OpenTicketPill[]>(() =>
    selectOpenTicketPills({
      tabs: workspaces.tabs(),
      desktopSpace: windowState.desktopSpace(),
      activeTab: windowState.activeWorkspaceTab(),
      selectedTicketID: signals.selectedTicketID(),
    }),
  );

  // Single authoritative Personal Workspace ID shared by Studios, Stage, and AssistantPanel.
  const personalWorkspaceID = createMemo(() => {
    const projectID = signals.selectedProjectID();
    if (!projectID || !permissions.canDevelopProject()) return undefined;
    const ideTab = workspaces
      .tabs()
      .find((tab) => tab.view === "ide" && !tab.changeID && Boolean(tab.workspaceID));
    return ideTab?.workspaceID ?? studio.studioWorkspaceID();
  });

  const hasActiveIDE = createMemo(() => {
    const projectID = signals.selectedProjectID();
    if (!projectID || !permissions.canDevelopProject()) return false;
    return (
      windowState.hasPane("ide") ||
      workspaces
        .tabs()
        .some((tab) => tab.view === "ide" && !tab.changeID && Boolean(tab.workspaceID))
    );
  });

  const projectsLoading = () => {
    const destination = navigation?.location();
    return (
      planning.projects.loading() ||
      urlSync.desktopNavigation.pending() ||
      Boolean(destination && "projectID" in destination && destination.projectID)
    );
  };

  const hasBackgroundStudioWork = () =>
    Boolean(studio.studioQueuedPrompt() || studio.activeStudioFocus());

  function openDocumentSpace(
    space: "agents" | "system",
    beside: boolean,
    companion: SplitPaneSlot | null | undefined,
    leftSlot: SplitPaneSlot | undefined,
    openTab: () => void,
  ) {
    if (beside && companion !== undefined) {
      openTab();
      windowState.applySplitCompanion(companion, "document", leftSlot);
      return;
    }
    if (beside && windowState.desktopSpace() !== space) {
      const nextCompanion = resolveBesideCompanion(windowState.layoutState());
      openTab();
      windowState.applySplitCompanion(nextCompanion, "document", leftSlot);
      return;
    }
    windowState.clearStageSplit();
    openTab();
  }

  const [agentsInitialTarget, setAgentsInitialTarget] = createSignal<
    { kind: "agent" | "workflow"; id: string; nonce?: number } | undefined
  >(undefined);

  function openAgentsSpace(
    beside = false,
    companion?: SplitPaneSlot | null,
    target?: { kind: "agent" | "workflow"; id: string },
    leftSlot?: SplitPaneSlot,
  ) {
    const projectID = signals.selectedProjectID();
    if (!projectID) return;
    if (target) setAgentsInitialTarget({ ...target, nonce: Date.now() });
    openDocumentSpace("agents", beside, companion, leftSlot, () =>
      workspaceActions.openWorkspaceTab({
        id: `agents:${projectID}`,
        view: "agents",
        label: t("desktop.agents"),
      }),
    );
  }

  const [systemInitialTab, setSystemInitialTab] = createSignal<
    "topology" | "releases" | "signals" | undefined
  >(undefined);

  function openSystemSpace(
    beside = false,
    companion?: SplitPaneSlot | null,
    initialTab?: "topology" | "releases" | "signals",
    leftSlot?: SplitPaneSlot,
  ) {
    const projectID = signals.selectedProjectID();
    if (!projectID) return;
    if (initialTab) setSystemInitialTab(initialTab);
    openDocumentSpace("system", beside, companion, leftSlot, () =>
      workspaceActions.openWorkspaceTab({
        id: `system:${projectID}`,
        view: "system",
        label: t("common.system"),
      }),
    );
  }

  function openTicketBeside(
    ticketID: string,
    companion?: SplitPaneSlot | null,
    leftSlot?: SplitPaneSlot,
  ) {
    const nextCompanion =
      companion !== undefined ? companion : resolveBesideCompanion(windowState.layoutState());
    workspaceActions.selectTicket(ticketID, false, true, true);
    windowState.applySplitCompanion(nextCompanion, "document", leftSlot);
  }

  function openDraftBeside(
    tabID: string,
    companion?: SplitPaneSlot | null,
    leftSlot?: SplitPaneSlot,
  ) {
    const draftTab = workspaces
      .tabs()
      .find((tab) => tab.view === "ticket-draft" && tab.id === tabID);
    if (!draftTab) return;
    const nextCompanion =
      companion !== undefined ? companion : resolveBesideCompanion(windowState.layoutState());
    workspaceActions.activateWorkspaceTab(draftTab);
    windowState.applySplitCompanion(nextCompanion, "document", leftSlot);
  }

  function openTicketPill(ticketID: string, beside = false) {
    const draftTab = workspaces
      .tabs()
      .find((tab) => tab.view === "ticket-draft" && tab.id === ticketID);
    if (draftTab) {
      if (beside) {
        openDraftBeside(draftTab.id);
        return;
      }
      windowState.clearStageSplit();
      workspaceActions.activateWorkspaceTab(draftTab);
      return;
    }
    if (beside) openTicketBeside(ticketID);
    else workspaceActions.selectTicket(ticketID, false, true, true);
  }

  function closeTicketPill(ticketID: string) {
    const tab = workspaces
      .tabs()
      .find(
        (candidate) =>
          (candidate.view === "ticket" && candidate.ticketID === ticketID) ||
          (candidate.view === "ticket-draft" && candidate.id === ticketID),
      );
    if (tab) workspaceActions.closeWorkspaceTab(tab.id);
  }

  async function planAgentInTicketThread(input: { title?: string | undefined; prompt: string }) {
    const ticketID = await projectCommands.createAgentPlanningTicket(input);
    if (!ticketID) return;
    workspaceActions.selectTicket(ticketID, false, true, true);
    windowState.openBeside("chat", "document");
    await new Promise<void>((resolve) => onSettled(resolve));
    await conversationCommands.beginRequirementsInterview("requirements-interview");
  }

  async function openStudioOrchestrator(input: {
    focus: StudioFocus;
    message?: string | undefined;
    mode?: "build" | "plan" | undefined;
    autoSend?: boolean | undefined;
    background?: boolean | undefined;
  }) {
    const projectID = signals.selectedProjectID();
    if (!projectID) return;
    const trimmed = input.message?.trim();
    studio.setActiveStudioFocus(input.focus);

    // When Developer is in System/Agents Studio, dispatch directly to Personal Coding (queues seamlessly if still pre-warming).
    if (permissions.canDevelopProject()) {
      await spaceActions.selectChatTarget(
        { kind: "coding", space: input.focus.studio === "agents" ? "agents" : "system" },
        { openDock: !input.background },
      );
      if (input.autoSend && trimmed) {
        studio.setStudioQueuedPrompt({
          text: trimmed,
          mode: input.mode ?? "build",
          focus: input.focus,
        });
        return;
      }
      composerRequests.requestComposer({ ...(trimmed ? { text: trimmed } : {}), focus: true });
      return;
    }

    // Product Contributors & PMs hand off to the project Orchestrator instead of Personal Coding.
    await spaceActions.selectChatTarget({ kind: "orchestrator" }, { openDock: true });
    await new Promise<void>((resolve) => onSettled(resolve));
    if (input.autoSend && trimmed && dependencies.modelRelayConfigured()) {
      await conversationCommands.sendProjectMessage(trimmed, undefined, undefined, input.focus);
      studio.setActiveStudioFocus(undefined);
      return;
    }
    composerRequests.requestComposer({ ...(trimmed ? { text: trimmed } : {}), focus: true });
  }

  async function askFromHome(message: string) {
    const projectID = signals.selectedProjectID();
    if (!projectID || !message.trim()) return;
    await spaceActions.selectChatTarget({ kind: "orchestrator" }, { openDock: true });
    await new Promise<void>((resolve) => onSettled(resolve));
    await conversationCommands.sendProjectMessage(message.trim());
  }

  async function openInboxFromHome(item: InboxItem, beside = false) {
    await inboxState.startInboxItem(
      item,
      needsYouItems().map((entry) => entry.id),
    );
    if (beside && item.ticketId) {
      windowState.openBeside("chat", "document");
    }
  }

  async function openCrossProjectInboxItem(item: InboxItem, beside = false) {
    const currentProjectID = signals.selectedProjectID();
    const currentProjectName = core.board.selectedProject()?.name ?? t("common.project");
    if (currentProjectID && item.projectId !== currentProjectID) {
      signals.setCrossProjectReturn({
        projectID: currentProjectID,
        projectName: currentProjectName,
        target: signals.chatTarget(),
      });
    }
    await inboxState.startInboxItem(
      item,
      allNeedsYouItems().map((entry) => entry.id),
    );
    if (beside && item.ticketId) {
      windowState.openBeside("chat", "document");
    }
  }

  function collapseChat() {
    if (windowState.narrowViewport()) windowState.setNarrowSplitPane("primary");
    else windowState.closeChat();
  }

  return {
    bootstrap: dependencies.bootstrap,
    userProfile: dependencies.userProfile,
    onProfileSaved: dependencies.onProfileSaved,
    recordCompletedReceipt: dependencies.recordCompletedReceipt,
    trashTickets: dependencies.trashTickets,
    modelRelayConfigured: dependencies.modelRelayConfigured,
    refreshModelAvailability: dependencies.refreshModelAvailability,
    browserRepository: dependencies.browserRepository,
    core,
    agentState: dependencies.agentState,
    presentation: dependencies.presentation,
    controllers,
    commands,
    derived: {
      allNeedsYouItems,
      needsYouItems,
      otherProjectsNeedsYouItems,
      runningBuildCount,
      settingsAlertCount,
      activeSlots,
      openTicketPills,
      personalWorkspaceID,
      hasActiveIDE,
      projectsLoading,
      hasBackgroundStudioWork,
      agentsInitialTarget,
      systemInitialTab,
      openAgentsSpace,
      openSystemSpace,
      openTicketBeside,
      openDraftBeside,
      openTicketPill,
      closeTicketPill,
      planAgentInTicketThread,
      openStudioOrchestrator,
      askFromHome,
      openInboxFromHome,
      openCrossProjectInboxItem,
      collapseChat,
    },
  };
}

export type DesktopContext = ReturnType<typeof createDesktopContext>;

const DesktopWorkspaceContext = createContext<DesktopContext | null>(null, {
  name: "DesktopWorkspace",
});

export function DesktopWorkspaceProvider(props: ParentProps<{ value: DesktopContext }>) {
  return DesktopWorkspaceContext({
    get value() {
      return props.value;
    },
    get children() {
      return props.children;
    },
  });
}

export function useDesktopWorkspace(): DesktopContext {
  const workspace = useContext(DesktopWorkspaceContext);
  if (!workspace) {
    throw new Error("useDesktopWorkspace must be used within a DesktopWorkspaceProvider");
  }
  return workspace;
}
