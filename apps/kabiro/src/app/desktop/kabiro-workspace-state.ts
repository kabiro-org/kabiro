import type { Setter, SourceAccessor } from "solid-js";
import { createSignal, onCleanup, onSettled } from "solid-js";
import type { EpicProposal, NonTicketConversationSpace } from "#domain/conversation";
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
import type { PlanningClient } from "../realtime/planning-state";
import type { createAssistantPresentation } from "./assistant-presentation";
import type { createBoardProjection } from "./board-projection";
import type { DesktopMutation, TicketDetail } from "./contracts";
import type { createConversationState } from "./conversation-state";
import type { ChatTarget } from "./desktop-space-state";
import type { createKabiroAgentState, ImplementationPreparation } from "./kabiro-agent-state";
import type { createKabiroStudioState } from "./kabiro-desktop-persistence";
import { createKabiroUrlSync } from "./kabiro-url-sync";
import type { createKabiroWindowState, DesktopLifecycleGuard } from "./kabiro-window-state";
import { createKabiroWorkspaceActions } from "./kabiro-workspace-actions";
import type { PendingInterviewAnswerState } from "./kabiro-workspace-commands";
import { createDesktopReads } from "./reads";

export interface CrossProjectChatReturn {
  readonly projectID: string;
  readonly projectName: string;
  readonly target: ChatTarget;
}

