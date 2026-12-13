import { createSignal, onCleanup, untrack } from "solid-js";
import { epicProposalInput } from "#domain/conversation";
import { createConversationSelection } from "../../agents/orchestrator/selection";
import { createWorkspaceState } from "../../coding/workspace/state";
import { repositoryBrowserURL } from "../../planning/knowledge/source-link";
import { createProjectPlanning } from "../../planning/projects/planning";
import { isActiveTurnState } from "../../planning/tickets/client";
import type { Session } from "../../platform/access/contracts";
import type { UserProfileSnapshot } from "../../platform/access/profile-settings";
import { getModelAvailability } from "../../platform/server-functions/platform";
import { serverCall } from "../../platform/server-functions/result";
import { createProjectSetupInteraction } from "../../platform/setup/panel";
import type { Bootstrap } from "../bootstrap/contracts";
import { useKabiroNavigation } from "../navigation/router";
import { PlanningProvider, usePlanning } from "../realtime/planning-state";
import { KabiroReadProvider } from "../realtime/reads";
import { createAssistantPresentation } from "./assistant-presentation";
import { createBoardProjection } from "./board-projection";
import type { KabiroDesktopProps } from "./contracts";
import { createConversationState } from "./conversation-state";
import { createKabiroAgentState } from "./kabiro-agent-state";
import {
  appendCompletedReceipt,
  bindKabiroDesktopPersistence,
  createKabiroStudioState,
} from "./kabiro-desktop-persistence";
import { KabiroDesktopShell } from "./kabiro-desktop-shell";
import { createDesktopContext, DesktopWorkspaceProvider } from "./kabiro-view-models";
import {
  createDesktopCommandState,
  createDesktopLifecycleGuard,
  createKabiroWindowState,
} from "./kabiro-window-state";
import { createKabiroWorkspaceCommands } from "./kabiro-workspace-commands";
import {
  createKabiroProjectPermissions,
  createKabiroWorkspaceControllers,
  createKabiroWorkspaceSignals,
  type DesktopCore,
} from "./kabiro-workspace-state";

