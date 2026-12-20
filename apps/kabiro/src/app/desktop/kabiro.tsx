import { useRouter } from "@tanstack/solid-router";
import type { Accessor, SourceAccessor } from "solid-js";
import { createMemo, createSignal, onCleanup, onSettled, untrack } from "solid-js";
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
import { plainErrorFor } from "../../shared/command-error";
import type { Bootstrap, BootstrapAttachmentLimits } from "../bootstrap/contracts";
import { t } from "../i18n/client";
import {
  optimisticSetProjectBackground,
  seedBootstrapPlanningCache,
} from "../realtime/planning-queries";
import { KabiroReadProvider } from "../realtime/read-provider";
import { createLiveQuery, createLiveQueryCache, toPlanningResult } from "../realtime/reads";
import { notify } from "../ui/toast";
import { createAssistantPresentation } from "./assistant-presentation";
import { createBoardProjection } from "./board-projection";
import { createConversationState } from "./conversation-state";
import {
  type ChatTarget,
  DesktopAssistantContext,
  DesktopShellContext,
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
  readStoredDesktopState,
  writeStoredDesktopState,
} from "./kabiro-window-state";
import { createKabiroWorkspaceCommands } from "./kabiro-workspace-commands";
import {
  createDesktopWorkspaceStore,
  createKabiroProjectPermissions,
  createKabiroWorkspaceControllers,
  type DesktopCore,
  type KabiroDesktopProps,
  useDesktopRouter,
} from "./kabiro-workspace-state";
import { createPrimaryDesktopQueries } from "./reads";
import type { OpenTicketPill } from "./top-dock";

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
  const [activeStudioFocus, setActiveStudioFocus] = createSignal<StudioFocus | undefined>(() => {
    selectedProjectID();
    return undefined;
  });

  let wakeRetries = 0;
  let wakeRetryTimer: ReturnType<typeof setTimeout> | undefined;
  const clearWakeRetry = () => {
    clearTimeout(wakeRetryTimer);
    wakeRetryTimer = undefined;
  };
  onCleanup(clearWakeRetry);

  const workspaceQuery = createLiveQuery<string | undefined, string>({
    scope: () => {
      const projectID = selectedProjectID();
      if (!projectID || !canDevelopProject()) return undefined;
      const view = windowState.workspaceVisible() ? windowState.workspaceView() : undefined;
      return view === "ide" || (windowState.agentOpen() && chatTarget().kind === "coding")
        ? projectID
        : undefined;
    },
    readSource: () => null,
    staleCacheKey: () => undefined,
    fallbackError: "",
    fetch: async (projectID, signal) => {
      const ws =
        (await startPersonalWorkspace({ data: projectID, ...(signal ? { signal } : {}) }))
          .workspaceId ?? undefined;
      wakeRetries = 0;
      clearWakeRetry();
      return ws;
    },
    onError: () => {
      if (wakeRetries >= 2 || wakeRetryTimer !== undefined) return;
      wakeRetries += 1;
      wakeRetryTimer = setTimeout(() => {
        wakeRetryTimer = undefined;
        void workspaceQuery.reload();
      }, 2_600);
    },
  });

  return {
    activeStudioFocus,
    setActiveStudioFocus,
    studioWorkspaceID: workspaceQuery.data,
    wakePersonalWorkspace: () => void workspaceQuery.reload(),
  };
}

