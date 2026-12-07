import { createEffect, createSignal, onCleanup, untrack } from "solid-js";
import type { NonTicketConversationSpace, StudioFocus } from "#domain/conversation/conversation";
import { type EpicProposal, epicProposalInput } from "#domain/conversation/epic-proposal";
import {
  type KabiroZeroContext,
  type KabiroZeroSchema,
  zeroMutators,
  zeroQueries,
  zeroSchema,
  zeroSchemaVersion,
} from "#zero-schema";
import { useZero, useZeroQuery, ZeroProvider } from "#zero-solid";
import type { Session } from "./access/contracts";
import type { UserProfileSnapshot } from "./access/profile-settings";
import type { WriterView } from "./agent/contracts";
import type { Bootstrap } from "./bootstrap/contracts";
import type { Change, PersonalTicketDraft, TicketDraft } from "./change/contracts";
import type { DeliveryView } from "./delivery/contracts";
import { createAssistantPresentation } from "./desktop/assistant-presentation";
import { createBoardProjection } from "./desktop/board-projection";
import { createCodingCommands } from "./desktop/coding-commands";
import { createDesktopCommandState } from "./desktop/command-state";
import type { KabiroDesktopProps, TicketDetail } from "./desktop/contracts";
import { createConversationCommands } from "./desktop/conversation-commands";
import { createConversationState } from "./desktop/conversation-state";
import {
  createKabiroAgentState,
  type ImplementationPreparation,
} from "./desktop/kabiro-agent-state";
import { KabiroDesktopShell } from "./desktop/kabiro-desktop-shell";
import { createKabiroInboxState } from "./desktop/kabiro-inbox-state";
import { createKabiroUrlSync } from "./desktop/kabiro-url-sync";
import { createKabiroViewModels } from "./desktop/kabiro-view-models";
import { commitZeroMutation, createKabiroWindowState } from "./desktop/kabiro-window-state";
import { createKabiroWorkspaceActions } from "./desktop/kabiro-workspace-actions";
import { createProjectCommands } from "./desktop/project-commands";
import { createDesktopReads } from "./desktop/reads";
import { createRuntimeNavigation } from "./desktop/runtime-navigation";
import { createTicketCommands } from "./desktop/ticket-commands";
import { createDesktopLifecycleGuard } from "./desktop/window-state-machine";
import type { ActivityNavigationRequest } from "./ide-messages";
import { repositoryBrowserURL } from "./knowledge/source-link";
import { createKnowledgeState } from "./knowledge/state";
import { useKabiroNavigation } from "./navigation/router";
import type { PersistedReceipt } from "./preferences/contracts";
import { createConversationSelection } from "./project-agent/selection";
import { createProjectPlanning } from "./projects/planning";
import type { AppPreview, RuntimeAttempt } from "./runtime/contracts";
import { getModelAvailability } from "./server-functions/bootstrap";
import { getDesktopState, saveDesktopState } from "./server-functions/desktop";
import { serverCall } from "./server-functions/result";
import { startPersonalWorkspace } from "./server-functions/runtime";
import { createProjectSetupInteraction } from "./setup/panel";
import { isActiveTurnState } from "./tickets/client";
import { createWorkspaceState } from "./workspace/state";
import { KabiroReadProvider } from "./zero/reads";

export function AuthenticatedKabiro(props: Bootstrap & { session: Session }) {
  return (
    <ZeroProvider
      identity={{ userId: props.session.user.id, schemaVersion: zeroSchemaVersion }}
      storageKey={props.planningCacheScope}
      cacheURL={props.zeroCacheURL}
      schema={zeroSchema}
      mutators={zeroMutators}
      context={{
        userId: props.session.user.id,
        systemManager: props.session.systemManager,
      }}
    >
      <KabiroReadProvider>
        <KabiroWorkspace
          session={props.session}
          uiPreference={props.uiPreference}
          modelRelayConfigured={props.modelRelayConfigured}
          forgeOrigins={props.forgeOrigins}
        />
      </KabiroReadProvider>
    </ZeroProvider>
  );
}

