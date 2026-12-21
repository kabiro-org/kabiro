import { useRouter } from "@tanstack/solid-router";
import { createMemo, createSignal, onCleanup, onSettled, untrack } from "solid-js";
import { epicProposalInput, type StudioFocus } from "#domain/conversation";
import type { ProjectSetupFields, ProjectSetupView } from "#domain/project";
import { createWorkspaceState } from "../../coding/workspace/state";
import type { InboxItem } from "../../planning/inbox/contracts";
import { repositoryBrowserURL } from "../../planning/knowledge/source-link";
import { createProjectPlanning } from "../../planning/projects/planning";
import { isActiveTurnState } from "../../planning/tickets/client";
import type { PersonalTicketDraft, TicketDraft } from "../../planning/tickets/contracts";
import type { Session } from "../../platform/access/contracts";
import type { UserProfileSnapshot } from "../../platform/access/profile-settings";
import { startPersonalWorkspace } from "../../platform/server-functions/coding";
import { createSetupProject, getModelAvailability } from "../../platform/server-functions/platform";
import { createSettingsAction } from "../../shared/settings-action";
import type { Bootstrap, BootstrapAttachmentLimits } from "../bootstrap/contracts";
import { t } from "../i18n/client";
import { optimisticSetProjectBackground } from "../realtime/planning-queries";
import { KabiroReadProvider } from "../realtime/read-provider";
import { type AsyncRead, createAsyncRead } from "../realtime/reads";
import { notify } from "../ui/toast";
import { createAssistantPresentation } from "./assistant-presentation";
import { createBoardProjection } from "./board-projection";
import { conversationScopeKey, createConversationState } from "./conversation-state";
import {
  type ComposerRequest,
  createDesktopWorkspaceStore,
  DesktopShellContext,
  isRunningProjectChange,
  type RecentTicketPill,
  selectOpenTicketPills,
} from "./desktop-space-state";
import { createKabiroAgentState } from "./kabiro-agent-state";
import { KabiroDesktopShell } from "./kabiro-desktop-shell";
import {
  createDesktopCommandState,
  createKabiroWindowState,
  readStoredDesktopState,
  writeStoredDesktopState,
} from "./kabiro-window-state";
import { createKabiroWorkspaceCommands } from "./kabiro-workspace-commands";
import {
  createKabiroProjectPermissions,
  createKabiroWorkspaceControllers,
  type KabiroDesktopProps,
  type TicketDetail,
  useDesktopRouter,
} from "./kabiro-workspace-state";
import { createConversationRead, createPrimaryDesktopQueries } from "./reads";
import type { OpenTicketPill } from "./top-dock";

