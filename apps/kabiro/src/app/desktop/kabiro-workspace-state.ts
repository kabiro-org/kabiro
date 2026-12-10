import type { Accessor, Setter, SourceAccessor } from "solid-js";
import { createSignal, onCleanup, onSettled } from "solid-js";
import type { EpicProposal, NonTicketConversationSpace } from "#domain/conversation";
import type { WriterView } from "../../agents/agent/contracts";
import type { createConversationSelection } from "../../agents/orchestrator/selection";
import type { Change, PersonalTicketDraft, TicketDraft } from "../../coding/change/contracts";
import type { DeliveryView } from "../../coding/delivery/contracts";
import type { AppPreview, RuntimeAttempt } from "../../coding/runtime/contracts";
import type { ActivityNavigationRequest } from "../../coding/workspace/ide-messages";
import type { createWorkspaceState } from "../../coding/workspace/state";
import { createInboxClient, revealInboxSource } from "../../planning/inbox/client";
import {
  type InboxItem,
  type InboxQueue,
  initialInboxPosition,
  nextInboxQueueItem,
} from "../../planning/inbox/contracts";
import { createKnowledgeState } from "../../planning/knowledge/state";
import type { createProjectPlanning } from "../../planning/projects/planning";
import type { createProjectSetupInteraction } from "../../platform/setup/panel";
import { plainErrorMessage } from "../../shared/command-error";
import type { WorkspaceTab } from "../../shared/workspace-tabs";
import { t } from "../i18n/client";
import type { KabiroNavigation } from "../navigation/router";
import type { PersistedReceipt } from "../preferences/contracts";
import type { createAssistantPresentation } from "./assistant-presentation";
import type { createBoardProjection } from "./board-projection";
import type { DesktopMutation, TicketDetail } from "./contracts";
import type { createConversationState } from "./conversation-state";
import type { ChatDock, ChatTarget } from "./desktop-space-state";
import type { createKabiroAgentState, ImplementationPreparation } from "./kabiro-agent-state";
import { createKabiroUrlSync } from "./kabiro-url-sync";
import type { createDesktopLifecycleGuard, createKabiroWindowState } from "./kabiro-window-state";
import { createKabiroWorkspaceActions } from "./kabiro-workspace-actions";
import type { PendingInterviewAnswerState } from "./kabiro-workspace-commands";
import { createDesktopReads } from "./reads";