function createDesktopDerived(input: {
  core: DesktopCore;
  controllers: ReturnType<typeof createKabiroWorkspaceControllers>;
  commands: ReturnType<typeof createKabiroWorkspaceCommands>;
  modelRelayConfigured: SourceAccessor<boolean>;
}) {
  const {
    workspaces,
    windowState,
    store,
    setStore,
    changes,
    permissions,
    studio,
    planning,
    board,
    routeProjectID,
  } = input.core;
  const { workspaceActions, inboxState, navigateTo } = input.controllers;
  const { conversationCommands, spaceActions, composerRequests } = input.commands;

  const allNeedsYouItems = createMemo<InboxItem[]>(() =>
    (inboxState.inbox.view()?.items ?? []).filter((i) => i.needsAction && i.target !== "inputs"),
  );
  const needsYouItems = createMemo<InboxItem[]>(() => {
    const pid = store.selectedProjectID;
    return allNeedsYouItems().filter((i) => !pid || i.projectId === pid);
  });
  const otherProjectsNeedsYouItems = createMemo<InboxItem[]>(() => {
    const pid = store.selectedProjectID;
    return pid ? allNeedsYouItems().filter((i) => i.projectId !== pid) : [];
  });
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
    if (draftTab)
      windowState.openDocumentPane(() => workspaceActions.activateWorkspaceTab(draftTab), {
        beside: true,
        companion,
        leftSlot,
      });
  };
  async function openInboxEntry(item: InboxItem, items: readonly InboxItem[], beside: boolean) {
    await inboxState.startInboxItem(
      item,
      items.map((e) => e.id),
    );
    if (beside && item.ticketId) windowState.openBeside("chat", "document");
  }

  return {
    allNeedsYouItems,
    needsYouItems,
    otherProjectsNeedsYouItems,
    runningBuildCount: createMemo(() => {
      const pid = store.selectedProjectID;
      return pid ? changes().filter((c) => isRunningProjectChange(c, pid)).length : 0;
    }),
    settingsAlertCount: createMemo(
      () =>
        (inboxState.inbox.view()?.items ?? []).filter(
          (i) => i.target === "inputs" && (i.needsAction || (i.unread && !i.archived)),
        ).length,
    ),
    openTicketPills: createMemo<OpenTicketPill[]>(() =>
      selectOpenTicketPills({
        tabs: workspaces.tabs(),
        desktopSpace: windowState.desktopSpace(),
        activeTab: windowState.activeWorkspaceTab(),
        selectedTicketID: store.selectedTicketID,
      }),
    ),
    personalWorkspaceID: createMemo(() => {
      if (!store.selectedProjectID || !permissions.canDevelopProject()) return undefined;
      return (
        workspaces.tabs().find((c) => c.view === "ide" && !c.changeID && Boolean(c.workspaceID))
          ?.workspaceID ?? studio.studioWorkspaceID()
      );
    }),
    projectsLoading: () => planning.projects.loading() || Boolean(routeProjectID()),
    hasBackgroundStudioWork: () => Boolean(studio.activeStudioFocus()),
    openSystemSpace(
      beside = false,
      companion?: SplitPaneSlot | null,
      initialTab?: "topology" | "releases" | "signals",
      leftSlot?: SplitPaneSlot,
    ) {
      const pid = store.selectedProjectID;
      if (!pid) return;
      windowState.openDocumentPane(
        () => {
          workspaceActions.openWorkspaceTab(
            { id: `system:${pid}`, view: "system", label: t("common.system") },
            false,
          );
          navigateTo({
            view: "system",
            projectID: pid,
            ...(initialTab ? { tab: initialTab } : {}),
          });
        },
        { beside, space: "system", companion, leftSlot },
      );
    },
    openTicketBeside,
    openDraftBeside,
    openTicketPill(ticketID: string, beside = false) {
      const draftTab = workspaces
        .tabs()
        .find((c) => c.view === "ticket-draft" && c.id === ticketID);
      if (draftTab)
        windowState.openDocumentPane(() => workspaceActions.activateWorkspaceTab(draftTab), {
          beside,
        });
      else if (beside) openTicketBeside(ticketID);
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
      autoSend?: boolean | undefined;
    }) {
      if (!store.selectedProjectID) return;
      const trimmed = req.message?.trim();
      await spaceActions.selectChatTarget({ kind: "orchestrator" }, { openDock: true });
      studio.setActiveStudioFocus(req.focus);
      if (req.autoSend && trimmed && input.modelRelayConfigured()) {
        await conversationCommands.sendProjectMessage(trimmed, undefined, req.focus);
        return void studio.setActiveStudioFocus(undefined);
      }
      composerRequests.requestComposer({ ...(trimmed ? { text: trimmed } : {}), focus: true });
    },
    async openStudioCoding(prompt: string) {
      if (!store.selectedProjectID || !permissions.canDevelopProject()) return;
      const trimmed = prompt.trim();
      await spaceActions.selectChatTarget({ kind: "coding" }, { openDock: true });
      composerRequests.requestComposer({
        ...(trimmed ? { text: trimmed, replace: true } : {}),
        focus: true,
      });
    },
    async askFromHome(message: string) {
      if (!store.selectedProjectID || !message.trim()) return;
      await spaceActions.selectChatTarget({ kind: "orchestrator" }, { openDock: true });
      await conversationCommands.sendProjectMessage(message.trim());
    },
    openInboxFromHome: (item: InboxItem, beside = false) =>
      openInboxEntry(item, needsYouItems(), beside),
    async openCrossProjectInboxItem(item: InboxItem, beside = false) {
      const currentProjectID = store.selectedProjectID;
      if (currentProjectID && item.projectId !== currentProjectID)
        setStore((s) => {
          s.crossProjectReturn = {
            projectID: currentProjectID,
            projectName: board.selectedProject()?.name ?? t("common.project"),
            target: store.chatTarget,
          };
        });
      await openInboxEntry(item, allNeedsYouItems(), beside);
    },
    collapseChat: () =>
      windowState.narrowViewport()
        ? windowState.setNarrowSplitPane("primary")
        : windowState.closeChat(),
  };
}