function KabiroWorkspace(props: KabiroDesktopProps) {
  // Session-bound recovery identities are fixed for this authenticated desktop.
  const initialSession = untrack(() => props.session);
  const userID = initialSession.user.id;
  const navigation = useKabiroNavigation();
  const [modelRelayConfigured, setModelRelayConfigured] = createSignal(
    untrack(() => props.modelRelayConfigured),
  );
  const zero = useZero<KabiroZeroSchema, undefined, KabiroZeroContext>();
  const [selectedProjectID, setSelectedProjectID] = createSignal<string>();
  const planning = createProjectPlanning(selectedProjectID);
  const workspaces = createWorkspaceState(selectedProjectID);

  const [selectedTicketID, setSelectedTicketID] = createSignal<string>();
  const [chatThreadTicketID, setChatThreadTicketID] = createSignal<string>();
  const [assistantSpace, setAssistantSpace] = createSignal<NonTicketConversationSpace>("project");
  const [activeStudioFocus, setActiveStudioFocus] = createSignal<StudioFocus | undefined>();
  const [studioWorkspaceID, setStudioWorkspaceID] = createSignal<string | undefined>();
  const [studioQueuedPrompt, setStudioQueuedPrompt] = createSignal<
    { text: string; mode: "build" | "plan"; focus?: StudioFocus | undefined } | undefined
  >();
  const [completedReceipts, setCompletedReceipts] = createSignal<PersistedReceipt[]>([]);
  const [userProfile, setUserProfile] = createSignal<UserProfileSnapshot>({
    id: userID,
    name: initialSession.user.name,
    email: initialSession.user.email,
    image: initialSession.user.image ?? null,
  });
  const [epicProposals, setEpicProposals] = createSignal<Record<string, EpicProposal>>({});
  const clarificationOrigins = new Set<string>();
  const assistantTicketID = () => chatThreadTicketID();
  const conversationSelection = createConversationSelection(
    userID,
    selectedProjectID,
    assistantTicketID,
    assistantSpace,
  );
  const assistantContextLoading = () =>
    Boolean(
      selectedProjectID() && conversationSelection.readyKey() !== conversationSelection.key(),
    );
  const [ideNavigation, setIDENavigation] = createSignal<ActivityNavigationRequest>();
  const [codingWriter, setCodingWriter] = createSignal<{
    changeID: string;
    view: WriterView | undefined;
  }>();
  const [pendingInterviewAnswer, setPendingInterviewAnswer] = createSignal<{
    key: string;
    questionID: string;
    text: string;
  }>();
  const [detail, setDetail] = createSignal<TicketDetail>();
  const [changes, setChanges] = createSignal<Change[]>([]);
  const [attempts, setAttempts] = createSignal<RuntimeAttempt[]>([]);
  const [appPreviews, setAppPreviews] = createSignal<AppPreview[]>([]);
  const [lifecycleProjectID, setLifecycleProjectID] = createSignal<string>();
  const [delivery, setDelivery] = createSignal<DeliveryView>();
  const contextKey = () => `${selectedProjectID() ?? "none"}:${selectedTicketID() ?? "none"}`;
  const { error, setError, pendingContexts, mutate } = createDesktopCommandState(contextKey);
  const pending = () => (pendingContexts()[contextKey()] ?? 0) > 0;
  const [syncError, setSyncError] = createSignal("");
  const ticketDrafts = new Map<string, TicketDraft>();
  const personalDrafts = new Map<string, PersonalTicketDraft>();
  const personalDraftKey = () => `ticket-draft:${props.session.user.id}:${selectedProjectID()}`;
  const [projectSearchQuery, setProjectSearchQuery] = createSignal("");
  const [boardHistoryOpen, setBoardHistoryOpen] = createSignal(false);
  const [correctionTarget, setCorrectionTarget] = createSignal<string>();
  const [implementationPreparation, setImplementationPreparation] =
    createSignal<ImplementationPreparation>();

  const hasProjectPermission = (
    projectID: string | undefined,
    predicate: (member: { projectId: string; role: string; manageProject: boolean }) => boolean,
  ) =>
    props.session.systemManager ||
    Boolean(
      projectID &&
        planning.memberships
          .data()
          ?.some((member) => member.projectId === projectID && predicate(member)),
    );
  const canManageProject = () =>
    hasProjectPermission(selectedProjectID(), (member) => member.manageProject);
  const canDevelopProject = () =>
    hasProjectPermission(selectedProjectID(), (member) => member.role === "developer");
  const canManageSettingsProject = (projectID: string | undefined) =>
    hasProjectPermission(projectID, (member) => member.manageProject);

  const conversationState = createConversationState({
    projectID: selectedProjectID,
    ticketID: assistantTicketID,
    selection: conversationSelection,
    onEntry(entry) {
      const parsed = epicProposalInput.safeParse(entry.payload["epicProposal"]);
      if (parsed.success && !epicProposals()[entry.id])
        setEpicProposals((current) => ({ ...current, [entry.id]: parsed.data }));
    },
  });
  const assistantPending = () =>
    (pendingContexts()[conversationSelection.key()] ?? 0) > 0 ||
    isActiveTurnState(conversationState.current()?.turn?.state);

  const lifecycle = createDesktopLifecycleGuard();
  onCleanup(() => lifecycle.dispose());
  async function refreshModelAvailability() {
    const generation = lifecycle.beginModelAvailabilityRead();
    const value = await serverCall(getModelAvailability({ data: [] }));
    if (lifecycle.isCurrentModelAvailabilityRead(generation))
      setModelRelayConfigured(value.modelRelayConfigured);
  }

  const trashTickets = useZeroQuery(
    () => {
      const projectId = selectedProjectID();
      return projectId && workspaces.tabs().some((tab) => tab.view === "trash")
        ? zeroQueries.tickets.trash({ projectId, limit: planning.trashLimit() + 1 })
        : null;
    },
    { ttl: "none" },
  );

  const board = createBoardProjection({
    changes,
    dependencies: planning.dependencies,
    attempts,
    projects: planning.projects,
    selectedProjectID,
    projectSearchQuery,
    tickets: planning.tickets,
    ticketLimit: planning.ticketLimit,
    history: planning.history,
    historyLimit: planning.historyLimit,
    prerequisiteTickets: planning.prerequisiteTickets,
    foundTickets: planning.foundTickets,
    trashTickets,
    detail,
    epics: planning.epics,
    boardHistoryOpen,
  });

  const browserRepository = () =>
    repositoryBrowserURL(board.selectedProject()?.repositoryUrl ?? "", props.forgeOrigins);

  const windowState = createKabiroWindowState({
    currentWorkspaceState: workspaces.current,
    selectedProjectID,
    selectedProject: board.selectedProject,
    setProjectMenuOpen: planning.setProjectMenuOpen,
    canManageProject,
    defaultBackgroundKey: () => props.uiPreference.desktopBackgroundKey,
    zero,
    setError,
  });

  // Sync the Orchestrator's isolated space ("project" | "system" | "agents") with the active Studio.
  createEffect(
    () => [windowState.workspaceVisible(), windowState.workspaceView()] as const,
    ([visible, view]) => {
      const next: NonTicketConversationSpace =
        visible && view === "system"
          ? "system"
          : visible && view === "agents"
            ? "agents"
            : "project";
      if (assistantSpace() !== next) {
        setAssistantSpace(next);
        setActiveStudioFocus(undefined);
      }
    },
  );
  createEffect(
    () => selectedProjectID(),
    () => {
      setActiveStudioFocus(undefined);
      setStudioWorkspaceID(undefined);
      setStudioQueuedPrompt(undefined);
    },
  );

  // Speculative background compute pre-warm (zero AI inference) whenever a Developer enters System Studio, Agents Studio, or IDE!
  createEffect(
    () =>
      `${selectedProjectID() ?? ""}:${canDevelopProject() ? "1" : "0"}:${windowState.workspaceVisible() ? "1" : "0"}:${windowState.workspaceView() ?? ""}`,
    () => {
      const projectID = selectedProjectID();
      const canDev = canDevelopProject();
      const visible = windowState.workspaceVisible();
      const view = windowState.workspaceView();
      if (!projectID || !canDev || !visible) return;
      if (view !== "system" && view !== "agents" && view !== "ide") return;
      const controller = new AbortController();
      void serverCall(
        startPersonalWorkspace({ ...{ signal: controller.signal }, data: [projectID] }),
      )
        .then((res) => {
          if (!controller.signal.aborted && selectedProjectID() === projectID && res.workspaceId) {
            setStudioWorkspaceID(res.workspaceId);
          }
        })
        .catch(() => {
          /* Workspace pre-warm is best-effort; fallback stays smooth if runtime is unavailable */
        });
      return () => controller.abort();
    },
  );

  const projectSetup = initialSession.systemManager
    ? createProjectSetupInteraction(userID, () => {})
    : undefined;
  const setupVisible = () => projectSetup?.visible() === true;

  const agentState = createKabiroAgentState({
    initialUserID: userID,
    sessionUserID: () => props.session.user.id,
    selectedProjectID,
    selectedTicketID,
    assistantTicketID,
    selectedConversation: conversationSelection.selected,
    assistantKey: conversationSelection.key,
    detail,
    canDevelopProject,
    selectedChange: () => presentation.threadChange() ?? presentation.selectedChange(),
    selectedProject: board.selectedProject,
    ticketList: board.ticketList,
    changes,
    attempts,
    appPreviews,
    lifecycleProjectID,
    stagingRuntimeFor: board.stagingRuntimeFor,
    implementationPreparation,
    setImplementationPreparation,
    setCorrectionTarget,
    setError,
    activeWorkspaceTab: windowState.activeWorkspaceTab,
    workspaceView: windowState.workspaceView,
    ideNavigation,
    setIDENavigation,
    clarificationOrigins,
    setAgentOpen: windowState.setAgentOpen,
  });

  const presentation = createAssistantPresentation({
    selectedTicketID,
    changeFor: board.changeFor,
    observedAgentChangeID: agentState.observedAgentChangeID,
    implementationPreparation,
    selectedProjectID,
    assistantTicketID,
    detail,
    canDevelopProject,
    conversation: conversationState.current,
    correctionTarget,
    pendingInterviewAnswer,
    assistantKey: conversationSelection.key,
    assistantPending,
    agentOpen: windowState.agentOpen,
    agent: agentState.agent,
    codingWriter,
    agentCommandScope: agentState.agentCommandScope,
    messageDrafts: agentState.messageDrafts,
    userID,
    agentCommandIds: agentState.agentCommandIds,
  });

  const workspaceActions = createKabiroWorkspaceActions({
    workspaces,
    workspaceTabs: workspaces.tabs,
    activeWorkspaceTab: windowState.activeWorkspaceTab,
    workspaceVisible: windowState.workspaceVisible,
    setWorkspaceVisible: windowState.setWorkspaceVisible,
    setWorkspaceFocusTarget: windowState.setWorkspaceFocusTarget,
    setRuntimeSplit: windowState.setRuntimeSplit,
    setTicketArtifactMode: windowState.setTicketArtifactMode,
    setTicketChatOpen: windowState.setTicketChatOpen,
    setNarrowSplitPane: windowState.setNarrowSplitPane,
    captureWorkspaceOpener: windowState.captureWorkspaceOpener,
    captureReopenOpener: windowState.captureReopenOpener,
    closeMenus: windowState.closeMenus,
    projectSetup,
    setupVisible,
    selectedProject: board.selectedProject,
    selectedProjectID,
    setSelectedProjectID,
    selectedTicketID,
    setSelectedTicketID,
    assistantTicketID,
    setChatThreadTicketID,
    setDetail,
    setDelivery,
    setConversation: conversationState.replace,
    resetAgentView: agentState.resetAgentView,
    resetKnowledge: () => knowledge.reset(),
    epicProposals,
    ticketList: board.ticketList,
    setSyncError,
    bumpTicketReadGeneration: () => lifecycle.bumpTicketReadGeneration(),
    clearInboxNavigation: (resetQueue) => inboxState.clearNavigation(resetQueue),
    setInboxFeedbackID: (value) => inboxState.setInboxFeedbackID(value),
    refreshTicketDetail: (ticketID) => reads.refreshTicketDetail(ticketID),
    refreshConversation: (projectID, ticketID) => reads.refreshConversation(projectID, ticketID),
    publishWorkspaceLocation: (tab) => urlSync.publishWorkspaceLocation(tab),
    publishLocation: (destination, replace) => urlSync.publishLocation(destination, replace),
  });

  const knowledge = createKnowledgeState({
    projectID: selectedProjectID,
    canDevelop: canDevelopProject,
    tabs: workspaces.tabs,
    openTab: workspaceActions.openWorkspaceTab,
    mutate,
    onError: setError,
  });

  const reads = createDesktopReads({
    selectedProjectID,
    conversation: conversationState.current,
    setChanges,
    setAttempts,
    setAppPreviews,
    workspaces,
    setLifecycleProjectID,
    detail,
    selectedTicketID,
    selectedChange: presentation.selectedChange,
    threadChange: presentation.threadChange,
    agentOpen: windowState.agentOpen,
    agentReadFence: agentState.agentReadFence,
    publishAgentView: agentState.publishAgentView,
    setDelivery,
    resetAgentView: agentState.resetAgentView,
    setSyncError,
    assistantTicketID,
    assistantSpace,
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
    setDetail,
    conversationReadFence: conversationState,
    assistantKey: conversationSelection.key,
    selectedConversation: conversationSelection.selected,
    setConversation: conversationState.replace,
    acknowledgeConversation: agentState.acknowledgeConversation,
    setError,
    publishConversation: conversationState.publish,
  });

  const inboxState = createKabiroInboxState({
    selectedProjectID,
    narrowViewport: windowState.narrowViewport,
    setAgentOpen: windowState.setAgentOpen,
    setSecondaryPane: windowState.setSecondaryPane,
    setChatThreadTicketID,
    setConversationSelections: conversationSelection.setSelections,
    setWorkspaceFocusTarget: windowState.setWorkspaceFocusTarget,
    setError,
    openWorkspaceTab: workspaceActions.openWorkspaceTab,
    selectProject: workspaceActions.selectProject,
    selectTicket: workspaceActions.selectTicket,
    refreshConversation: reads.refreshConversation,
    refreshTicketDetail: reads.refreshTicketDetail,
  });

  const urlSync = createKabiroUrlSync({
    userID,
    systemManager: initialSession.systemManager,
    navigation,
    projects: planning.projects,
    projectWorkspaces: workspaces.states,
    selectedProjectID,
    setSelectedProjectID,
    selectedTicketID,
    setSelectedTicketID,
    detail,
    setDetail,
    setConversation: conversationState.replace,
    setChanges,
    setAttempts,
    setAppPreviews,
    setDelivery,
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

  const projectCommands = createProjectCommands({
    mutate,
    zero,
    selectedProjectID,
    commitZeroMutation,
    setSelectedEpicID: planning.setSelectedEpicID,
    error,
    detail,
    refreshTicketDetail: reads.refreshTicketDetail,
    personalDrafts,
    personalDraftKey,
    ticketDrafts,
    setSelectedTicketID,
    setDetail,
    openWorkspaceTab: workspaceActions.openWorkspaceTab,
    userID,
    workspaces,
    workspaceVisible: windowState.workspaceVisible,
    selectTicket: workspaceActions.selectTicket,
  });

  const ticketCommands = createTicketCommands({
    detail,
    latestRevision: presentation.latestRevision,
    mutate,
    agentCommandIds: agentState.agentCommandIds,
    acknowledgeCommand: agentState.acknowledgeCommand,
    refreshTicketDetail: reads.refreshTicketDetail,
    setAgentOpen: windowState.setAgentOpen,
    refreshConversation: reads.refreshConversation,
    canDevelopProject,
    selectedProjectID,
    setSelectedEpicID: planning.setSelectedEpicID,
    closeWorkspaceTab: workspaceActions.closeWorkspaceTab,
    selectTicket: workspaceActions.selectTicket,
    refreshServerState: reads.refreshServerState,
    selectedTicketID,
    setSelectedTicketID,
    setDetail,
    openWorkspaceTab: workspaceActions.openWorkspaceTab,
    ticketList: board.ticketList,
    selectedChange: presentation.selectedChange,
    implementationPreparation,
    setError,
    setImplementationPreparation,
    preparingImplementation: presentation.preparingImplementation,
    assistantTicketID,
    changeFor: board.changeFor,
    setCorrectionTarget,
    setDelivery,
    refreshLifecycleState: reads.refreshLifecycleState,
    delivery,
    agentCommandScope: agentState.agentCommandScope,
  });

  const codingCommands = createCodingCommands({
    assistantContextLoading,
    selectedChange: presentation.threadChange,
    assistantKey: conversationSelection.key,
    agentCommandScope: agentState.agentCommandScope,
    mutate,
    agentCommandIds: agentState.agentCommandIds,
    conversation: conversationState.current,
    acknowledgeCommand: agentState.acknowledgeCommand,
    codingWriterBlocked: presentation.codingWriterBlocked,
    setError,
    agent: agentState.agent,
    chosenCodingReasoning: agentState.chosenCodingReasoning,
    publishAgentView: agentState.publishAgentView,
    refreshLifecycleState: reads.refreshLifecycleState,
    delivery,
    retryReview: ticketCommands.retryReview,
    conversationMode: presentation.conversationMode,
    agentReadFence: agentState.agentReadFence,
    historicalCoding: presentation.historicalCoding,
    correctionTarget,
  });

  const conversationCommands = createConversationCommands({
    assistantContextLoading,
    assistantPending,
    canPromptBuild: presentation.canPromptBuild,
    promptAgent: codingCommands.promptAgent,
    selectedProjectID,
    assistantTicketID,
    assistantSpace,
    activeStudioFocus,
    setChatThreadTicketID,
    setSecondaryPane: windowState.setSecondaryPane,
    detail,
    setAgentOpen: windowState.setAgentOpen,
    pendingInterview: presentation.pendingInterview,
    clarificationOrigins,
    assistantKey: conversationSelection.key,
    selectedChange: presentation.threadChange,
    moveTicket: projectCommands.moveTicket,
    conversation: conversationState.current,
    agentCommandScope: agentState.agentCommandScope,
    publishProvisionalAnswer: conversationState.publishProvisional,
    publishProvisionalProgress: conversationState.publishProgress,
    clearProvisionalAnswer: conversationState.clearProvisional,
    activeStreamTurnId: conversationState.activeStreamTurnId,
    get workspaceDisposed() {
      return lifecycle.disposed;
    },
    set workspaceDisposed(value) {
      lifecycle.disposed = value;
    },
    acknowledgeCommand: agentState.acknowledgeCommand,
    mutate,
    publishConversation: conversationState.publish,
    agentCommandIds: agentState.agentCommandIds,
    trackConversationStream: conversationState.trackStream,
    refreshConversation: reads.refreshConversation,
    selectedTicketID,
    setSelectedTicketID,
    refreshTicketDetail: reads.refreshTicketDetail,
    setError,
    setPendingInterviewAnswer,
    pendingInterviewAnswer,
    onOpenView: (hint) => {
      switch (hint.target) {
        case "board":
          viewModels.topDockModel.openHome();
          break;
        case "ticket":
          if (hint.id) {
            setSelectedTicketID(hint.id);
            if (hint.split) windowState.setSecondaryPane("chat");
          }
          break;
        case "epic":
          if (hint.id) {
            viewModels.topDockModel.openHome();
            planning.setSelectedEpicID(hint.id);
          }
          break;
        case "wiki":
          viewModels.topDockModel.openWiki(Boolean(hint.split));
          break;
        case "ide":
          if (canDevelopProject()) viewModels.topDockModel.openIDE(Boolean(hint.split));
          break;
        case "preview":
          viewModels.topDockModel.openPreview(Boolean(hint.split));
          break;
        case "settings":
          viewModels.topDockModel.openSettings();
          break;
      }
    },
  });

  const runtimeNavigation = createRuntimeNavigation({
    canDevelopProject,
    selectedProjectID,
    changes,
    openWorkspaceTab: workspaceActions.openWorkspaceTab,
    upsertBackgroundTab: workspaceActions.upsertBackgroundTab,
    onShowTicketIDE: () => {
      windowState.setTicketArtifactMode("ide");
      if (windowState.narrowViewport()) windowState.setNarrowSplitPane("primary");
    },
    mutate,
    updateWorkspaceTab: workspaces.update,
    refreshServerState: reads.refreshServerState,
    selectedChange: presentation.selectedChange,
    ideTargets: agentState.ideTargets,
    activeWorkspaceTab: windowState.activeWorkspaceTab,
    setIDENavigation,
    workspaceTabs: workspaces.tabs,
    activateWorkspaceTab: workspaceActions.activateWorkspaceTab,
    attempts,
    previewTargets: agentState.previewTargets,
  });

  const viewModels = createKabiroViewModels({
    bootstrap: props,
    userProfile,
    onProfileSaved: (updated) => setUserProfile(updated),
    completedReceipts,
    recordCompletedReceipt: (receipt) => {
      const next: PersistedReceipt = {
        id: receipt.id,
        ticketId: receipt.ticketId ?? null,
        ref: receipt.ref ?? null,
        label: receipt.label,
        completedAt: new Date().toISOString(),
      };
      setCompletedReceipts((existing) =>
        [next, ...existing.filter((entry) => entry.id !== next.id)].slice(0, 12),
      );
    },
    navigation,
    zero,
    planning,
    workspaces,
    board,
    windowState,
    agentState,
    presentation,
    workspaceActions,
    knowledge,
    reads,
    inboxState,
    urlSync,
    projectCommands,
    ticketCommands,
    codingCommands,
    conversationCommands,
    runtimeNavigation,
    conversationSelection,
    conversationState,
    projectSetup,
    selectedProjectID,
    selectedTicketID,
    assistantTicketID,
    studio: {
      assistantSpace,
      setAssistantSpace,
      activeStudioFocus,
      setActiveStudioFocus,
      studioWorkspaceID,
      studioQueuedPrompt,
      setStudioQueuedPrompt,
    },
    setChatThreadTicketID,
    assistantContextLoading,
    assistantPending,
    epicProposals,
    detail,
    delivery,
    changes,
    attempts,
    appPreviews,
    modelRelayConfigured,
    refreshModelAvailability,
    browserRepository,
    canDevelopProject,
    canManageProject,
    canManageSettingsProject,
    pending,
    mutate,
    setError,
    personalDrafts,
    ticketDrafts,
    trashTickets,
    projectSearchQuery,
    setProjectSearchQuery,
    boardHistoryOpen,
    setBoardHistoryOpen,
    ideNavigation,
    setIDENavigation,
    setCodingWriter,
  });

  // Persist & hydrate per-project Desktop & Orchestrator state in PostgreSQL.
  const [hydratedDesktopProjectID, setHydratedDesktopProjectID] = createSignal<string>();
  let desktopHydrationGeneration = 0;
  let lastSavedDesktopSignature = "";
  let desktopSaveTimer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => {
    if (desktopSaveTimer) clearTimeout(desktopSaveTimer);
  });

  createEffect(
    () => selectedProjectID(),
    (projectID) => {
      if (desktopSaveTimer) {
        clearTimeout(desktopSaveTimer);
        desktopSaveTimer = undefined;
      }
      setHydratedDesktopProjectID(undefined);
      lastSavedDesktopSignature = "";
      if (!projectID) {
        setCompletedReceipts([]);
        setChatThreadTicketID(undefined);
        return;
      }
      const generation = ++desktopHydrationGeneration;
      const initialChatOpen = untrack(() => viewModels.projectBoardModel.chatOpen());
      const initialThread = untrack(() => chatThreadTicketID());
      void serverCall(getDesktopState({ data: [projectID] }))
        .then((saved) => {
          if (
            lifecycle.disposed ||
            generation !== desktopHydrationGeneration ||
            untrack(selectedProjectID) !== projectID
          )
            return;
          setCompletedReceipts(saved.completedReceipts);
          const userAlreadyInteracted =
            untrack(() => viewModels.projectBoardModel.chatOpen()) !== initialChatOpen ||
            untrack(chatThreadTicketID) !== initialThread;
          if (!userAlreadyInteracted) {
            const nextThread = saved.activeThreadTicketId ?? undefined;
            setChatThreadTicketID(nextThread);
            if (saved.chatOpen && !untrack(windowState.narrowViewport)) {
              if (untrack(windowState.desktopSpace) === "ticket") {
                windowState.setTicketChatOpen(true);
              }
              windowState.setSecondaryPane("chat");
              void reads.refreshConversation(projectID, nextThread).catch(() => undefined);
            } else if (!saved.chatOpen && untrack(windowState.secondaryPane) === "chat") {
              windowState.setSecondaryPane(null);
              windowState.setTicketChatOpen(false);
            }
          }
          lastSavedDesktopSignature = JSON.stringify({
            projectID,
            chatOpen: saved.chatOpen,
            activeThreadTicketId: saved.activeThreadTicketId,
            completedReceipts: saved.completedReceipts,
          });
          setHydratedDesktopProjectID(projectID);
        })
        .catch(() => {
          if (
            !lifecycle.disposed &&
            generation === desktopHydrationGeneration &&
            untrack(selectedProjectID) === projectID
          ) {
            setHydratedDesktopProjectID(projectID);
          }
        });
    },
  );

  createEffect(
    () => ({
      projectID: selectedProjectID(),
      hydrated: hydratedDesktopProjectID(),
      chatOpen: viewModels.projectBoardModel.chatOpen(),
      activeThreadTicketId: chatThreadTicketID() ?? null,
      receipts: completedReceipts(),
    }),
    ({ projectID, hydrated, chatOpen, activeThreadTicketId, receipts }) => {
      if (!projectID || hydrated !== projectID) return;
      const payload = {
        chatOpen,
        activeThreadTicketId,
        completedReceipts: receipts,
      };
      const signature = JSON.stringify({ projectID, ...payload });
      if (signature === lastSavedDesktopSignature) return;
      if (desktopSaveTimer) clearTimeout(desktopSaveTimer);
      desktopSaveTimer = setTimeout(() => {
        desktopSaveTimer = undefined;
        if (lifecycle.disposed || untrack(selectedProjectID) !== projectID) return;
        lastSavedDesktopSignature = signature;
        void serverCall(saveDesktopState({ data: [projectID, payload] })).catch(() => undefined);
      }, 220);
    },
  );

  return (
    <KabiroDesktopShell
      selectedProjectID={selectedProjectID}
      assistantTicketID={assistantTicketID}
      attachmentScopeKey={() =>
        `${contextKey()}:${conversationSelection.key()}:${knowledge.selectedPageID() ?? ""}:${windowState.activeWorkspaceTab()?.id ?? ""}`
      }
      windowState={windowState}
      navigation={navigation}
      urlSync={urlSync}
      planning={planning}
      workspaces={workspaces}
      knowledge={knowledge}
      trashTickets={trashTickets}
      error={error}
      syncError={syncError}
      refreshServerState={reads.refreshServerState}
      projectSetup={projectSetup}
      setupVisible={setupVisible}
      openSettings={workspaceActions.openSettings}
      selectProject={workspaceActions.selectProject}
      models={viewModels}
    />
  );
}
