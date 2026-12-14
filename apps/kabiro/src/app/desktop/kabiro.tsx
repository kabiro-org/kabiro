import type { Accessor, Setter, SourceAccessor } from "solid-js";
import { createSignal, onCleanup, untrack } from "solid-js";
import { epicProposalInput, type StudioFocus } from "#domain/conversation";
import { createConversationSelection } from "../../agents/orchestrator/selection";
import { retryPersonalWorkspaceStart } from "../../coding/workspace/ide-handshake";
import { createWorkspaceState } from "../../coding/workspace/state";
import { repositoryBrowserURL } from "../../planning/knowledge/source-link";
import { createProjectPlanning } from "../../planning/projects/planning";
import { isActiveTurnState } from "../../planning/tickets/client";
import type { Session } from "../../platform/access/contracts";
import type { UserProfileSnapshot } from "../../platform/access/profile-settings";
import { startPersonalWorkspace } from "../../platform/server-functions/coding";
import { getModelAvailability } from "../../platform/server-functions/platform";
import { createProjectSetupInteraction } from "../../platform/setup/panel";
import { createChangeEffect } from "../../shared/change-effect";
import type { Bootstrap, BootstrapAttachmentLimits } from "../bootstrap/contracts";
import { t } from "../i18n/client";
import { unavailableLink } from "../navigation/desktop";
import { useKabiroNavigation } from "../navigation/router";
import { PlanningProvider, usePlanning } from "../realtime/planning-state";
import { KabiroReadProvider } from "../realtime/reads";
import { notify } from "../ui/toast";
import { createAssistantPresentation } from "./assistant-presentation";
import { createBoardProjection } from "./board-projection";
import { createConversationState } from "./conversation-state";
import type { ChatTarget } from "./desktop-space-state";
import { createKabiroAgentState } from "./kabiro-agent-state";
import { KabiroDesktopShell } from "./kabiro-desktop-shell";
import { createDesktopContext, DesktopWorkspaceContext } from "./kabiro-view-models";
import {
  createDesktopCommandState,
  createDesktopLifecycleGuard,
  createKabiroWindowState,
  type DesktopLifecycleGuard,
  type DesktopState,
  readStoredDesktopState,
  writeStoredDesktopState,
} from "./kabiro-window-state";
import { createKabiroWorkspaceCommands } from "./kabiro-workspace-commands";
import {
  createKabiroProjectPermissions,
  createKabiroWorkspaceControllers,
  createKabiroWorkspaceSignals,
  type DesktopCore,
  type KabiroDesktopProps,
} from "./kabiro-workspace-state";
import { type createDesktopReads, createPrimaryDesktopQueries } from "./reads";

const persistedTicketID = (target: ChatTarget): string | null =>
  target.kind === "ticket" ? target.ticketID : null;

export interface StudioQueuedPromptState {
  text: string;
  mode: "build" | "plan";
  focus?: StudioFocus | undefined;
}

export function createKabiroStudioState(dependencies: {
  selectedProjectID: SourceAccessor<string | undefined>;
  canDevelopProject: () => boolean;
  chatTarget: Accessor<ChatTarget>;
  windowState: Pick<
    ReturnType<typeof createKabiroWindowState>,
    "workspaceVisible" | "workspaceView" | "agentOpen"
  >;
}) {
  const { selectedProjectID, canDevelopProject, chatTarget, windowState } = dependencies;
  const projectScoped = <T,>() =>
    createSignal<T | undefined>(() => {
      selectedProjectID();
      return undefined;
    });
  const [activeStudioFocus, setActiveStudioFocus] = projectScoped<StudioFocus>();
  const [studioWorkspaceID, setStudioWorkspaceID] = projectScoped<string>();
  const [studioQueuedPrompt, setStudioQueuedPrompt] = projectScoped<StudioQueuedPromptState>();
  const [wakeNonce, setWakeNonce] = createSignal(0);

  createChangeEffect(
    () => {
      const projectID = selectedProjectID();
      if (!projectID || !canDevelopProject()) return undefined;
      const view = windowState.workspaceVisible() ? windowState.workspaceView() : undefined;
      const inStudioOrIDE = view === "system" || view === "agents" || view === "ide";
      const inPersonalCodingChat = windowState.agentOpen() && chatTarget().kind === "coding";
      return inStudioOrIDE || inPersonalCodingChat
        ? ([projectID, wakeNonce()] as const)
        : undefined;
    },
    (target) => {
      const projectID = target?.[0];
      if (!projectID) return;
      const controller = new AbortController();
      void retryPersonalWorkspaceStart(() => startPersonalWorkspace({ data: [projectID] }), {
        signal: controller.signal,
        onWorkspaceID: (workspaceID) => {
          if (!controller.signal.aborted && untrack(selectedProjectID) === projectID) {
            setStudioWorkspaceID(workspaceID);
          }
        },
      });
      return () => controller.abort();
    },
  );

  return {
    activeStudioFocus,
    setActiveStudioFocus,
    studioWorkspaceID,
    studioQueuedPrompt,
    setStudioQueuedPrompt,
    wakePersonalWorkspace: () => setWakeNonce((n) => n + 1),
  };
}