export function createKabiroWorkspaceSignals() {
  const [selectedProjectID, setSelectedProjectID] = createSignal<string>();
  const [selectedTicketID, setSelectedTicketID] = createSignal<string>();
  const [chatTarget, setChatTarget] = createSignal<ChatTarget>({ kind: "orchestrator" });
  const [chatHistory, setChatHistory] = createSignal<ChatTarget[]>([]);
  const [completedReceipts, setCompletedReceipts] = createSignal<PersistedReceipt[]>([]);
  const [epicProposals, setEpicProposals] = createSignal<Record<string, EpicProposal>>({});
  const clarificationOrigins = new Set<string>();
  const assistantTicketID = () => {
    const target = chatTarget();
    return target.kind === "ticket" ? target.ticketID : undefined;
  };
  const assistantSpace = (): NonTicketConversationSpace => {
    const target = chatTarget();
    return target.kind === "coding" && (target.space === "system" || target.space === "agents")
      ? target.space
      : "project";
  };
  const [ideNavigation, setIDENavigation] = createSignal<ActivityNavigationRequest>();
  const [codingWriter, setCodingWriter] = createSignal<{
    changeID: string;
    view: WriterView | undefined;
  }>();
  const [pendingInterviewAnswer, setPendingInterviewAnswer] =
    createSignal<PendingInterviewAnswerState>();
  const [detail, setDetail] = createSignal<TicketDetail>();
  const [changes, setChanges] = createSignal<Change[]>([]);
  const [attempts, setAttempts] = createSignal<RuntimeAttempt[]>([]);
  const [appPreviews, setAppPreviews] = createSignal<AppPreview[]>([]);
  const [lifecycleProjectID, setLifecycleProjectID] = createSignal<string>();
  const [delivery, setDelivery] = createSignal<DeliveryView>();
  const [syncError, setSyncError] = createSignal("");
  const ticketDrafts = new Map<string, TicketDraft>();
  const personalDrafts = new Map<string, PersonalTicketDraft>();
  const [projectSearchQuery, setProjectSearchQuery] = createSignal("");
  const [boardHistoryOpen, setBoardHistoryOpen] = createSignal(false);
  const [correctionTarget, setCorrectionTarget] = createSignal<string>();
  const [implementationPreparation, setImplementationPreparation] =
    createSignal<ImplementationPreparation>();

  return {
    selectedProjectID,
    setSelectedProjectID,
    selectedTicketID,
    setSelectedTicketID,
    chatTarget,
    setChatTarget,
    chatHistory,
    setChatHistory,
    completedReceipts,
    setCompletedReceipts,
    epicProposals,
    setEpicProposals,
    clarificationOrigins,
    assistantTicketID,
    assistantSpace,
    ideNavigation,
    setIDENavigation,
    codingWriter,
    setCodingWriter,
    pendingInterviewAnswer,
    setPendingInterviewAnswer,
    detail,
    setDetail,
    changes,
    setChanges,
    attempts,
    setAttempts,
    appPreviews,
    setAppPreviews,
    lifecycleProjectID,
    setLifecycleProjectID,
    delivery,
    setDelivery,
    syncError,
    setSyncError,
    ticketDrafts,
    personalDrafts,
    projectSearchQuery,
    setProjectSearchQuery,
    boardHistoryOpen,
    setBoardHistoryOpen,
    correctionTarget,
    setCorrectionTarget,
    implementationPreparation,
    setImplementationPreparation,
  };
}

export function createKabiroProjectPermissions(
  systemManager: () => boolean,
  memberships: ReturnType<typeof createProjectPlanning>["memberships"],
  selectedProjectID: SourceAccessor<string | undefined>,
) {
  const hasProjectPermission = (
    projectID: string | undefined,
    predicate: (member: { projectId: string; role: string; manageProject: boolean }) => boolean,
  ) =>
    systemManager() ||
    Boolean(
      projectID &&
        memberships.data()?.some((member) => member.projectId === projectID && predicate(member)),
    );
  return {
    canManageProject: () =>
      hasProjectPermission(selectedProjectID(), (member) => member.manageProject),
    canDevelopProject: () =>
      hasProjectPermission(selectedProjectID(), (member) => member.role === "developer"),
    canManageSettingsProject: (projectID: string | undefined) =>
      hasProjectPermission(projectID, (member) => member.manageProject),
  };
}

interface KabiroWorkspaceControllerSignals {
  selectedProjectID: SourceAccessor<string | undefined>;
  setSelectedProjectID: Setter<string | undefined>;
  selectedTicketID: SourceAccessor<string | undefined>;
  setSelectedTicketID: Setter<string | undefined>;
  assistantTicketID: () => string | undefined;
  assistantSpace: () => NonTicketConversationSpace;
  setChatTarget: Setter<ChatTarget>;
  setChatHistory: Setter<ChatTarget[]>;
  detail: Accessor<TicketDetail | undefined>;
  setDetail: Setter<TicketDetail | undefined>;
  setDelivery: Setter<DeliveryView | undefined>;
  setChanges: Setter<Change[]>;
  setAttempts: Setter<RuntimeAttempt[]>;
  setAppPreviews: Setter<AppPreview[]>;
  setLifecycleProjectID: Setter<string | undefined>;
  epicProposals: SourceAccessor<Record<string, EpicProposal>>;
  setSyncError: Setter<string>;
  setError: Setter<string>;
}

