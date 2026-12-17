import type { Accessor, SourceAccessor } from "solid-js";
import { createMemo, createSignal, flush, onCleanup, onSettled, untrack } from "solid-js";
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

const sleepAbortable = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });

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
  const [hasPendingPrompt, setHasPendingPrompt] = createSignal(() => {
    selectedProjectID();
    return false;
  });
  let promptHandler: ((prompt: StudioQueuedPromptState) => boolean) | undefined;
  let pendingPrompt: { projectID: string; prompt: StudioQueuedPromptState } | undefined;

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
      for (let attempt = 0; attempt < 5; attempt++) {
        if (signal?.aborted) return undefined;
        try {
          return (await startPersonalWorkspace({ data: [projectID] })).workspaceId ?? undefined;
        } catch (cause) {
          if (attempt === 4 || signal?.aborted) throw cause;
          await sleepAbortable(3_000, signal);
        }
      }
      return undefined;
    },
  });

  return {
    activeStudioFocus,
    setActiveStudioFocus,
    studioWorkspaceID: workspaceQuery.data,
    hasPendingPrompt,
    enqueuePrompt(prompt: StudioQueuedPromptState) {
      const projectID = untrack(selectedProjectID);
      if (!projectID) return;
      if (promptHandler?.(prompt)) {
        pendingPrompt = undefined;
        return void setHasPendingPrompt(false);
      }
      pendingPrompt = { projectID, prompt };
      setHasPendingPrompt(true);
    },
    registerPromptHandler(handler: (prompt: StudioQueuedPromptState) => boolean) {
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
    },
    wakePersonalWorkspace: () => void workspaceQuery.reload(),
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
    (inboxState.inbox.view()?.items ?? []).filter((i) => i.needsAction && i.target !== "inputs"),
  );
  const needsYouItems = createMemo<InboxItem[]>(() => {
    const pid = signals.selectedProjectID();
    return allNeedsYouItems().filter((i) => !pid || i.projectId === pid);
  });
  const otherProjectsNeedsYouItems = createMemo<InboxItem[]>(() => {
    const pid = signals.selectedProjectID();
    return pid ? allNeedsYouItems().filter((i) => i.projectId !== pid) : [];
  });
  const runningBuildCount = createMemo(() => {
    const pid = signals.selectedProjectID();
    return pid ? signals.changes().filter((c) => isRunningProjectChange(c, pid)).length : 0;
  });
  const settingsAlertCount = createMemo(
    () =>
      (inboxState.inbox.view()?.items ?? []).filter(
        (i) => i.target === "inputs" && (i.needsAction || (i.unread && !i.archived)),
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
      .find((c) => c.view === "ide" && !c.changeID && Boolean(c.workspaceID));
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
    const pid = signals.selectedProjectID();
    if (pid)
      windowState.openDocumentPane(
        () => workspaceActions.openWorkspaceTab({ id: `${view}:${pid}`, view, label }),
        { beside, space: view, companion, leftSlot },
      );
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
        if (req.autoSend && trimmed)
          return studio.enqueuePrompt({
            text: trimmed,
            mode: req.mode ?? "build",
            focus: req.focus,
          });
      } else {
        await spaceActions.selectChatTarget({ kind: "orchestrator" }, { openDock: true });
        flush();
        if (req.autoSend && trimmed && input.modelRelayConfigured()) {
          await conversationCommands.sendProjectMessage(trimmed, undefined, undefined, req.focus);
          return void studio.setActiveStudioFocus(undefined);
        }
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
      if (currentProjectID && item.projectId !== currentProjectID)
        signals.setCrossProjectReturn({
          projectID: currentProjectID,
          projectName: board.selectedProject()?.name ?? t("common.project"),
          target: signals.chatTarget(),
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
  let hydratedProjectID: string | undefined;
  let hydratingDesktopState = false;
  const persistDesktopState = () => {
    const pid = untrack(signals.selectedProjectID);
    if (lifecycle.disposed || hydratingDesktopState || !pid || hydratedProjectID !== pid) return;
    const target = untrack(signals.chatTarget);
    writeStoredDesktopState(userID, pid, {
      chatOpen: untrack(windowState.agentOpen),
      activeThreadTicketId: target.kind === "ticket" ? target.ticketID : null,
    });
  };
  const hydrateProjectDesktopState = (pid: string | undefined) => {
    if (lifecycle.disposed) return;
    if (!pid) {
      hydratedProjectID = undefined;
      return void signals.setChatTarget({ kind: "orchestrator" });
    }
    if (hydratedProjectID === pid) return;
    hydratingDesktopState = true;
    try {
      const saved = readStoredDesktopState(userID, pid);
      const nextThread = saved.activeThreadTicketId ?? undefined;
      signals.setChatTarget(
        nextThread ? { kind: "ticket", ticketID: nextThread } : { kind: "orchestrator" },
      );
      if (saved.chatOpen && !untrack(windowState.narrowViewport)) {
        windowState.dockChat();
        void controllers.reads.refreshConversation(pid, nextThread).catch(() => undefined);
      } else if (!saved.chatOpen) windowState.closeChat();
      hydratedProjectID = pid;
    } finally {
      hydratingDesktopState = false;
    }
  };
  const signals = createKabiroWorkspaceSignals(storePair, primaryQueries, {
    onProjectChange: hydrateProjectDesktopState,
    onChatTargetChange: persistDesktopState,
  });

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
    signals.selectedProjectID,
  );
  const lifecycle = createDesktopLifecycleGuard();
  onCleanup(() => lifecycle.dispose());

  const windowState = createKabiroWindowState({
    currentWorkspaceState: workspaces.current,
    selectedProjectID: signals.selectedProjectID,
    selectedProject: () =>
      planning.projects.data()?.find((p) => p.id === signals.selectedProjectID()),
    canManageProject: permissions.canManageProject,
    saveDesktopBackground: (projectId, desktopBackgroundKey) =>
      optimisticSetProjectBackground(planning.projectsQuery, { projectId, desktopBackgroundKey }),
    setError,
    onChatOpenChange: persistDesktopState,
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
        signals.setEpicProposals((cur) => ({ ...cur, [entry.id]: parsed.data }));
    },
    onReady: () => queueMicrotask(() => commands.composerRequests.flush()),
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
    onPending: (isPending) =>
      isPending
        ? notify.loading(t("desktop.openingLinkedView"), {
            id: "kabiro:nav-pending",
            duration: Infinity,
            dismissible: false,
            meta: { role: "status", className: "sync-notice", transient: true },
          })
        : notify.dismiss("kabiro:nav-pending"),
    onFailure: (message, onAction) =>
      !message
        ? notify.dismiss("kabiro:nav-failure")
        : notify.error(message === unavailableLink ? t("desktop.unavailableLink") : message, {
            id: "kabiro:nav-failure",
            duration: Infinity,
            dismissible: true,
            action: { label: t("desktop.retryLink"), onAction },
            meta: { role: "alert", className: "sync-notice" },
          }),
  });
  const commands = createKabiroWorkspaceCommands({
    core,
    agentState,
    presentation,
    controllers,
    personalDraftKey: () => `ticket-draft:${props.session.user.id}:${signals.selectedProjectID()}`,
  });

  onSettled(() => hydrateProjectDesktopState(untrack(signals.selectedProjectID)));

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
  return (
    <DesktopWorkspaceContext value={buildDesktopContext(props)}>
      <KabiroDesktopShell attachmentLimits={props.attachmentLimits} />
    </DesktopWorkspaceContext>
  );
}
