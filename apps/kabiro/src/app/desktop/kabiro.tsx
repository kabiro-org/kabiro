import { createSignal, onCleanup, untrack } from "solid-js";
import { epicProposalInput } from "#domain/conversation/epic-proposal";
import {
  type KabiroZeroContext,
  type KabiroZeroSchema,
  zeroMutators,
  zeroQueries,
  zeroSchema,
  zeroSchemaVersion,
} from "#zero-schema";
import { useZero, useZeroQuery, ZeroProvider } from "#zero-solid";
import type { Session } from "../../platform/access/contracts";
import type { UserProfileSnapshot } from "../../platform/access/profile-settings";
import type { Bootstrap } from "../bootstrap/contracts";
import { createAssistantPresentation } from "./assistant-presentation";
import { createBoardProjection } from "./board-projection";
import { createDesktopCommandState } from "./command-state";
import type { KabiroDesktopProps } from "./contracts";
import { createConversationState } from "./conversation-state";
import { DesktopWorkspaceProvider } from "./desktop-workspace-context";
import { createKabiroAgentState } from "./kabiro-agent-state";
import {
  appendCompletedReceipt,
  bindKabiroDesktopPersistence,
  createKabiroStudioState,
} from "./kabiro-desktop-persistence";
import { KabiroDesktopShell } from "./kabiro-desktop-shell";
import { createKabiroViewModels } from "./kabiro-view-models";
import { createKabiroWindowState } from "./kabiro-window-state";
import { createKabiroWorkspaceCommands } from "./kabiro-workspace-commands";
import {
  createKabiroProjectPermissions,
  createKabiroWorkspaceControllers,
  createKabiroWorkspaceSignals,
} from "./kabiro-workspace-state";
import { createDesktopLifecycleGuard } from "./window-state-machine";
import { repositoryBrowserURL } from "../../planning/knowledge/source-link";
import { useKabiroNavigation } from "../navigation/router";
import { createConversationSelection } from "../../agents/project-agent/selection";
import { createProjectPlanning } from "../../planning/projects/planning";
import { getModelAvailability } from "../../platform/server-functions/bootstrap";
import { serverCall } from "../../platform/server-functions/result";
import { createProjectSetupInteraction } from "../../platform/setup/panel";
import { isActiveTurnState } from "../../planning/tickets/client";
import { createWorkspaceState } from "../../coding/workspace/state";
import { KabiroReadProvider } from "../zero/reads";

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
  const state = createKabiroWorkspaceSignals();
  const planning = createProjectPlanning(state.selectedProjectID);
  const workspaces = createWorkspaceState(state.selectedProjectID);

  const [userProfile, setUserProfile] = createSignal<UserProfileSnapshot>({
    id: userID,
    name: initialSession.user.name,
    email: initialSession.user.email,
    image: initialSession.user.image ?? null,
  });
  const contextKey = () =>
    `${state.selectedProjectID() ?? "none"}:${state.selectedTicketID() ?? "none"}`;
  const { error, setError, pendingContexts, mutate } = createDesktopCommandState(contextKey);
  const pending = () => (pendingContexts()[contextKey()] ?? 0) > 0;
  const personalDraftKey = () =>
    `ticket-draft:${props.session.user.id}:${state.selectedProjectID()}`;

  const { canManageProject, canDevelopProject, canManageSettingsProject } =
    createKabiroProjectPermissions(
      () => props.session.systemManager,
      planning.memberships,
      state.selectedProjectID,
    );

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
      const projectId = state.selectedProjectID();
      return projectId && workspaces.tabs().some((tab) => tab.view === "trash")
        ? zeroQueries.tickets.trash({ projectId, limit: planning.trashLimit() + 1 })
        : null;
    },
    { ttl: "none" },
  );

  const board = createBoardProjection({
    changes: state.changes,
    dependencies: planning.dependencies,
    attempts: state.attempts,
    projects: planning.projects,
    selectedProjectID: state.selectedProjectID,
    projectSearchQuery: state.projectSearchQuery,
    tickets: planning.tickets,
    ticketLimit: planning.ticketLimit,
    history: planning.history,
    historyLimit: planning.historyLimit,
    prerequisiteTickets: planning.prerequisiteTickets,
    foundTickets: planning.foundTickets,
    trashTickets,
    detail: state.detail,
    epics: planning.epics,
    boardHistoryOpen: state.boardHistoryOpen,
  });

  const browserRepository = () =>
    repositoryBrowserURL(board.selectedProject()?.repositoryUrl ?? "", props.forgeOrigins);

  const windowState = createKabiroWindowState({
    currentWorkspaceState: workspaces.current,
    selectedProjectID: state.selectedProjectID,
    selectedProject: board.selectedProject,
    setProjectMenuOpen: planning.setProjectMenuOpen,
    canManageProject,
    defaultBackgroundKey: () => props.uiPreference.desktopBackgroundKey,
    zero,
    setError,
  });

  const studio = createKabiroStudioState({
    selectedProjectID: state.selectedProjectID,
    canDevelopProject,
    windowState,
  });

  const conversationSelection = createConversationSelection(
    userID,
    state.selectedProjectID,
    state.assistantTicketID,
    studio.assistantSpace,
  );
  const assistantContextLoading = () =>
    Boolean(
      state.selectedProjectID() && conversationSelection.readyKey() !== conversationSelection.key(),
    );

  const conversationState = createConversationState({
    projectID: state.selectedProjectID,
    ticketID: state.assistantTicketID,
    selection: conversationSelection,
    onEntry(entry) {
      const parsed = epicProposalInput.safeParse(entry.payload["epicProposal"]);
      if (parsed.success && !state.epicProposals()[entry.id])
        state.setEpicProposals((current) => ({ ...current, [entry.id]: parsed.data }));
    },
  });
  const assistantPending = () =>
    (pendingContexts()[conversationSelection.key()] ?? 0) > 0 ||
    isActiveTurnState(conversationState.current()?.turn?.state);

  const projectSetup = initialSession.systemManager
    ? createProjectSetupInteraction(userID, () => {})
    : undefined;
  const setupVisible = () => projectSetup?.visible() === true;

  const agentState = createKabiroAgentState({
    initialUserID: userID,
    sessionUserID: () => props.session.user.id,
    selectedProjectID: state.selectedProjectID,
    selectedTicketID: state.selectedTicketID,
    assistantTicketID: state.assistantTicketID,
    selectedConversation: conversationSelection.selected,
    assistantKey: conversationSelection.key,
    canDevelopProject,
    runtime: {
      detail: state.detail,
      selectedChange: () => presentation.threadChange() ?? presentation.selectedChange(),
      selectedProject: board.selectedProject,
      ticketList: board.ticketList,
      changes: state.changes,
      attempts: state.attempts,
      appPreviews: state.appPreviews,
      lifecycleProjectID: state.lifecycleProjectID,
    },
    stagingRuntimeFor: board.stagingRuntimeFor,
    implementationPreparation: state.implementationPreparation,
    setImplementationPreparation: state.setImplementationPreparation,
    setCorrectionTarget: state.setCorrectionTarget,
    setError,
    activeWorkspaceTab: windowState.activeWorkspaceTab,
    workspaceView: windowState.workspaceView,
    ideNavigation: state.ideNavigation,
    setIDENavigation: state.setIDENavigation,
    clarificationOrigins: state.clarificationOrigins,
    setAgentOpen: windowState.setAgentOpen,
  });

  const presentation = createAssistantPresentation({
    selectedTicketID: state.selectedTicketID,
    changeFor: board.changeFor,
    observedAgentChangeID: agentState.observedAgentChangeID,
    implementationPreparation: state.implementationPreparation,
    selectedProjectID: state.selectedProjectID,
    assistantTicketID: state.assistantTicketID,
    detail: state.detail,
    canDevelopProject,
    conversation: conversationState.current,
    correctionTarget: state.correctionTarget,
    pendingInterviewAnswer: state.pendingInterviewAnswer,
    assistantKey: conversationSelection.key,
    assistantPending,
    agentOpen: windowState.agentOpen,
    agent: agentState.agent,
    codingWriter: state.codingWriter,
    agentCommandScope: agentState.agentCommandScope,
    messageDrafts: agentState.messageDrafts,
    userID,
    agentCommandIds: agentState.agentCommandIds,
  });

  const controllerSignals = { ...state, setError };

  const controllers = createKabiroWorkspaceControllers({
    userID,
    systemManager: initialSession.systemManager,
    navigation,
    planning,
    workspaces,
    board,
    windowState,
    studio,
    agentState,
    presentation,
    conversationSelection,
    conversationState,
    projectSetup,
    setupVisible,
    canDevelopProject,
    mutate,
    lifecycle,
    signals: controllerSignals,
  });

  const commands = createKabiroWorkspaceCommands({
    userID,
    zero,
    planning,
    workspaces,
    board,
    windowState,
    studio,
    agentState,
    presentation,
    ...controllers,
    conversationSelection,
    conversationState,
    lifecycle,
    signals: controllerSignals,
    error,
    setError,
    mutate,
    canDevelopProject,
    assistantContextLoading,
    assistantPending,
    clarificationOrigins: state.clarificationOrigins,
    personalDrafts: state.personalDrafts,
    personalDraftKey,
    ticketDrafts: state.ticketDrafts,
  });

  const viewModels = createKabiroViewModels({
    bootstrap: props,
    userProfile,
    onProfileSaved: (updated) => setUserProfile(updated),
    completedReceipts: state.completedReceipts,
    recordCompletedReceipt: (receipt) =>
      state.setCompletedReceipts((existing) => appendCompletedReceipt(existing, receipt)),
    navigation,
    zero,
    planning,
    workspaces,
    board,
    windowState,
    agentState,
    presentation,
    ...controllers,
    ...commands,
    conversationSelection,
    conversationState,
    projectSetup,
    selectedProjectID: state.selectedProjectID,
    selectedTicketID: state.selectedTicketID,
    assistantTicketID: state.assistantTicketID,
    studio,
    setChatThreadTicketID: state.setChatThreadTicketID,
    assistantContextLoading,
    assistantPending,
    runtimeState: {
      epicProposals: state.epicProposals,
      detail: state.detail,
      delivery: state.delivery,
      changes: state.changes,
      attempts: state.attempts,
      appPreviews: state.appPreviews,
      modelRelayConfigured,
    },
    refreshModelAvailability,
    browserRepository,
    canDevelopProject,
    canManageProject,
    canManageSettingsProject,
    pending,
    mutate,
    setError,
    personalDrafts: state.personalDrafts,
    ticketDrafts: state.ticketDrafts,
    trashTickets,
    projectSearchQuery: state.projectSearchQuery,
    setProjectSearchQuery: state.setProjectSearchQuery,
    boardHistoryOpen: state.boardHistoryOpen,
    setBoardHistoryOpen: state.setBoardHistoryOpen,
    ideNavigation: state.ideNavigation,
    setIDENavigation: state.setIDENavigation,
    setCodingWriter: state.setCodingWriter,
  });

  bindKabiroDesktopPersistence({
    selectedProjectID: state.selectedProjectID,
    chatOpen: viewModels.projectBoardModel.chatOpen,
    chatThreadTicketID: state.chatThreadTicketID,
    setChatThreadTicketID: state.setChatThreadTicketID,
    completedReceipts: state.completedReceipts,
    setCompletedReceipts: state.setCompletedReceipts,
    windowState,
    reads: controllers.reads,
    lifecycle,
  });

  return (
    <DesktopWorkspaceProvider value={viewModels}>
      <KabiroDesktopShell
        selectedProjectID={state.selectedProjectID}
        assistantTicketID={state.assistantTicketID}
        attachmentScopeKey={() =>
          `${contextKey()}:${conversationSelection.key()}:${controllers.knowledge.selectedPageID() ?? ""}:${windowState.activeWorkspaceTab()?.id ?? ""}`
        }
        windowState={windowState}
        navigation={navigation}
        urlSync={controllers.urlSync}
        planning={planning}
        workspaces={workspaces}
        knowledge={controllers.knowledge}
        trashTickets={trashTickets}
        error={error}
        syncError={state.syncError}
        refreshServerState={controllers.reads.refreshServerState}
        projectSetup={projectSetup}
        setupVisible={setupVisible}
        openSettings={controllers.workspaceActions.openSettings}
        selectProject={controllers.workspaceActions.selectProject}
      />
    </DesktopWorkspaceProvider>
  );
}