function createDesktopCore(props: KabiroDesktopProps, router: ReturnType<typeof useDesktopRouter>) {
  const initialSession = untrack(() => props.session);
  const userID = initialSession.user.id;
  const [store, setStore] = createDesktopWorkspaceStore();
  const [homeProjectID, setHomeProjectIDSignal] = createSignal<string | undefined>(
    untrack(() => router?.projectID() ?? props.initialProjects?.projects[0]?.id),
  );
  const selectedProjectID = createMemo(() => router?.projectID() ?? homeProjectID());
  const selectedTicketID = createMemo(() => router?.ticketID());
  const [ticketDetailHandle, setTicketDetailHandle] = createSignal<
    AsyncRead<TicketDetail> | undefined
  >();
  const [recentTickets, setRecentTickets] = createSignal<RecentTicketPill[]>([]);

  const recordRecentTicket = (projectID: string, ticketID: string, title: string) =>
    setRecentTickets((prev) => {
      const existing = prev.find((r) => r.projectID === projectID && r.ticketID === ticketID);
      if (existing && existing.title === title) return prev;
      return [
        ...prev.filter((r) => !(r.projectID === projectID && r.ticketID === ticketID)),
        { projectID, ticketID, title },
      ].slice(-12);
    });
  const removeRecentTicket = (projectID: string, ticketID: string) =>
    setRecentTickets((prev) =>
      prev.filter((r) => !(r.projectID === projectID && r.ticketID === ticketID)),
    );
  const registerTicketDetail = (handle: AsyncRead<TicketDetail>) => {
    setTicketDetailHandle(handle);
    return () => {
      if (untrack(ticketDetailHandle) === handle) setTicketDetailHandle(undefined);
    };
  };

  const assistantTicketID = () =>
    store.chatTarget.kind === "ticket" ? store.chatTarget.ticketID : undefined;
  const setSyncError = (msg: string) =>
    setStore((s) => {
      s.syncError = msg;
    });
  const planning = createProjectPlanning(
    selectedProjectID,
    untrack(() => ({ projects: props.initialProjects, board: props.initialBoard })),
  );
  const workspaces = createWorkspaceState(selectedProjectID);
  const primaryQueries = createPrimaryDesktopQueries({
    selectedProjectID,
    selectedTicketID,
    workspaces,
    setSyncError,
    reloadTrashedTicketIfOpen: (tid) => {
      const h = untrack(ticketDetailHandle);
      if (h?.data()?.ticket.trashedAt && h.data()?.ticket.id === tid) void h.reload();
    },
  });
  const contextKey = () => `${selectedProjectID() ?? "none"}:${selectedTicketID() ?? "none"}`;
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

  let [disposed, hydratedPID, hydrating] = [false, undefined as string | undefined, false];
  onCleanup(() => {
    disposed = true;
  });

  const windowState = createKabiroWindowState({
    currentWorkspaceState: workspaces.current,
    routeView: router?.view,
    selectedProjectID,
    selectedProject: () => planning.projects()?.find((p) => p.id === selectedProjectID()),
    chatTarget: () => store.chatTarget,
    canManageProject: permissions.canManageProject,
    saveDesktopBackground: (projectId, desktopBackgroundKey) =>
      optimisticSetProjectBackground(planning.projectsQuery, { projectId, desktopBackgroundKey }),
    setError,
    onPersistDesktopState(pid, chatOpen, activeThreadTicketId) {
      if (!disposed && !hydrating && hydratedPID === pid)
        writeStoredDesktopState(userID, pid, { chatOpen, activeThreadTicketId });
    },
  });

  const hydrateProjectState = (pid: string | undefined) => {
    if (disposed) return;
    if (!pid) {
      hydratedPID = undefined;
      return void setStore((s) => {
        s.chatTarget = { kind: "orchestrator" };
      });
    }
    if (hydratedPID === pid) return;
    hydrating = true;
    try {
      const saved = readStoredDesktopState(userID, pid);
      setStore((s) => {
        s.chatTarget = saved.activeThreadTicketId
          ? { kind: "ticket", ticketID: saved.activeThreadTicketId }
          : { kind: "orchestrator" };
      });
      if (saved.chatOpen && !untrack(windowState.narrowViewport)) windowState.dockChat();
      else if (!saved.chatOpen) windowState.closeChat();
      windowState.syncBackground(untrack(() => planning.projects()?.find((p) => p.id === pid)));
      hydratedPID = pid;
    } finally {
      hydrating = false;
    }
  };
  const setHomeProjectID = (pid: string | undefined) => {
    const prev = untrack(selectedProjectID);
    setHomeProjectIDSignal(pid);
    if (!Object.is(prev, pid)) hydrateProjectState(pid);
  };

  const detail = () => ticketDetailHandle()?.data();
  const changes = () => primaryQueries.lifecycleQuery.data()?.changes ?? [];
  const attempts = () => primaryQueries.lifecycleQuery.data()?.attempts ?? [];
  const appPreviews = () => primaryQueries.lifecycleQuery.data()?.previews ?? [];

  const board = createBoardProjection({
    changes,
    attempts,
    selectedProjectID,
    planning,
    detail,
    boardHistoryOpen: () => store.boardHistoryOpen,
  });

  const [activeStudioFocus, setActiveStudioFocus] = createSignal<StudioFocus | undefined>(() => {
    selectedProjectID();
    return undefined;
  });
  let [wakeRetries, wakeTimer] = [0, undefined as ReturnType<typeof setTimeout> | undefined];
  const clearWakeTimer = () => {
    clearTimeout(wakeTimer);
    wakeTimer = undefined;
  };
  onCleanup(clearWakeTimer);
  const studioWsQuery = createAsyncRead<string | undefined, string>({
    scope: () => {
      const pid = selectedProjectID();
      if (!pid || !permissions.canDevelopProject()) return undefined;
      const view = windowState.workspaceVisible() ? windowState.workspaceView() : undefined;
      return view === "ide" || (windowState.agentOpen() && store.chatTarget.kind === "coding")
        ? pid
        : undefined;
    },
    fallbackError: "",
    fetch: async (pid, signal) => {
      clearWakeTimer();
      return (
        (await startPersonalWorkspace({ data: pid, ...(signal ? { signal } : {}) })).workspaceId ??
        undefined
      );
    },
    onSuccess: () => {
      wakeRetries = 0;
      clearWakeTimer();
    },
    onError: () => {
      if (wakeRetries >= 2) return;
      wakeRetries += 1;
      clearWakeTimer();
      wakeTimer = setTimeout(() => {
        wakeTimer = undefined;
        void studioWsQuery.reload();
      }, 2_600);
    },
  });

  const scopeKey = () => conversationScopeKey(selectedProjectID(), assistantTicketID());
  const conversationQuery = createConversationRead({
    selectedProjectID,
    assistantTicketID,
    agentOpen: windowState.agentOpen,
    setSyncError,
    onSuccess: (v) => conversationState.onPublished(v),
  });
  const conversationState = createConversationState({
    scopeKey,
    current: conversationQuery.data,
    setCurrent: conversationQuery.mutate,
    onEntry(entry) {
      const parsed = epicProposalInput.safeParse(entry.payload["epicProposal"]);
      if (parsed.success && !store.epicProposals[entry.id])
        setStore((s) => {
          s.epicProposals = { ...s.epicProposals, [entry.id]: parsed.data };
        });
    },
  });

  const [composerRequest, setComposerRequest] = createSignal<ComposerRequest | undefined>();
  const requestComposer = (input: { text?: string; replace?: boolean; focus?: boolean }) =>
    setComposerRequest((prev) => ({
      ...input,
      focus: input.focus ?? true,
      seq: (prev?.seq ?? 0) + 1,
    }));
  const consumeComposerRequest = (seq: number) =>
    setComposerRequest((cur) => (cur?.seq === seq ? undefined : cur));

  const projectSetup = initialSession.systemManager
    ? (() => {
        const [visible, setVisible] = createSignal(false);
        const [created, setCreated] = createSignal<ProjectSetupView | undefined>(undefined);
        const mutation = createSettingsAction({
          fallbackError: t("settingsCore.setupUnavailable"),
        });
        return {
          created,
          visible,
          pending: mutation.busy,
          error: mutation.error,
          setError: mutation.setError,
          show: setVisible,
          open: () => {
            setVisible(true);
            if (!mutation.busy()) mutation.clearError();
          },
          clear: () => {
            setCreated(undefined);
            mutation.clearError();
          },
          async create(fields: ProjectSetupFields, token: string | undefined, commandID: string) {
            const result = await mutation.run(async () => {
              const next = await createSetupProject({
                data: {
                  commandID,
                  name: fields.name,
                  slug: fields.slug,
                  kind: fields.kind,
                  ...(fields.kind === "import" ? { sourceURL: fields.sourceURL } : {}),
                  ...(fields.kind === "import" && token ? { importToken: token } : {}),
                },
              });
              if (!mutation.disposed()) setCreated(next);
            });
            return result.ok;
          },
        };
      })()
    : undefined;

  return {
    userID,
    systemManager: initialSession.systemManager,
    planning,
    workspaces,
    store,
    setStore,
    setSyncError,
    selectedProjectID,
    selectedTicketID,
    setHomeProjectID,
    hydrateProjectState,
    assistantTicketID,
    ticketDetailHandle,
    registerTicketDetail,
    recentTickets,
    recordRecentTicket,
    removeRecentTicket,
    detail,
    setDetail: (next: TicketDetail | undefined) => ticketDetailHandle()?.mutate(next),
    changes,
    attempts,
    appPreviews,
    lifecycleProjectID: () =>
      primaryQueries.lifecycleQuery.data() ? selectedProjectID() : undefined,
    delivery: () => primaryQueries.deliveryQuery.data(),
    setDelivery: (next: ReturnType<typeof primaryQueries.deliveryQuery.data>) =>
      primaryQueries.deliveryQuery.mutate(next),
    clarificationOrigins: new Map<string, string | undefined>(),
    ticketDrafts: new Map<string, TicketDraft>(),
    personalDrafts: new Map<string, PersonalTicketDraft>(),
    ...primaryQueries,
    permissions,
    board,
    windowState,
    studio: {
      activeStudioFocus,
      setActiveStudioFocus,
      studioWorkspaceID: studioWsQuery.data,
      wakePersonalWorkspace: () => void studioWsQuery.reload(),
    },
    conversationScopeKey: scopeKey,
    conversationQuery,
    conversationState,
    composerRequest,
    requestComposer,
    consumeComposerRequest,
    projectSetup,
    setupVisible: () => projectSetup?.visible() === true,
    isDisposed: () => disposed,
    error,
    setError,
    pending: () => (pendingContexts()[contextKey()] ?? 0) > 0,
    mutate,
    assistantContextLoading: () =>
      Boolean(selectedProjectID() && windowState.agentOpen() && conversationQuery.loading()),
    assistantPending: () =>
      (pendingContexts()[scopeKey()] ?? 0) > 0 ||
      isActiveTurnState(conversationState.current()?.turn?.state),
    routeProjectID: () => router?.projectID(),
    routeView: () => router?.view(),
    routePageID: () => router?.pageID(),
  };
}