export function createKabiroWorkspaceSignals() {
  const [selectedProjectID, setSelectedProjectID] = createSignal<string>();
  const [selectedTicketID, setSelectedTicketID] = createSignal<string>();
  const [chatTarget, setChatTarget] = createSignal<ChatTarget>({ kind: "orchestrator" });
  const [chatHistory, setChatHistory] = createSignal<ChatTarget[]>([]);
  const [crossProjectReturn, setCrossProjectReturn] = createSignal<
    CrossProjectChatReturn | undefined
  >(undefined);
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
    crossProjectReturn,
    setCrossProjectReturn,
    completedReceipts,
    setCompletedReceipts,
    epicProposals,
    setEpicProposals,
    clarificationOrigins,
    assistantTicketID,
    assistantSpace,
    ideNavigation,
    setIDENavigation,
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

type DesktopSignals = ReturnType<typeof createKabiroWorkspaceSignals>;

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

type DesktopPermissions = ReturnType<typeof createKabiroProjectPermissions>;

export interface DesktopCore {
  readonly userID: string;
  readonly systemManager: boolean;
  readonly navigation: KabiroNavigation | undefined;
  readonly planningStore: PlanningClient;
  readonly planning: ReturnType<typeof createProjectPlanning>;
  readonly workspaces: ReturnType<typeof createWorkspaceState>;
  readonly signals: DesktopSignals;
  readonly permissions: DesktopPermissions;
  readonly board: ReturnType<typeof createBoardProjection>;
  readonly windowState: ReturnType<typeof createKabiroWindowState>;
  readonly studio: ReturnType<typeof createKabiroStudioState>;
  readonly conversationSelection: ReturnType<typeof createConversationSelection>;
  readonly conversationState: ReturnType<typeof createConversationState>;
  readonly projectSetup: ReturnType<typeof createProjectSetupInteraction> | undefined;
  readonly setupVisible: () => boolean;
  readonly lifecycle: DesktopLifecycleGuard;
  readonly error: SourceAccessor<string>;
  readonly setError: Setter<string>;
  readonly pending: () => boolean;
  readonly mutate: DesktopMutation;
  readonly assistantContextLoading: () => boolean;
  readonly assistantPending: () => boolean;
}

export function createKabiroWorkspaceControllers(
  core: DesktopCore,
  agentState: ReturnType<typeof createKabiroAgentState>,
  presentation: ReturnType<typeof createAssistantPresentation>,
) {
  const knowledge = createKnowledgeState({
    projectID: core.signals.selectedProjectID,
    canDevelop: core.permissions.canDevelopProject,
    tabs: core.workspaces.tabs,
    openTab: (tab, publish) => workspaceActions.openWorkspaceTab(tab, publish),
    mutate: core.mutate,
    onError: core.setError,
  });

  const reads = createDesktopReads({
    core,
    agentState,
    presentation,
    refreshKnowledge: knowledge.refresh,
  });

  const inboxState = createKabiroInboxState({
    core,
    reads,
    openWorkspaceTab: (tab, publish) => workspaceActions.openWorkspaceTab(tab, publish),
    openBoard: () => workspaceActions.openBoard(),
    selectProject: (projectID, fromInbox, publish) =>
      workspaceActions.selectProject(projectID, fromInbox, publish),
    selectTicket: (ticketID, fromInbox, read, publish) =>
      workspaceActions.selectTicket(ticketID, fromInbox, read, publish),
  });

  const urlSync = createKabiroUrlSync({
    core,
    agentState,
    knowledge,
    reads,
    returnToInbox: inboxState.returnToInbox,
    openWorkspaceTab: (tab, publish) => workspaceActions.openWorkspaceTab(tab, publish),
    discardUnavailableTicket: (ticketID) => workspaceActions.discardUnavailableTicket(ticketID),
    selectProject: (projectID, fromInbox, publish) =>
      workspaceActions.selectProject(projectID, fromInbox, publish),
    selectTicket: (ticketID, fromInbox, read, publish) =>
      workspaceActions.selectTicket(ticketID, fromInbox, read, publish),
  });

  const workspaceActions = createKabiroWorkspaceActions({
    core,
    agentState,
    resetKnowledge: knowledge.reset,
    clearInboxNavigation: inboxState.clearNavigation,
    setInboxFeedbackID: inboxState.setInboxFeedbackID,
    refreshTicketDetail: reads.refreshTicketDetail,
    refreshConversation: reads.refreshConversation,
    publishWorkspaceLocation: urlSync.publishWorkspaceLocation,
    publishLocation: urlSync.publishLocation,
  });

  return {
    workspaceActions,
    knowledge,
    reads,
    inboxState,
    urlSync,
  };
}

export type DesktopControllers = ReturnType<typeof createKabiroWorkspaceControllers>;

export interface KabiroInboxStateDependencies {
  core: Pick<DesktopCore, "signals" | "windowState" | "conversationSelection" | "setError">;
  reads: Pick<ReturnType<typeof createDesktopReads>, "refreshConversation" | "refreshTicketDetail">;
  openWorkspaceTab: (tab: WorkspaceTab, publish?: boolean) => void;
  openBoard: () => void;
  selectProject: (projectID: string, fromInbox?: boolean, publish?: boolean) => void;
  selectTicket: (ticketID: string, fromInbox?: boolean, read?: boolean, publish?: boolean) => void;
}

function createKabiroInboxState(dependencies: KabiroInboxStateDependencies) {
  const { signals, windowState, conversationSelection, setError } = dependencies.core;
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
    if (windowState.narrowViewport()) windowState.closeChat();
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
    if (signals.selectedProjectID() === item.projectId) return true;
    dependencies.selectProject(item.projectId, true, false);
    const switching = new AbortController();
    inboxNavigation = switching;
    // Solid 2 event handlers read the pre-write snapshot until the switch settles.
    // Otherwise the Ticket tab can be added to the previous Project's workspace.
    await new Promise<void>((resolve) => onSettled(resolve));
    return !switching.signal.aborted && signals.selectedProjectID() === item.projectId;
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
      windowState.dockChat();
    }
  }

  function openInboxConversationPane(item: InboxItem) {
    signals.setChatTarget(
      item.ticketId ? { kind: "ticket", ticketID: item.ticketId } : { kind: "orchestrator" },
    );
    conversationSelection.setSelections((previous) => ({
      ...previous,
      [`${item.projectId}:${item.ticketId ?? "none"}`]: item.contextId ?? "original",
    }));
    windowState.dockChat();
  }

  async function refreshAndRevealInboxSource(
    item: InboxItem,
    conversationTarget: boolean,
    navigation: AbortController,
  ) {
    if (conversationTarget) openInboxConversationPane(item);
    await new Promise<void>((resolve) => onSettled(resolve));
    if (navigation.signal.aborted || signals.selectedProjectID() !== item.projectId) return;
    if (conversationTarget) {
      await dependencies.reads.refreshConversation(item.projectId, item.ticketId ?? undefined);
    } else if (item.target === "review") {
      setInboxFeedbackID(item.targetId ?? undefined);
    }
    if (item.ticketId && item.target !== "inputs") {
      await dependencies.reads.refreshTicketDetail(item.ticketId);
    }
    if (navigation.signal.aborted) return;
    // Inbox navigation owns focus, including sources in the Assistant.
    // A late document mount must not steal it back into the workspace.
    windowState.setWorkspaceFocusTarget(undefined);
    await new Promise<void>((resolve) => onSettled(resolve));
    if (navigation.signal.aborted) return;
    await revealInboxSource(inboxSourceSelector(item), navigation.signal);
    if (item.unread) await inbox.mark(item, "read");
  }

  async function openInboxItem(item: InboxItem) {
    inboxNavigation?.abort();
    const conversationTarget = item.target === "conversation" || item.target === "coding";
    if (windowState.narrowViewport() && !conversationTarget) windowState.closeChat();
    if (!(await ensureInboxProjectSelected(item))) return;
    openInboxTargetTab(item, conversationTarget);
    const navigation = new AbortController();
    inboxNavigation = navigation;
    try {
      await refreshAndRevealInboxSource(item, conversationTarget, navigation);
    } catch (cause) {
      if (!navigation.signal.aborted)
        setError(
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