function bindKabiroDesktopPersistence(dependencies: {
  userID: string;
  signals: {
    selectedProjectID: SourceAccessor<string | undefined>;
    chatTarget: SourceAccessor<ChatTarget>;
    setChatTarget: Setter<ChatTarget>;
  };
  windowState: ReturnType<typeof createKabiroWindowState>;
  reads: ReturnType<typeof createDesktopReads>;
  lifecycle: DesktopLifecycleGuard;
}) {
  const { userID, signals, windowState, reads, lifecycle } = dependencies;
  let hydratedProjectID: string | undefined;
  let prevProjectID: string | undefined = "__uninitialized__";
  let lastSavedSignature = "";

  createChangeEffect(
    () =>
      [
        signals.selectedProjectID(),
        windowState.agentOpen(),
        persistedTicketID(signals.chatTarget()),
      ] as const,
    ([projectID, nextChatOpen, activeThreadTicketId]) => {
      if (lifecycle.disposed) return;
      if (prevProjectID !== projectID) {
        prevProjectID = projectID;
        hydratedProjectID = undefined;
        lastSavedSignature = "";
        if (!projectID) {
          signals.setChatTarget({ kind: "orchestrator" });
          return;
        }
        const saved = readStoredDesktopState(userID, projectID);
        const nextThread = saved.activeThreadTicketId ?? undefined;
        signals.setChatTarget(
          nextThread ? { kind: "ticket", ticketID: nextThread } : { kind: "orchestrator" },
        );
        if (saved.chatOpen && !untrack(windowState.narrowViewport)) {
          windowState.dockChat();
          void reads.refreshConversation(projectID, nextThread).catch(() => undefined);
        } else if (!saved.chatOpen) {
          windowState.closeChat();
        }
        lastSavedSignature = JSON.stringify({ projectID, ...saved });
        hydratedProjectID = projectID;
        return;
      }
      if (!projectID || hydratedProjectID !== projectID) return;
      const payload: DesktopState = { chatOpen: nextChatOpen, activeThreadTicketId };
      const signature = JSON.stringify({ projectID, ...payload });
      if (signature === lastSavedSignature) return;
      lastSavedSignature = signature;
      writeStoredDesktopState(userID, projectID, payload);
    },
  );
}

export function AuthenticatedKabiro(props: Bootstrap & { session: Session }) {
  return (
    <KabiroReadProvider userId={props.session.user.id}>
      <PlanningProvider
        userId={props.session.user.id}
        initialProjects={props.initialProjects}
        initialBoard={props.initialBoard}
      >
        <KabiroWorkspace
          session={props.session}
          modelRelayConfigured={props.modelRelayConfigured}
          forgeOrigins={props.forgeOrigins}
          attachmentLimits={props.attachmentLimits}
        />
      </PlanningProvider>
    </KabiroReadProvider>
  );
}