export function AuthenticatedKabiro(props: Bootstrap & { session: Session }) {
  return (
    <KabiroReadProvider userId={props.session.user.id}>
      <PlanningProvider userId={props.session.user.id}>
        <KabiroWorkspace
          session={props.session}
          uiPreference={props.uiPreference}
          modelRelayConfigured={props.modelRelayConfigured}
          forgeOrigins={props.forgeOrigins}
        />
      </PlanningProvider>
    </KabiroReadProvider>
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
  const planningStore = usePlanning();
  const signals = createKabiroWorkspaceSignals();
  const planning = createProjectPlanning(signals.selectedProjectID);
  const workspaces = createWorkspaceState(signals.selectedProjectID);

  const [userProfile, setUserProfile] = createSignal<UserProfileSnapshot>({
    id: userID,
    name: initialSession.user.name,
    email: initialSession.user.email,
    image: initialSession.user.image ?? null,
  });
  const contextKey = () =>
    `${signals.selectedProjectID() ?? "none"}:${signals.selectedTicketID() ?? "none"}`;
  const { error, setError, pendingContexts, mutate } = createDesktopCommandState(contextKey);
  const pending = () => (pendingContexts()[contextKey()] ?? 0) > 0;
  const personalDraftKey = () =>
    `ticket-draft:${props.session.user.id}:${signals.selectedProjectID()}`;

  const permissions = createKabiroProjectPermissions(
    () => props.session.systemManager,
    planning.memberships,
    signals.selectedProjectID,
  );

  const lifecycle = createDesktopLifecycleGuard();
  onCleanup(() => lifecycle.dispose());
  async function refreshModelAvailability() {
    const generation = lifecycle.beginModelAvailabilityRead();
    const value = await serverCall(getModelAvailability({ data: [] }));
    if (lifecycle.isCurrentModelAvailabilityRead(generation))
      setModelRelayConfigured(value.modelRelayConfigured);
  }

  const trashTickets = planningStore.useTrash(() => {
    const projectId = signals.selectedProjectID();
    return projectId && workspaces.tabs().some((tab) => tab.view === "trash")
      ? { projectId, limit: planning.trashLimit() + 1 }
      : null;
  });

  const board = createBoardProjection({
    changes: signals.changes,
    dependencies: planning.dependencies,
    attempts: signals.attempts,
    projects: planning.projects,
    selectedProjectID: signals.selectedProjectID,
    projectSearchQuery: signals.projectSearchQuery,
    tickets: planning.tickets,
    ticketLimit: planning.ticketLimit,
    history: planning.history,
    historyLimit: planning.historyLimit,
    prerequisiteTickets: planning.prerequisiteTickets,
    foundTickets: planning.foundTickets,
    trashTickets,
    detail: signals.detail,
    epics: planning.epics,
    boardHistoryOpen: signals.boardHistoryOpen,
  });

  const browserRepository = () =>
    repositoryBrowserURL(board.selectedProject()?.repositoryUrl ?? "", props.forgeOrigins);

  const windowState = createKabiroWindowState({
    currentWorkspaceState: workspaces.current,
    selectedProjectID: signals.selectedProjectID,
    selectedProject: board.selectedProject,
    setProjectMenuOpen: planning.setProjectMenuOpen,
    canManageProject: permissions.canManageProject,
    defaultBackgroundKey: () => props.uiPreference.desktopBackgroundKey,
    planningStore,
    setError,
  });

  const studio = createKabiroStudioState({
    selectedProjectID: signals.selectedProjectID,
    canDevelopProject: permissions.canDevelopProject,
    chatTarget: signals.chatTarget,
    windowState,
  });

  const conversationSelection = createConversationSelection(
    userID,
    signals.selectedProjectID,
    signals.assistantTicketID,
    signals.assistantSpace,
  );
  const assistantContextLoading = () =>
    Boolean(signals.selectedProjectID() && !conversationSelection.isReady());

  const conversationState = createConversationState({
    projectID: signals.selectedProjectID,
    ticketID: signals.assistantTicketID,
    space: signals.assistantSpace,
    selection: conversationSelection,
    onEntry(entry) {
      const parsed = epicProposalInput.safeParse(entry.payload["epicProposal"]);
      if (parsed.success && !signals.epicProposals()[entry.id])
        signals.setEpicProposals((current) => ({ ...current, [entry.id]: parsed.data }));
    },
  });
  const assistantPending = () =>
    (pendingContexts()[conversationSelection.key()] ?? 0) > 0 ||
    isActiveTurnState(conversationState.current()?.turn?.state);

  const projectSetup = initialSession.systemManager
    ? createProjectSetupInteraction(userID)
    : undefined;
  const setupVisible = () => projectSetup?.visible() === true;

  const core: DesktopCore = {
    userID,
    systemManager: initialSession.systemManager,
    navigation,
    planningStore,
    planning,
    workspaces,
    signals,
    permissions,
    board,
    windowState,
    studio,
    conversationSelection,
    conversationState,
    projectSetup,
    setupVisible,
    lifecycle,
    error,
    setError,
    pending,
    mutate,
    assistantContextLoading,
    assistantPending,
  };

  const agentState = createKabiroAgentState({
    core,
    sessionUserID: () => props.session.user.id,
    selectedChange: () => presentation.threadChange() ?? presentation.selectedChange(),
  });

  const presentation = createAssistantPresentation({
    selectedTicketID: signals.selectedTicketID,
    changeFor: board.changeFor,
    observedAgentChangeID: agentState.observedAgentChangeID,
    implementationPreparation: signals.implementationPreparation,
    selectedProjectID: signals.selectedProjectID,
    assistantTicketID: signals.assistantTicketID,
    detail: signals.detail,
    canDevelopProject: permissions.canDevelopProject,
    conversation: conversationState.current,
    correctionTarget: signals.correctionTarget,
    pendingInterviewAnswer: signals.pendingInterviewAnswer,
    assistantKey: conversationSelection.key,
    assistantPending,
    agentOpen: windowState.agentOpen,
    agent: agentState.agent,
    agentCommandScope: agentState.agentCommandScope,
    messageDrafts: agentState.messageDrafts,
    userID,
    agentCommandIds: agentState.agentCommandIds,
  });

  const controllers = createKabiroWorkspaceControllers(core, agentState, presentation);

  const commands = createKabiroWorkspaceCommands({
    core,
    agentState,
    presentation,
    controllers,
    personalDraftKey,
  });

  const desktop = createDesktopContext({
    bootstrap: props,
    userProfile,
    onProfileSaved: setUserProfile,
    recordCompletedReceipt: (receipt) =>
      signals.setCompletedReceipts((existing) => appendCompletedReceipt(existing, receipt)),
    trashTickets,
    modelRelayConfigured,
    refreshModelAvailability,
    browserRepository,
    core,
    agentState,
    presentation,
    controllers,
    commands,
  });

  bindKabiroDesktopPersistence({
    userID,
    signals,
    windowState,
    reads: controllers.reads,
    lifecycle,
  });

  return (
    <DesktopWorkspaceProvider value={desktop}>
      <KabiroDesktopShell />
    </DesktopWorkspaceProvider>
  );
}
