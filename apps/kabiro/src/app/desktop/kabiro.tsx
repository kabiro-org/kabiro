import type { Accessor, SourceAccessor } from "solid-js";
import { createMemo, createSignal, flush, onCleanup, untrack } from "solid-js";
import { epicProposalInput, type StudioFocus } from "#domain/conversation";
import { createConversationSelection } from "../../agents/orchestrator/selection";
import { createWorkspaceState } from "../../coding/workspace/state";
import type { InboxItem } from "../../planning/inbox/contracts";
import { repositoryBrowserURL } from "../../planning/knowledge/source-link";
import { createProjectPlanning } from "../../planning/projects/planning";
import { isActiveTurnState } from "../../planning/tickets/client";
import type { Session } from "../../platform/access/contracts";
import type { UserProfileSnapshot } from "../../platform/access/profile-settings";
import { startPersonalWorkspace } from "../../platform/server-functions/coding";
import { getPlanningTrash } from "../../platform/server-functions/planning";
import { getModelAvailability } from "../../platform/server-functions/platform";
import { createProjectSetupInteraction } from "../../platform/setup/panel";
import { createChangeEffect } from "../../shared/change-effect";
import { plainErrorFor } from "../../shared/command-error";
import type { Bootstrap, BootstrapAttachmentLimits } from "../bootstrap/contracts";
import { t } from "../i18n/client";
import { unavailableLink } from "../navigation/desktop";
import { useKabiroNavigation } from "../navigation/router";
import {
  optimisticSetProjectBackground,
  seedBootstrapPlanningCache,
} from "../realtime/planning-queries";
import { createLiveQuery, KabiroReadProvider, toPlanningResult } from "../realtime/reads";
import { notify } from "../ui/toast";
import { createAssistantPresentation } from "./assistant-presentation";
import { createBoardProjection } from "./board-projection";
import { createConversationState } from "./conversation-state";
import {
  type ChatTarget,
  DesktopWorkspaceContext,
  isRunningProjectChange,
  type SplitPaneSlot,
  selectOpenTicketPills,
} from "./desktop-space-state";
import { createKabiroAgentState } from "./kabiro-agent-state";
import { KabiroDesktopShell } from "./kabiro-desktop-shell";
import {
  createDesktopCommandState,
  createDesktopLifecycleGuard,
  createKabiroWindowState,
  type DesktopState,
  readStoredDesktopState,
  writeStoredDesktopState,
} from "./kabiro-window-state";
import { createKabiroWorkspaceCommands } from "./kabiro-workspace-commands";
import {
  createDesktopWorkspaceStore,
  createKabiroProjectPermissions,
  createKabiroWorkspaceControllers,
  createKabiroWorkspaceSignals,
  type DesktopCore,
  type KabiroDesktopProps,
} from "./kabiro-workspace-state";
import { createPrimaryDesktopQueries } from "./reads";
import type { OpenTicketPill } from "./top-dock";

export interface StudioQueuedPromptState {
  text: string;
  mode: "build" | "plan";
  focus?: StudioFocus | undefined;
}