function buildDesktopContext(
  props: KabiroDesktopProps & { attachmentLimits?: BootstrapAttachmentLimits | undefined },
) {
  const initialSession = untrack(() => props.session);
  const userID = initialSession.user.id;
  const router = useDesktopRouter();
  const [modelRelayConfigured, setModelRelayConfigured] = createSignal(
    () => props.modelRelayConfigured,
  );
  const [store, setStore] = createDesktopWorkspaceStore(
    untrack(() => ({ projectID: router?.projectID(), ticketID: router?.ticketID() })),
  );
  const selectedProjectID = () => store.selectedProjectID;
  const assistantTicketID = () =>
    store.chatTarget.kind === "ticket" ? store.chatTarget.ticketID : undefined;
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

  const [userProfile, setUserProfile] = createSignal<UserProfileSnapshot>(() => ({
    id: props.session.user.id,
    name: props.session.user.name,
    email: props.session.user.email,
    image: props.session.user.image ?? null,
  }));
  const contextKey = () =>
    `${store.selectedProjectID ?? "none"}:${store.selectedTicketID ?? "none"}`;
  const { error, setError, pendingContexts, mutate } = createDesktopCommandState(
    contextKey,
    (cleaned, onDismiss) =>
      !cleaned
        ? notify.dismiss("kabiro:desktop-error")
        : notify.error(cleaned, {
            id: "kabiro:desktop-error",
            duration: 7_500,
            dismissible: true,
            onDismiss,
            meta: { role: "alert", className: "error-toast" },
          }),
  );
  const permissions = createKabiroProjectPermissions(
    () => props.session.systemManager,
    planning.memberships,
    selectedProjectID,
  );
  const lifecycle = createDesktopLifecycleGuard();
  onCleanup(() => lifecycle.dispose());

  let hydratedProjectID: string | undefined;
  let hydratingDesktopState = false;
  let onHydrateConversation: ((pid: string, ticketID: string | undefined) => void) | undefined;

  const windowState = createKabiroWindowState({
    currentWorkspaceState: workspaces.current,
    selectedProjectID,
    selectedProject: () => planning.projects.data()?.find((p) => p.id === store.selectedProjectID),
    chatTarget: () => store.chatTarget,
    canManageProject: permissions.canManageProject,
    saveDesktopBackground: (projectId, desktopBackgroundKey) =>
      optimisticSetProjectBackground(planning.projectsQuery, { projectId, desktopBackgroundKey }),
    setError,
    onPersistDesktopState(pid, chatOpen, activeThreadTicketId) {
      if (lifecycle.disposed || hydratingDesktopState || hydratedProjectID !== pid) return;
      writeStoredDesktopState(userID, pid, { chatOpen, activeThreadTicketId });
    },
  });

  const hydrateProjectDesktopState = (pid: string | undefined) => {
    if (lifecycle.disposed) return;
    if (!pid) {
      hydratedProjectID = undefined;
      return void setStore((s) => {
        s.chatTarget = { kind: "orchestrator" };
      });
    }
    if (hydratedProjectID === pid) return;
    hydratingDesktopState = true;
    try {
      const saved = readStoredDesktopState(userID, pid);
      const nextThread = saved.activeThreadTicketId ?? undefined;
      setStore((s) => {
        s.chatTarget = nextThread
          ? { kind: "ticket", ticketID: nextThread }
          : { kind: "orchestrator" };
      });
      if (saved.chatOpen && !untrack(windowState.narrowViewport)) {
        windowState.dockChat();
        onHydrateConversation?.(pid, nextThread);
      } else if (!saved.chatOpen) windowState.closeChat();
      windowState.syncBackground(
        untrack(() => planning.projects.data()?.find((p) => p.id === pid)),
      );
      hydratedProjectID = pid;
    } finally {
      hydratingDesktopState = false;
    }
  };
  const setSelectedProjectID = (projectID: string | undefined) => {
    const prev = untrack(() => store.selectedProjectID);
    setStore((s) => {
      s.selectedProjectID = projectID;
    });
    if (!Object.is(prev, projectID)) hydrateProjectDesktopState(projectID);
  };

  const trashQuery = createLiveQuery({
    scope: () => {
      const projectId = store.selectedProjectID;
      return projectId && windowState.workspaceView() === "trash" && windowState.hasPane("document")
        ? { projectId, limit: planning.trashLimit() + 1 }
        : undefined;
    },
    readSource: (tr) => ({ projectId: tr.projectId, scope: "planning", resourceId: tr.projectId }),
    fetch: (tr, signal) => getPlanningTrash({ ...(signal ? { signal } : {}), data: tr }),
    staleCacheKey: () => undefined,
    fallbackError: "Unable to load planning data.",
    formatError: plainErrorFor,
  });
  const trashTickets = toPlanningResult(
    trashQuery,
    () => true,
    (d) => d.tickets,
  );

  const detail = () => primaryQueries.ticketDetailQuery.data();
  const changes = () => primaryQueries.lifecycleQuery.data()?.changes ?? [];
  const attempts = () => primaryQueries.lifecycleQuery.data()?.attempts ?? [];
  const appPreviews = () => primaryQueries.lifecycleQuery.data()?.previews ?? [];
  const delivery = () => primaryQueries.deliveryQuery.data();

  const board = createBoardProjection({
    changes,
    dependencies: planning.dependencies,
    attempts,
    projects: planning.projects,
    selectedProjectID,
    projectSearchQuery: () => store.projectSearchQuery,
    tickets: planning.tickets,
    ticketLimit: planning.ticketLimit,
    history: planning.history,
    historyLimit: planning.historyLimit,
    prerequisiteTickets: planning.prerequisiteTickets,
    trashTickets,
    detail,
    epics: planning.epics,
    boardHistoryOpen: () => store.boardHistoryOpen,
  });

  const studio = createKabiroStudioState({
    selectedProjectID,
    canDevelopProject: permissions.canDevelopProject,
    chatTarget: () => store.chatTarget,
    windowState,
  });
  const conversationSelection = createConversationSelection(
    userID,
    selectedProjectID,
    assistantTicketID,
    () => "project",
  );
  let onConversationReady: (() => void) | undefined;
  const conversationState = createConversationState({
    projectID: selectedProjectID,
    ticketID: assistantTicketID,
    space: () => "project",
    selection: conversationSelection,
    onEntry(entry) {
      const parsed = epicProposalInput.safeParse(entry.payload["epicProposal"]);
      if (parsed.success && !store.epicProposals[entry.id])
        setStore((s) => {
          s.epicProposals = { ...s.epicProposals, [entry.id]: parsed.data };
        });
    },
    onReady: () => onConversationReady?.(),
  });
  const projectSetup = initialSession.systemManager ? createProjectSetupInteraction() : undefined;

  const core: DesktopCore = {
    userID,
    systemManager: initialSession.systemManager,
    planning,
    workspaces,
    store,
    setStore,
    setSelectedProjectID,
    assistantTicketID,
    detail,
    setDetail: (next) => primaryQueries.ticketDetailQuery.mutate(next),
    changes,
    attempts,
    appPreviews,
    lifecycleProjectID: () =>
      primaryQueries.lifecycleQuery.data() ? store.selectedProjectID : undefined,
    delivery,
    setDelivery: (next) => primaryQueries.deliveryQuery.mutate(next),
    clarificationOrigins: new Map(),
    ticketDrafts: new Map(),
    personalDrafts: new Map(),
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
      Boolean(store.selectedProjectID && !conversationSelection.isReady()),
    assistantPending: () =>
      (pendingContexts()[conversationSelection.key()] ?? 0) > 0 ||
      isActiveTurnState(conversationState.current()?.turn?.state),
    routeProjectID: () => router?.projectID(),
    routeView: () => router?.view(),
  };

  const agentState = createKabiroAgentState({
    core,
    sessionUserID: () => props.session.user.id,
    selectedChange: () => presentation.threadChange() ?? presentation.selectedChange(),
  });
  const presentation = createAssistantPresentation({ core, agentState });
  const controllers = createKabiroWorkspaceControllers(core, agentState, presentation, router);
  onHydrateConversation = (pid, ticketID) =>
    void controllers.reads.refreshConversation(pid, ticketID).catch(() => undefined);
  const commands = createKabiroWorkspaceCommands({
    core,
    agentState,
    presentation,
    controllers,
    personalDraftKey: () => `ticket-draft:${props.session.user.id}:${store.selectedProjectID}`,
  });
  onConversationReady = () => commands.composerRequests.flush();
  onSettled(() => hydrateProjectDesktopState(untrack(selectedProjectID)));

  const derived = createDesktopDerived({ core, controllers, commands, modelRelayConfigured });
  const refreshModelAvailability = async () => {
    const gen = lifecycle.beginModelAvailabilityRead();
    const value = await getModelAvailability();
    if (lifecycle.isCurrentModelAvailabilityRead(gen))
      setModelRelayConfigured(value.modelRelayConfigured);
  };

  return {
    shell: {
      ...core,
      bootstrap: props,
      userProfile,
      onProfileSaved: setUserProfile,
      trashTickets,
      modelRelayConfigured,
      refreshModelAvailability,
      browserRepository: () =>
        repositoryBrowserURL(board.selectedProject()?.repositoryUrl ?? "", props.forgeOrigins),
      commands,
      controllers,
      derived,
    },
    assistant: {
      conversationSelection,
      conversationState,
      agentState,
      presentation,
      assistantContextLoading: core.assistantContextLoading,
      assistantPending: core.assistantPending,
    },
  };
}

export type DesktopContext = ReturnType<typeof buildDesktopContext>;

function sharedRouterQueryCache(userId: string) {
  try {
    const ctx = useRouter({ warn: false })?.options.context;
    if (ctx && "queryCache" in ctx) {
      ctx.sessionUserId = userId;
      return ctx.queryCache;
    }
  } catch {
    /* Isolated non-routed fixture mount. */
  }
  return createLiveQueryCache();
}

export function AuthenticatedKabiro(props: Bootstrap & { session: Session }) {
  const userId = untrack(() => props.session.user.id);
  const cache = sharedRouterQueryCache(userId);
  seedBootstrapPlanningCache(
    cache,
    userId,
    untrack(() => props.initialProjects),
    untrack(() => props.initialBoard),
    { onlyIfMissing: true },
  );
  return (
    <KabiroReadProvider userId={props.session.user.id} cache={cache}>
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
    <DesktopShellContext value={desktop.shell}>
      <DesktopAssistantContext value={desktop.assistant}>
        <KabiroDesktopShell attachmentLimits={props.attachmentLimits} />
      </DesktopAssistantContext>
    </DesktopShellContext>
  );
}