export interface KabiroWorkspaceControllersDependencies {
  userID: string;
  systemManager: boolean;
  navigation: KabiroNavigation | undefined;
  planning: ReturnType<typeof createProjectPlanning>;
  workspaces: ReturnType<typeof createWorkspaceState>;
  board: ReturnType<typeof createBoardProjection>;
  windowState: ReturnType<typeof createKabiroWindowState>;
  agentState: ReturnType<typeof createKabiroAgentState>;
  presentation: ReturnType<typeof createAssistantPresentation>;
  conversationSelection: ReturnType<typeof createConversationSelection>;
  conversationState: ReturnType<typeof createConversationState>;
  projectSetup: ReturnType<typeof createProjectSetupInteraction> | undefined;
  setupVisible: () => boolean;
  canDevelopProject: () => boolean;
  mutate: DesktopMutation;
  lifecycle: ReturnType<typeof createDesktopLifecycleGuard>;
  signals: KabiroWorkspaceControllerSignals;
}

export function createKabiroWorkspaceControllers(
  dependencies: KabiroWorkspaceControllersDependencies,
) {
  const {
    userID,
    systemManager,
    navigation,
    planning,
    workspaces,
    board,
    windowState,
    agentState,
    presentation,
    conversationSelection,
    conversationState,
    projectSetup,
    setupVisible,
    canDevelopProject,
    mutate,
    lifecycle,
    signals,
  } = dependencies;

  // Late-bound hook registry avoids temporal-dead-zone forward closures between
  // workspaceActions and the downstream knowledge/reads/inbox/urlSync controllers.
  const hooks: {
    knowledge?: ReturnType<typeof createKnowledgeState>;
    reads?: ReturnType<typeof createDesktopReads>;
    inboxState?: ReturnType<typeof createKabiroInboxState>;
    urlSync?: ReturnType<typeof createKabiroUrlSync>;
  } = {};
  const requireHook = <K extends keyof typeof hooks>(name: K): NonNullable<(typeof hooks)[K]> => {
    const bound = hooks[name];
    if (!bound) throw new Error(`Desktop controller hook "${name}" accessed before wiring`);
    return bound;
  };

  const workspaceActions = createKabiroWorkspaceActions({
    workspaces,
    workspaceTabs: workspaces.tabs,
    activeWorkspaceTab: windowState.activeWorkspaceTab,
    workspaceVisible: windowState.workspaceVisible,
    setWorkspaceVisible: windowState.setWorkspaceVisible,
    setWorkspaceFocusTarget: windowState.setWorkspaceFocusTarget,
    setRuntimeSplit: windowState.setRuntimeSplit,
    setTicketArtifactMode: windowState.setTicketArtifactMode,
    dockChatIfExpanded: windowState.dockChatIfExpanded,
    setNarrowSplitPane: windowState.setNarrowSplitPane,
    captureWorkspaceOpener: windowState.captureWorkspaceOpener,
    captureReopenOpener: windowState.captureReopenOpener,
    closeMenus: windowState.closeMenus,
    projectSetup,
    setupVisible,
    selectedProject: board.selectedProject,
    selectedProjectID: signals.selectedProjectID,
    setSelectedProjectID: signals.setSelectedProjectID,
    selectedTicketID: signals.selectedTicketID,
    setSelectedTicketID: signals.setSelectedTicketID,
    assistantTicketID: signals.assistantTicketID,
    setChatTarget: signals.setChatTarget,
    setChatHistory: signals.setChatHistory,
    setDetail: signals.setDetail,
    setDelivery: signals.setDelivery,
    setConversation: conversationState.replace,
    resetAgentView: agentState.resetAgentView,
    resetKnowledge: () => requireHook("knowledge").reset(),
    epicProposals: signals.epicProposals,
    ticketList: board.ticketList,
    setSyncError: signals.setSyncError,
    bumpTicketReadGeneration: () => lifecycle.bumpTicketReadGeneration(),
    clearInboxNavigation: (resetQueue) => requireHook("inboxState").clearNavigation(resetQueue),
    setInboxFeedbackID: (value) => requireHook("inboxState").setInboxFeedbackID(value),
    refreshTicketDetail: (ticketID) => requireHook("reads").refreshTicketDetail(ticketID),
    refreshConversation: (projectID, ticketID) =>
      requireHook("reads").refreshConversation(projectID, ticketID),
    publishWorkspaceLocation: (tab) => requireHook("urlSync").publishWorkspaceLocation(tab),
    publishLocation: (destination, replace) =>
      requireHook("urlSync").publishLocation(destination, replace),
  });

  const knowledge = createKnowledgeState({
    projectID: signals.selectedProjectID,
    canDevelop: canDevelopProject,
    tabs: workspaces.tabs,
    openTab: workspaceActions.openWorkspaceTab,
    mutate,
    onError: signals.setError,
  });
  hooks.knowledge = knowledge;

  const reads = createDesktopReads({
    selectedProjectID: signals.selectedProjectID,
    conversation: conversationState.current,
    setChanges: signals.setChanges,
    setAttempts: signals.setAttempts,
    setAppPreviews: signals.setAppPreviews,
    workspaces,
    setLifecycleProjectID: signals.setLifecycleProjectID,
    detail: signals.detail,
    selectedTicketID: signals.selectedTicketID,
    selectedChange: presentation.selectedChange,
    threadChange: presentation.threadChange,
    agentOpen: windowState.agentOpen,
    agentReadFence: agentState.agentReadFence,
    publishAgentView: agentState.publishAgentView,
    setDelivery: signals.setDelivery,
    resetAgentView: agentState.resetAgentView,
    setSyncError: signals.setSyncError,
    assistantTicketID: signals.assistantTicketID,
    assistantSpace: signals.assistantSpace,
    workspaceTabs: workspaces.tabs,
    refreshKnowledge: knowledge.refresh,
    agentActivityRevision: agentState.agentActivityRevision,
    setAgent: agentState.setAgent,
    get ticketReadGeneration() {
      return lifecycle.ticketReadGeneration;
    },
    set ticketReadGeneration(value) {
      lifecycle.ticketReadGeneration = value;
    },
    get workspaceDisposed() {
      return lifecycle.disposed;
    },
    set workspaceDisposed(value) {
      lifecycle.disposed = value;
    },
    setDetail: signals.setDetail,
    conversationReadFence: conversationState,
    assistantKey: conversationSelection.key,
    selectedConversation: conversationSelection.selected,
    setConversation: conversationState.replace,
    acknowledgeConversation: agentState.acknowledgeConversation,
    setError: signals.setError,
    publishConversation: conversationState.publish,
  });
  hooks.reads = reads;

  const inboxState = createKabiroInboxState({
    selectedProjectID: signals.selectedProjectID,
    narrowViewport: windowState.narrowViewport,
    setChatDock: windowState.setChatDock,
    setChatTarget: signals.setChatTarget,
    setConversationSelections: conversationSelection.setSelections,
    setWorkspaceFocusTarget: windowState.setWorkspaceFocusTarget,
    setError: signals.setError,
    openWorkspaceTab: workspaceActions.openWorkspaceTab,
    openBoard: workspaceActions.openBoard,
    selectProject: workspaceActions.selectProject,
    selectTicket: workspaceActions.selectTicket,
    refreshConversation: reads.refreshConversation,
    refreshTicketDetail: reads.refreshTicketDetail,
  });
  hooks.inboxState = inboxState;

  const urlSync = createKabiroUrlSync({
    userID,
    systemManager,
    navigation,
    projects: planning.projects,
    projectWorkspaces: workspaces.states,
    selectedProjectID: signals.selectedProjectID,
    setSelectedProjectID: signals.setSelectedProjectID,
    selectedTicketID: signals.selectedTicketID,
    setSelectedTicketID: signals.setSelectedTicketID,
    detail: signals.detail,
    setDetail: signals.setDetail,
    setConversation: conversationState.replace,
    setChanges: signals.setChanges,
    setAttempts: signals.setAttempts,
    setAppPreviews: signals.setAppPreviews,
    setDelivery: signals.setDelivery,
    resetAgentView: agentState.resetAgentView,
    invalidateConversation: () => conversationState.invalidate(),
    bumpTicketReadGeneration: () => lifecycle.bumpTicketReadGeneration(),
    setWorkspaceVisible: windowState.setWorkspaceVisible,
    activeWorkspaceTab: windowState.activeWorkspaceTab,
    workspaceView: windowState.workspaceView,
    openWorkspaceTab: workspaceActions.openWorkspaceTab,
    updateWorkspaceTab: workspaces.update,
    discardUnavailableTicket: workspaceActions.discardUnavailableTicket,
    selectProject: workspaceActions.selectProject,
    selectTicket: workspaceActions.selectTicket,
    returnToInbox: inboxState.returnToInbox,
    refreshTicketDetail: reads.refreshTicketDetail,
    refreshConversation: reads.refreshConversation,
    projectSetup,
    knowledge,
  });
  hooks.urlSync = urlSync;

  return {
    workspaceActions,
    knowledge,
    reads,
    inboxState,
    urlSync,
  };
}