export function createKabiroStudioState(dependencies: {
  selectedProjectID: Accessor<string | undefined>;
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
  const [hasPendingPrompt, setHasPendingPrompt] = createSignal(() => {
    selectedProjectID();
    return false;
  });
  const [wakeNonce, setWakeNonce] = createSignal(0);
  let promptHandler: ((prompt: StudioQueuedPromptState) => boolean) | undefined;
  let pendingPrompt: { projectID: string; prompt: StudioQueuedPromptState } | undefined;

  function enqueuePrompt(prompt: StudioQueuedPromptState) {
    const projectID = untrack(selectedProjectID);
    if (!projectID) return;
    if (promptHandler?.(prompt)) {
      pendingPrompt = undefined;
      setHasPendingPrompt(false);
      return;
    }
    pendingPrompt = { projectID, prompt };
    setHasPendingPrompt(true);
  }

  function registerPromptHandler(handler: (prompt: StudioQueuedPromptState) => boolean) {
    promptHandler = handler;
    if (
      pendingPrompt &&
      pendingPrompt.projectID === untrack(selectedProjectID) &&
      handler(pendingPrompt.prompt)
    ) {
      pendingPrompt = undefined;
      setHasPendingPrompt(false);
    }
    return () => {
      if (promptHandler === handler) promptHandler = undefined;
    };
  }

  createChangeEffect(
    () => {
      const projectID = selectedProjectID();
      if (!projectID || !canDevelopProject()) return undefined;
      const view = windowState.workspaceVisible() ? windowState.workspaceView() : undefined;
      const active =
        view === "system" ||
        view === "agents" ||
        view === "ide" ||
        (windowState.agentOpen() && chatTarget().kind === "coding");
      return active ? ([projectID, wakeNonce()] as const) : undefined;
    },
    (target) => {
      const projectID = target?.[0];
      if (!projectID) return;
      const controller = new AbortController();
      let retryTimer: ReturnType<typeof setTimeout> | undefined;
      let attempts = 0;
      const wake = () => {
        if (controller.signal.aborted || untrack(selectedProjectID) !== projectID) return;
        attempts += 1;
        void startPersonalWorkspace({ data: [projectID] })
          .then((res) => {
            if (
              res.workspaceId &&
              !controller.signal.aborted &&
              untrack(selectedProjectID) === projectID
            )
              setStudioWorkspaceID(res.workspaceId);
          })
          .catch(() => {
            if (controller.signal.aborted || attempts >= 5) return;
            retryTimer = setTimeout(wake, 3_000);
          });
      };
      wake();
      return () => {
        controller.abort();
        if (retryTimer !== undefined) clearTimeout(retryTimer);
      };
    },
  );

  return {
    activeStudioFocus,
    setActiveStudioFocus,
    studioWorkspaceID,
    hasPendingPrompt,
    enqueuePrompt,
    registerPromptHandler,
    wakePersonalWorkspace: () => setWakeNonce((n) => n + 1),
  };
}

function createDesktopDerived(input: {
  core: DesktopCore;
  controllers: ReturnType<typeof createKabiroWorkspaceControllers>;
  commands: ReturnType<typeof createKabiroWorkspaceCommands>;
  modelRelayConfigured: SourceAccessor<boolean>;
}) {
  const { workspaces, windowState, signals, permissions, studio, planning, navigation, board } =
    input.core;
  const { workspaceActions, inboxState, urlSync } = input.controllers;
  const { conversationCommands, spaceActions, composerRequests } = input.commands;

  const allNeedsYouItems = createMemo<InboxItem[]>(() =>
    (inboxState.inbox.view()?.items ?? []).filter(
      (item) => item.needsAction && item.target !== "inputs",
    ),
  );
  const needsYouItems = createMemo<InboxItem[]>(() => {
    const projectID = signals.selectedProjectID();
    return allNeedsYouItems().filter((item) => !projectID || item.projectId === projectID);
  });
  const otherProjectsNeedsYouItems = createMemo<InboxItem[]>(() => {
    const projectID = signals.selectedProjectID();
    return projectID ? allNeedsYouItems().filter((item) => item.projectId !== projectID) : [];
  });
  const runningBuildCount = createMemo(() => {
    const projectID = signals.selectedProjectID();
    return projectID
      ? signals.changes().filter((change) => isRunningProjectChange(change, projectID)).length
      : 0;
  });
  const settingsAlertCount = createMemo(
    () =>
      (inboxState.inbox.view()?.items ?? []).filter(
        (item) => item.target === "inputs" && (item.needsAction || (item.unread && !item.archived)),
      ).length,
  );
  const activeSlots = createMemo<SplitPaneSlot[]>(() => {
    const cur = windowState.layout();
    return cur.secondary ? [cur.primary, cur.secondary] : [cur.primary];
  });
  const openTicketPills = createMemo<OpenTicketPill[]>(() =>
    selectOpenTicketPills({
      tabs: workspaces.tabs(),
      desktopSpace: windowState.desktopSpace(),
      activeTab: windowState.activeWorkspaceTab(),
      selectedTicketID: signals.selectedTicketID(),
    }),
  );
  const personalWorkspaceID = createMemo(() => {
    if (!signals.selectedProjectID() || !permissions.canDevelopProject()) return undefined;
    const ideTab = workspaces
      .tabs()
      .find((tab) => tab.view === "ide" && !tab.changeID && Boolean(tab.workspaceID));
    return ideTab?.workspaceID ?? studio.studioWorkspaceID();
  });

  const [agentsInitialTarget, setAgentsInitialTarget] = createSignal<
    { kind: "agent" | "workflow"; id: string; nonce?: number } | undefined
  >(undefined);
  const [systemInitialTab, setSystemInitialTab] = createSignal<
    "topology" | "releases" | "signals" | undefined
  >(undefined);

  const openProjectSpace = (
    view: "agents" | "system",
    label: string,
    beside: boolean,
    companion?: SplitPaneSlot | null,
    leftSlot?: SplitPaneSlot,
  ) => {
    const projectID = signals.selectedProjectID();
    if (projectID) {
      windowState.openDocumentPane(
        () => workspaceActions.openWorkspaceTab({ id: `${view}:${projectID}`, view, label }),
        { beside, space: view, companion, leftSlot },
      );
    }
  };
  const openTicketBeside = (
    ticketID: string,
    companion?: SplitPaneSlot | null,
    leftSlot?: SplitPaneSlot,
  ) =>
    windowState.openDocumentPane(() => workspaceActions.selectTicket(ticketID, false, true, true), {
      beside: true,
      companion,
      leftSlot,
    });
  const openDraftBeside = (
    tabID: string,
    companion?: SplitPaneSlot | null,
    leftSlot?: SplitPaneSlot,
  ) => {
    const draftTab = workspaces.tabs().find((c) => c.view === "ticket-draft" && c.id === tabID);
    if (draftTab) {
      windowState.openDocumentPane(() => workspaceActions.activateWorkspaceTab(draftTab), {
        beside: true,
        companion,
        leftSlot,
      });
    }
  };
  async function openInboxEntry(item: InboxItem, items: readonly InboxItem[], beside: boolean) {
    await inboxState.startInboxItem(
      item,
      items.map((entry) => entry.id),
    );
    if (beside && item.ticketId) windowState.openBeside("chat", "document");
  }

  return {
    allNeedsYouItems,
    needsYouItems,
    otherProjectsNeedsYouItems,
    runningBuildCount,
    settingsAlertCount,
    activeSlots,
    openTicketPills,
    personalWorkspaceID,
    projectsLoading: () => {
      const dest = navigation?.location();
      return (
        planning.projects.loading() ||
        urlSync.desktopNavigation.pending() ||
        Boolean(dest && "projectID" in dest && dest.projectID)
      );
    },
    hasBackgroundStudioWork: () => Boolean(studio.hasPendingPrompt() || studio.activeStudioFocus()),
    agentsInitialTarget,
    systemInitialTab,
    openAgentsSpace(
      beside = false,
      companion?: SplitPaneSlot | null,
      target?: { kind: "agent" | "workflow"; id: string },
      leftSlot?: SplitPaneSlot,
    ) {
      if (target) setAgentsInitialTarget({ ...target, nonce: Date.now() });
      openProjectSpace("agents", t("desktop.agents"), beside, companion, leftSlot);
    },
    openSystemSpace(
      beside = false,
      companion?: SplitPaneSlot | null,
      initialTab?: "topology" | "releases" | "signals",
      leftSlot?: SplitPaneSlot,
    ) {
      if (initialTab) setSystemInitialTab(initialTab);
      openProjectSpace("system", t("common.system"), beside, companion, leftSlot);
    },
    openTicketBeside,
    openDraftBeside,
    openTicketPill(ticketID: string, beside = false) {
      const draftTab = workspaces
        .tabs()
        .find((tab) => tab.view === "ticket-draft" && tab.id === ticketID);
      if (draftTab) {
        windowState.openDocumentPane(() => workspaceActions.activateWorkspaceTab(draftTab), {
          beside,
        });
      } else if (beside) openTicketBeside(ticketID);
      else workspaceActions.selectTicket(ticketID, false, true, true);
    },
    closeTicketPill(ticketID: string) {
      const tab = workspaces
        .tabs()
        .find(
          (c) =>
            (c.view === "ticket" && c.ticketID === ticketID) ||
            (c.view === "ticket-draft" && c.id === ticketID),
        );
      if (tab) workspaceActions.closeWorkspaceTab(tab.id);
    },
    async openStudioOrchestrator(req: {
      focus: StudioFocus;
      message?: string | undefined;
      mode?: "build" | "plan" | undefined;
      autoSend?: boolean | undefined;
      background?: boolean | undefined;
    }) {
      if (!signals.selectedProjectID()) return;
      const trimmed = req.message?.trim();
      studio.setActiveStudioFocus(req.focus);
      if (permissions.canDevelopProject()) {
        await spaceActions.selectChatTarget(
          { kind: "coding", space: req.focus.studio === "agents" ? "agents" : "system" },
          { openDock: !req.background },
        );
        if (req.autoSend && trimmed) {
          studio.enqueuePrompt({
            text: trimmed,
            mode: req.mode ?? "build",
            focus: req.focus,
          });
          return;
        }
        composerRequests.requestComposer({ ...(trimmed ? { text: trimmed } : {}), focus: true });
        return;
      }
      await spaceActions.selectChatTarget({ kind: "orchestrator" }, { openDock: true });
      flush();
      if (req.autoSend && trimmed && input.modelRelayConfigured()) {
        await conversationCommands.sendProjectMessage(trimmed, undefined, undefined, req.focus);
        studio.setActiveStudioFocus(undefined);
        return;
      }
      composerRequests.requestComposer({ ...(trimmed ? { text: trimmed } : {}), focus: true });
    },
    async askFromHome(message: string) {
      if (!signals.selectedProjectID() || !message.trim()) return;
      await spaceActions.selectChatTarget({ kind: "orchestrator" }, { openDock: true });
      flush();
      await conversationCommands.sendProjectMessage(message.trim());
    },
    openInboxFromHome: (item: InboxItem, beside = false) =>
      openInboxEntry(item, needsYouItems(), beside),
    async openCrossProjectInboxItem(item: InboxItem, beside = false) {
      const currentProjectID = signals.selectedProjectID();
      if (currentProjectID && item.projectId !== currentProjectID) {
        signals.setCrossProjectReturn({
          projectID: currentProjectID,
          projectName: board.selectedProject()?.name ?? t("common.project"),
          target: signals.chatTarget(),
        });
      }
      await openInboxEntry(item, allNeedsYouItems(), beside);
    },
    collapseChat() {
      if (windowState.narrowViewport()) windowState.setNarrowSplitPane("primary");
      else windowState.closeChat();
    },
  };
}

function buildDesktopContext(
  props: KabiroDesktopProps & { attachmentLimits?: BootstrapAttachmentLimits | undefined },
) {
  const initialSession = untrack(() => props.session);
  const userID = initialSession.user.id;
  const navigation = useKabiroNavigation();
  const [modelRelayConfigured, setModelRelayConfigured] = createSignal(
    untrack(() => props.modelRelayConfigured),
  );
  const storePair = createDesktopWorkspaceStore(untrack(() => navigation?.location()));
  const [store, setStore] = storePair;
  const selectedProjectID = () => store.selectedProjectID;
  const planning = createProjectPlanning(() => props.session.user.id, selectedProjectID);
  const workspaces = createWorkspaceState(selectedProjectID);
  const primaryQueries = createPrimaryDesktopQueries({
    selectedProjectID,
    selectedTicketID: () => store.selectedTicketID,
    workspaces,
    setSyncError: (msg) =>
      setStore((s) => {
        s.syncError = msg;
      }),
  });
  const signals = createKabiroWorkspaceSignals(storePair, primaryQueries);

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
  const permissions = createKabiroProjectPermissions(
    () => props.session.systemManager,
    planning.memberships,
    signals.selectedProjectID,
  );
  const lifecycle = createDesktopLifecycleGuard();
  onCleanup(() => lifecycle.dispose());

  const windowState = createKabiroWindowState({
    currentWorkspaceState: workspaces.current,
    selectedProjectID: signals.selectedProjectID,
    selectedProject: () =>
      planning.projects.data()?.find((project) => project.id === signals.selectedProjectID()),
    canManageProject: permissions.canManageProject,
    saveDesktopBackground: (projectId, desktopBackgroundKey) =>
      optimisticSetProjectBackground(planning.projectsQuery, { projectId, desktopBackgroundKey }),
    setError,
  });

  const trashScope = () => {
    const projectId = signals.selectedProjectID();
    return projectId && windowState.workspaceView() === "trash" && windowState.hasPane("document")
      ? { projectId, limit: planning.trashLimit() + 1 }
      : undefined;
  };
  const trashTickets = toPlanningResult(
    createLiveQuery({
      scope: trashScope,
      readSource: (tr) => ({
        projectId: tr.projectId,
        scope: "planning",
        resourceId: tr.projectId,
      }),
      fetch: (tr, signal) => getPlanningTrash({ ...(signal ? { signal } : {}), data: [tr] }),
      staleCacheKey: () => undefined,
      fallbackError: "Unable to load planning data.",
      formatError: plainErrorFor,
    }),
    () => trashScope() !== undefined,
    (s) => s.tickets,
  );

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
  const projectSetup = initialSession.systemManager ? createProjectSetupInteraction() : undefined;

  const core: DesktopCore = {
    userID,
    systemManager: initialSession.systemManager,
    navigation,
    planning,
    workspaces,
    signals,
    ...primaryQueries,
    permissions,
    board,
    windowState,
    studio,
    conversationSelection,
    conversationState,
    projectSetup,
    setupVisible: () => projectSetup?.visible() === true,
    lifecycle,
    error,
    setError,
    pending: () => (pendingContexts()[contextKey()] ?? 0) > 0,
    mutate,
    assistantContextLoading: () =>
      Boolean(signals.selectedProjectID() && !conversationSelection.isReady()),
    assistantPending: () =>
      (pendingContexts()[conversationSelection.key()] ?? 0) > 0 ||
      isActiveTurnState(conversationState.current()?.turn?.state),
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
      } else notify.dismiss("kabiro:nav-pending");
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
    personalDraftKey: () => `ticket-draft:${props.session.user.id}:${signals.selectedProjectID()}`,
  });

  // Persist per-project chat dock & active ticket thread state.
  let hydratedProjectID: string | undefined;
  let prevProjectID: string | undefined = "__uninitialized__";
  let lastSavedSignature = "";
  createChangeEffect(
    () =>
      [
        signals.selectedProjectID(),
        windowState.agentOpen(),
        signals.chatTarget().kind === "ticket"
          ? (signals.chatTarget() as { ticketID: string }).ticketID
          : null,
      ] as const,
    ([projectID, nextChatOpen, activeThreadTicketId]) => {
      if (lifecycle.disposed) return;
      if (prevProjectID !== projectID) {
        prevProjectID = projectID;
        hydratedProjectID = undefined;
        lastSavedSignature = "";
        if (!projectID) return signals.setChatTarget({ kind: "orchestrator" });
        const saved = readStoredDesktopState(userID, projectID);
        const nextThread = saved.activeThreadTicketId ?? undefined;
        signals.setChatTarget(
          nextThread ? { kind: "ticket", ticketID: nextThread } : { kind: "orchestrator" },
        );
        if (saved.chatOpen && !untrack(windowState.narrowViewport)) {
          windowState.dockChat();
          void controllers.reads.refreshConversation(projectID, nextThread).catch(() => undefined);
        } else if (!saved.chatOpen) windowState.closeChat();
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

  return {
    bootstrap: props,
    userProfile,
    onProfileSaved: setUserProfile,
    trashTickets,
    modelRelayConfigured,
    refreshModelAvailability: async () => {
      const gen = lifecycle.beginModelAvailabilityRead();
      const value = await getModelAvailability({ data: [] });
      if (lifecycle.isCurrentModelAvailabilityRead(gen))
        setModelRelayConfigured(value.modelRelayConfigured);
    },
    browserRepository: () =>
      repositoryBrowserURL(board.selectedProject()?.repositoryUrl ?? "", props.forgeOrigins),
    core,
    agentState,
    presentation,
    controllers,
    commands,
    derived: createDesktopDerived({ core, controllers, commands, modelRelayConfigured }),
  };
}

export type DesktopContext = ReturnType<typeof buildDesktopContext>;

export function AuthenticatedKabiro(props: Bootstrap & { session: Session }) {
  seedBootstrapPlanningCache(
    untrack(() => props.session.user.id),
    untrack(() => props.initialProjects),
    untrack(() => props.initialBoard),
  );
  return (
    <KabiroReadProvider userId={props.session.user.id}>
      <KabiroWorkspace
        session={props.session}
        modelRelayConfigured={props.modelRelayConfigured}
        forgeOrigins={props.forgeOrigins}
        attachmentLimits={props.attachmentLimits}
      />
    </KabiroReadProvider>
  );
}

function KabiroWorkspace(
  props: KabiroDesktopProps & { attachmentLimits?: BootstrapAttachmentLimits | undefined },
) {
  const desktop = buildDesktopContext(props);
  return (
    <DesktopWorkspaceContext value={desktop}>
      <KabiroDesktopShell attachmentLimits={props.attachmentLimits} />
    </DesktopWorkspaceContext>
  );
}