function KabiroWorkspace(
  props: KabiroDesktopProps & { attachmentLimits?: BootstrapAttachmentLimits | undefined },
) {
  // Session-bound recovery identities are fixed for this authenticated desktop.
  const initialSession = untrack(() => props.session);
  const userID = initialSession.user.id;
  const navigation = useKabiroNavigation();
  const [modelRelayConfigured, setModelRelayConfigured] = createSignal(
    untrack(() => props.modelRelayConfigured),
  );
  const planningStore = usePlanning();
  const signals = createKabiroWorkspaceSignals(untrack(() => navigation?.location()));
  const planning = createProjectPlanning(signals.selectedProjectID);
  const workspaces = createWorkspaceState(signals.selectedProjectID);
  const { lifecycleQuery, ticketDetailQuery } = createPrimaryDesktopQueries({
    selectedProjectID: signals.selectedProjectID,
    selectedTicketID: signals.selectedTicketID,
    workspaces,
    setSyncError: signals.setSyncError,
  });
  signals.bindPrimaryQueries({ lifecycleQuery, ticketDetailQuery });

  const [userProfile, setUserProfile] = createSignal<UserProfileSnapshot>({
    id: userID,
    name: initialSession.user.name,
    email: initialSession.user.email,
    image: initialSession.user.image ?? null,
  });
  const contextKey = () =>
    `${signals.selectedProjectID() ?? "none"}:${signals.selectedTicketID() ?? "none"}`;
  const { error, setError, pendingContexts, mutate } = createDesktopCommandState(
    contextKey,
    (cleaned, onDismiss) => {
      if (!cleaned) notify.dismiss("kabiro:desktop-error");
      else {
        notify.error(cleaned, {
          id: "kabiro:desktop-error",
          duration: 7_500,
          dismissible: true,
          onDismiss,
          meta: { role: "alert", className: "error-toast" },
        });
      }
    },
  );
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
    const value = await getModelAvailability({ data: [] });
    if (lifecycle.isCurrentModelAvailabilityRead(generation))
      setModelRelayConfigured(value.modelRelayConfigured);
  }

  const windowState = createKabiroWindowState({
    currentWorkspaceState: workspaces.current,
    selectedProjectID: signals.selectedProjectID,
    selectedProject: () =>
      planning.projects.data()?.find((project) => project.id === signals.selectedProjectID()),
    setProjectMenuOpen: planning.setProjectMenuOpen,
    canManageProject: permissions.canManageProject,
    planningStore,
    setError,
  });

  const trashTickets = planningStore.useTrash(() => {
    const projectId = signals.selectedProjectID();
    return projectId && windowState.workspaceView() === "trash" && windowState.hasPane("document")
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
    trashTickets,
    detail: signals.detail,
    epics: planning.epics,
    boardHistoryOpen: signals.boardHistoryOpen,
  });

  const browserRepository = () =>
    repositoryBrowserURL(board.selectedProject()?.repositoryUrl ?? "", props.forgeOrigins);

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
    lifecycleQuery,
    ticketDetailQuery,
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

  const presentation = createAssistantPresentation({ core, agentState });

  const controllers = createKabiroWorkspaceControllers(core, agentState, presentation, {
    onPending: (isPending) => {
      if (isPending) {
        notify.loading(t("desktop.openingLinkedView"), {
          id: "kabiro:nav-pending",
          duration: Infinity,
          dismissible: false,
          meta: { role: "status", className: "sync-notice", transient: true },
        });
      } else {
        notify.dismiss("kabiro:nav-pending");
      }
    },
    onFailure: (message, onAction) => {
      if (!message) return notify.dismiss("kabiro:nav-failure");
      notify.error(message === unavailableLink ? t("desktop.unavailableLink") : message, {
        id: "kabiro:nav-failure",
        duration: Infinity,
        dismissible: true,
        action: { label: t("desktop.retryLink"), onAction },
        meta: { role: "alert", className: "sync-notice" },
      });
    },
  });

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
    <DesktopWorkspaceContext value={desktop}>
      <KabiroDesktopShell attachmentLimits={props.attachmentLimits} />
    </DesktopWorkspaceContext>
  );
}