export interface KabiroInboxStateDependencies {
  selectedProjectID: SourceAccessor<string | undefined>;
  narrowViewport: Accessor<boolean>;
  setChatDock: Setter<ChatDock>;
  setChatTarget: Setter<ChatTarget>;
  setConversationSelections: Setter<Record<string, string>>;
  setWorkspaceFocusTarget: Setter<string | undefined>;
  setError: Setter<string>;
  openWorkspaceTab: (tab: WorkspaceTab, publish?: boolean) => void;
  openBoard: () => void;
  selectProject: (projectID: string, fromInbox?: boolean, publish?: boolean) => void;
  selectTicket: (ticketID: string, fromInbox?: boolean, read?: boolean, publish?: boolean) => void;
  refreshConversation: (projectID?: string, ticketID?: string) => Promise<unknown>;
  refreshTicketDetail: (ticketID?: string) => Promise<unknown>;
}

export function createKabiroInboxState(dependencies: KabiroInboxStateDependencies) {
  const inbox = createInboxClient();
  const [inboxPosition, setInboxPosition] = createSignal(initialInboxPosition());
  const [inboxRestoreKey, setInboxRestoreKey] = createSignal(0);
  const [inboxQueue, setInboxQueue] = createSignal<InboxQueue>();
  const [inboxSourceOpening, setInboxSourceOpening] = createSignal(false);
  const [inboxFeedbackID, setInboxFeedbackID] = createSignal<string>();
  let inboxNavigation: AbortController | undefined;
  onCleanup(() => inboxNavigation?.abort());

  function clearNavigation(resetQueue = true) {
    inboxNavigation?.abort();
    if (resetQueue) {
      setInboxQueue(undefined);
      setInboxSourceOpening(false);
    }
  }

  function returnToInbox(publish = true) {
    clearNavigation(true);
    setInboxRestoreKey((key) => key + 1);
    if (dependencies.narrowViewport()) dependencies.setChatDock("closed");
    dependencies.openWorkspaceTab(
      { id: "inbox", view: "inbox", label: t("common.inbox") },
      publish,
    );
  }

  const nextInboxItem = () => {
    const queue = inboxQueue();
    return queue ? nextInboxQueueItem(queue, inbox.view()?.items ?? []) : undefined;
  };

  function inboxSourceSelector(item: InboxItem): string {
    if (item.target === "inputs") return `#input-event-${item.targetId}`;
    if (item.target === "coding" && item.targetId)
      return `#coding-message-${CSS.escape(item.targetId)}`;
    if (item.target === "conversation" && item.targetId)
      return `#conversation-entry-${item.targetId}`;
    return ".agent-panel";
  }

  async function ensureInboxProjectSelected(item: InboxItem): Promise<boolean> {
    if (dependencies.selectedProjectID() === item.projectId) return true;
    dependencies.selectProject(item.projectId, true, false);
    const switching = new AbortController();
    inboxNavigation = switching;
    // Solid 2 event handlers read the pre-write snapshot until the switch settles.
    // Otherwise the Ticket tab can be added to the previous Project's workspace.
    await new Promise<void>((resolve) => onSettled(resolve));
    return !switching.signal.aborted && dependencies.selectedProjectID() === item.projectId;
  }

  function openInboxTargetTab(item: InboxItem, conversationTarget: boolean) {
    if (item.target === "inputs") {
      dependencies.openWorkspaceTab({
        id: `inbox-inputs:${item.projectId}:${item.targetId}`,
        view: "settings",
        label: t("desktop.inputs"),
        settingsProject: { id: item.projectId, name: item.projectName },
        settingsSelection: { scope: "project", category: "monitoring" },
      });
    } else if (item.ticketId && !conversationTarget) {
      dependencies.selectTicket(item.ticketId, true, true, true);
    } else if (!item.ticketId) {
      dependencies.openBoard();
      dependencies.setChatDock("docked");
    }
  }

  function openInboxConversationPane(item: InboxItem) {
    dependencies.setChatTarget(
      item.ticketId ? { kind: "ticket", ticketID: item.ticketId } : { kind: "orchestrator" },
    );
    dependencies.setConversationSelections((previous) => ({
      ...previous,
      [`${item.projectId}:${item.ticketId ?? "none"}`]: item.contextId ?? "original",
    }));
    dependencies.setChatDock("docked");
  }

  async function refreshAndRevealInboxSource(
    item: InboxItem,
    conversationTarget: boolean,
    navigation: AbortController,
  ) {
    if (conversationTarget) openInboxConversationPane(item);
    await new Promise<void>((resolve) => onSettled(resolve));
    if (navigation.signal.aborted || dependencies.selectedProjectID() !== item.projectId) return;
    if (conversationTarget) {
      await dependencies.refreshConversation(item.projectId, item.ticketId ?? undefined);
    } else if (item.target === "review") {
      setInboxFeedbackID(item.targetId ?? undefined);
    }
    if (item.ticketId && item.target !== "inputs") {
      await dependencies.refreshTicketDetail(item.ticketId);
    }
    if (navigation.signal.aborted) return;
    // Inbox navigation owns focus, including sources in the Assistant.
    // A late document mount must not steal it back into the workspace.
    dependencies.setWorkspaceFocusTarget(undefined);
    await new Promise<void>((resolve) => onSettled(resolve));
    if (navigation.signal.aborted) return;
    await revealInboxSource(inboxSourceSelector(item), navigation.signal);
    if (item.unread) await inbox.mark(item, "read");
  }

  async function openInboxItem(item: InboxItem) {
    inboxNavigation?.abort();
    const conversationTarget = item.target === "conversation" || item.target === "coding";
    if (dependencies.narrowViewport() && !conversationTarget) dependencies.setChatDock("closed");
    if (!(await ensureInboxProjectSelected(item))) return;
    openInboxTargetTab(item, conversationTarget);
    const navigation = new AbortController();
    inboxNavigation = navigation;
    try {
      await refreshAndRevealInboxSource(item, conversationTarget, navigation);
    } catch (cause) {
      if (!navigation.signal.aborted)
        dependencies.setError(
          cause instanceof Error
            ? plainErrorMessage(cause.message)
            : t("desktop.errInboxSourceCouldNotOpen"),
        );
    }
  }

  async function startInboxItem(item: InboxItem, ids?: readonly string[]) {
    if (inboxSourceOpening()) return;
    const previous = inboxQueue();
    const queue: InboxQueue = {
      ids: ids ?? previous?.ids ?? [item.id],
      current: item,
      section: ids ? inboxPosition().section : (previous?.section ?? inboxPosition().section),
      project: ids ? inboxPosition().project : (previous?.project ?? inboxPosition().project),
    };
    setInboxQueue(queue);
    setInboxSourceOpening(true);
    setInboxPosition((position) => ({
      ...position,
      selectedId: item.id,
      index: queue.ids.indexOf(item.id),
    }));
    try {
      await openInboxItem(item);
    } finally {
      if (inboxQueue() === queue) setInboxSourceOpening(false);
    }
  }

  return {
    inbox,
    inboxPosition,
    setInboxPosition,
    inboxRestoreKey,
    inboxFeedbackID,
    setInboxFeedbackID,
    clearNavigation,
    returnToInbox,
    nextInboxItem,
    startInboxItem,
  };
}