export type DesktopCore = ReturnType<typeof createDesktopCore>;

function buildDesktopContext(
  props: KabiroDesktopProps & { attachmentLimits?: BootstrapAttachmentLimits | undefined },
) {
  const router = useDesktopRouter();
  const [modelRelayConfigured, setModelRelayConfigured] = createSignal(
    () => props.modelRelayConfigured,
  );
  const [userProfile, setUserProfile] = createSignal<UserProfileSnapshot>(() => ({
    id: props.session.user.id,
    name: props.session.user.name,
    email: props.session.user.email,
    image: props.session.user.image ?? null,
  }));
  let modelGen = 0;

  const core = createDesktopCore(props, router);
  const agentState = createKabiroAgentState({ core, sessionUserID: () => props.session.user.id });
  const presentation = createAssistantPresentation({ core, agentState });
  const controllers = createKabiroWorkspaceControllers(core, agentState, presentation, router);
  const commands = createKabiroWorkspaceCommands({
    core,
    agentState,
    presentation,
    controllers,
    personalDraftKey: () => `ticket-draft:${props.session.user.id}:${core.selectedProjectID()}`,
  });
  onSettled(() => core.hydrateProjectState(untrack(core.selectedProjectID)));

  const {
    store,
    setStore,
    selectedProjectID,
    selectedTicketID,
    workspaces,
    windowState,
    changes,
    permissions,
    studio,
    board,
    recentTickets,
    removeRecentTicket,
  } = core;
  const { workspaceActions, inboxState, navigateTo } = controllers;
  const allNeedsYouItems = createMemo<InboxItem[]>(() =>
    (inboxState.inbox.view()?.items ?? []).filter((i) => i.needsAction && i.target !== "inputs"),
  );
  const openTicketBeside = (ticketID: string) =>
    windowState.openDocumentPane(() => workspaceActions.selectTicket(ticketID), { beside: true });
  async function openInboxEntry(item: InboxItem, beside: boolean) {
    await inboxState.startInboxItem(item);
    if (beside && item.ticketId) windowState.openBeside("chat", "document");
  }

  return {
    ...core,
    ...controllers,
    agentState,
    presentation,
    bootstrap: props,
    userProfile,
    onProfileSaved: setUserProfile,
    modelRelayConfigured,
    refreshModelAvailability: async () => {
      const gen = ++modelGen;
      const value = await getModelAvailability();
      if (!core.isDisposed() && gen === modelGen)
        setModelRelayConfigured(value.modelRelayConfigured);
    },
    browserRepository: () =>
      repositoryBrowserURL(board.selectedProject()?.repositoryUrl ?? "", props.forgeOrigins),
    commands,
    allNeedsYouItems,
    needsYouItems: createMemo<InboxItem[]>(() => {
      const pid = selectedProjectID();
      return allNeedsYouItems().filter((i) => !pid || i.projectId === pid);
    }),
    otherProjectsNeedsYouItems: createMemo<InboxItem[]>(() => {
      const pid = selectedProjectID();
      return pid ? allNeedsYouItems().filter((i) => i.projectId !== pid) : [];
    }),
    runningBuildCount: createMemo(() => {
      const pid = selectedProjectID();
      return pid ? changes().filter((c) => isRunningProjectChange(c, pid)).length : 0;
    }),
    settingsAlertCount: createMemo(
      () =>
        (inboxState.inbox.view()?.items ?? []).filter(
          (i) => i.target === "inputs" && (i.needsAction || (i.unread && !i.archived)),
        ).length,
    ),
    openTicketPills: createMemo<OpenTicketPill[]>(() => {
      const pid = selectedProjectID();
      return selectOpenTicketPills({
        tabs: workspaces.tabs(),
        recentTickets: pid ? recentTickets().filter((r) => r.projectID === pid) : [],
        desktopSpace: windowState.desktopSpace(),
        activeTab: windowState.activeWorkspaceTab(),
        selectedTicketID: selectedTicketID(),
      });
    }),
    personalWorkspaceID: createMemo(() =>
      !selectedProjectID() || !permissions.canDevelopProject()
        ? undefined
        : (workspaces.tabs().find((c) => c.view === "ide" && !c.changeID && c.workspaceID)
            ?.workspaceID ?? studio.studioWorkspaceID()),
    ),
    openSystemSpace(beside = false, initialTab?: "topology" | "releases" | "signals") {
      const pid = selectedProjectID();
      if (!pid) return;
      windowState.openDocumentPane(
        () => {
          windowState.setEphemeralActive(false);
          windowState.openStageTab("system");
          navigateTo({
            view: "system",
            projectID: pid,
            ...(initialTab ? { tab: initialTab } : {}),
          });
        },
        { beside, space: "system" },
      );
    },
    openTicketBeside,
    openTicketPill(ticketID: string, beside = false) {
      const draft = workspaces.tabs().find((c) => c.view === "ticket-draft" && c.id === ticketID);
      if (draft)
        windowState.openDocumentPane(() => workspaceActions.activateWorkspaceTab(draft), {
          beside,
        });
      else if (beside) openTicketBeside(ticketID);
      else workspaceActions.selectTicket(ticketID);
    },
    closeTicketPill(ticketID: string) {
      const draft = workspaces.tabs().find((c) => c.view === "ticket-draft" && c.id === ticketID);
      if (draft) return workspaceActions.closeWorkspaceTab(draft.id);
      const pid = selectedProjectID();
      if (pid) removeRecentTicket(pid, ticketID);
      if (selectedTicketID() === ticketID && windowState.workspaceView() === "ticket")
        workspaceActions.openBoard();
    },
    async openStudioOrchestrator(req: {
      focus: StudioFocus;
      message?: string | undefined;
      autoSend?: boolean | undefined;
    }) {
      if (!selectedProjectID()) return;
      const trimmed = req.message?.trim();
      await commands.spaceActions.selectChatTarget({ kind: "orchestrator" }, { openDock: true });
      studio.setActiveStudioFocus(req.focus);
      if (req.autoSend && trimmed && modelRelayConfigured()) {
        await commands.conversationCommands.sendProjectMessage(trimmed, undefined, req.focus);
        return void studio.setActiveStudioFocus(undefined);
      }
      core.requestComposer({ ...(trimmed ? { text: trimmed } : {}), focus: true });
    },
    async openStudioCoding(prompt: string) {
      if (!selectedProjectID() || !permissions.canDevelopProject()) return;
      const trimmed = prompt.trim();
      await commands.spaceActions.selectChatTarget({ kind: "coding" }, { openDock: true });
      core.requestComposer({ ...(trimmed ? { text: trimmed, replace: true } : {}), focus: true });
    },
    async askFromHome(message: string) {
      if (!selectedProjectID() || !message.trim()) return;
      await commands.spaceActions.selectChatTarget({ kind: "orchestrator" }, { openDock: true });
      await commands.conversationCommands.sendProjectMessage(message.trim());
    },
    openInboxFromHome: (item: InboxItem, beside = false) => openInboxEntry(item, beside),
    async openCrossProjectInboxItem(item: InboxItem, beside = false) {
      const pid = selectedProjectID();
      if (pid && item.projectId !== pid)
        setStore((s) => {
          s.crossProjectReturn = {
            projectID: pid,
            projectName: board.selectedProject()?.name ?? t("common.project"),
            target: store.chatTarget,
          };
        });
      await openInboxEntry(item, beside);
    },
  };
}

export type DesktopContext = ReturnType<typeof buildDesktopContext>;

function KabiroWorkspace(
  props: KabiroDesktopProps & { attachmentLimits?: BootstrapAttachmentLimits | undefined },
) {
  return (
    <DesktopShellContext value={buildDesktopContext(props)}>
      <KabiroDesktopShell attachmentLimits={props.attachmentLimits} />
    </DesktopShellContext>
  );
}

export function AuthenticatedKabiro(props: Bootstrap & { session: Session }) {
  const userId = untrack(() => props.session.user.id);
  try {
    const ctx = useRouter({ warn: false })?.options.context;
    if (ctx && "sessionUserId" in ctx) ctx.sessionUserId = userId;
  } catch {}
  return (
    <KabiroReadProvider userId={props.session.user.id}>
      <KabiroWorkspace
        session={props.session}
        modelRelayConfigured={props.modelRelayConfigured}
        forgeOrigins={props.forgeOrigins}
        attachmentLimits={props.attachmentLimits}
        initialProjects={props.initialProjects}
        initialBoard={props.initialBoard}
      />
    </KabiroReadProvider>
  );
}
