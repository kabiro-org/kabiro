import { useMatches, useNavigate, useSearch } from "@tanstack/solid-router";
import { createMemo, createSignal, onCleanup, onSettled, untrack } from "solid-js";
import type { ContextItem } from "#domain/conversation";
import { type BoardStage, ticketBoardStage, ticketBoardStatusCode } from "#domain/interface";
import type { ProjectSetupFields, ProjectSetupView } from "#domain/project";
import {
  dependencyWouldCycle,
  type PrerequisiteView,
  prerequisiteIsDelivered,
} from "#domain/ticket";
import { createPersonalCodingController } from "../../coding/workspace/personal-coding-state";
import { createInboxClient, revealInboxSource } from "../../planning/inbox/client";
import type { InboxItem } from "../../planning/inbox/contracts";
import { createProjectPlanning } from "../../planning/projects/planning";
import { isActiveTurnState } from "../../planning/tickets/client";
import type { PersonalTicketDraft, Ticket, TicketDraft } from "../../planning/tickets/contracts";
import type { Session } from "../../platform/access/contracts";
import type { UserProfileSnapshot } from "../../platform/access/profile-settings";
import { rpc } from "../../platform/rpc/client";
import { createChangeEffect } from "../../shared/change-effect";
import { plainErrorMessage } from "../../shared/command-error";
import { createSettingsAction } from "../../shared/settings-action";
import type { Bootstrap, BootstrapAttachmentLimits } from "../bootstrap/contracts";
import { resolvedLocale, t } from "../i18n/client";
import { isUuid, type KabiroRouteView } from "../navigation/params";
import { createAsyncRead, runOptimistic } from "../realtime/reads";
import { notify } from "../ui/toast";
import { createAssistantPresentation } from "./assistant-presentation";
import { createComposerQueueStore } from "./companion-context";
import { conversationScopeKey, createConversationState } from "./conversation-state";
import {
  type ComposerRequest,
  createDesktopWorkspaceStore,
  DesktopShellContext,
  type KabiroDesktopProps,
  type RecentTicketPill,
  sessionSelectionKey,
} from "./desktop-space-state";
import { createKabiroAgentState } from "./kabiro-agent-state";
import { KabiroDesktopShell } from "./kabiro-desktop-shell";
import {
  createKabiroNavigation,
  createKabiroWindowState,
  createProjectPanes,
  type KabiroNavigation,
  readStoredDesktopState,
  routeViewToWorkspaceView,
  writeStoredDesktopState,
} from "./kabiro-window-state";
import { createKabiroWorkspaceCommands } from "./kabiro-workspace-commands";
import {
  createConversationRead,
  createDesktopReads,
  createPrimaryDesktopQueries,
  type DesktopReads,
} from "./reads";
import type { DockSplitPayload } from "./top-dock";

const inboxSourceSelector = (i: InboxItem) =>
  i.target === "coding" && i.targetId
    ? `#coding-message-${CSS.escape(i.targetId)}`
    : i.target === "conversation" && i.targetId
      ? `#conversation-entry-${i.targetId}`
      : ".agent-panel";

function useDesktopRouter() {
  const [navigate, matches, search] = [
    useNavigate(),
    useMatches(),
    useSearch({ from: "__root__" }),
  ];
  const leaf = createMemo(() => matches().at(-1));
  const paramUuid = (key: string) =>
    createMemo(() => {
      const id = ((leaf()?.params ?? {}) as Record<string, unknown>)[key];
      return isUuid(id) ? id : undefined;
    });
  return {
    view: createMemo<KabiroRouteView | undefined>(() => leaf()?.staticData?.view),
    search,
    projectID: paramUuid("projectId"),
    ticketID: paramUuid("ticketId"),
    navigate,
  };
}

function createInboxController(
  core: DesktopCore,
  reads: DesktopReads,
  getNav: () => KabiroNavigation,
) {
  const inbox = createInboxClient();
  const [inboxFeedbackID, setInboxFeedbackID] = createSignal<string | undefined>();
  let [opening, navAbort] = [false, undefined as AbortController | undefined];
  onCleanup(() => navAbort?.abort());

  const routeInbox = async (item: InboxItem, convTarget: boolean, nav: KabiroNavigation) => {
    const keepDocked = core.windowState.agentOpen();
    if (item.ticketId) await nav.selectTicket(item.ticketId, !convTarget, true, item.projectId);
    else await nav.openBoard(true, item.projectId);
    core.setStore((s) => {
      if (!convTarget) s.islandMode = "idle";
      else {
        s.chatTarget = item.ticketId
          ? { kind: "ticket", ticketID: item.ticketId }
          : { kind: "orchestrator" };
        if (!item.ticketId && item.targetId) s.session = { kind: "session", id: item.targetId };
        s.islandMode = keepDocked ? "idle" : "peek";
      }
    });
    if (convTarget && keepDocked) core.windowState.dockChat();
  };

  const loadInbox = async (
    item: InboxItem,
    convTarget: boolean,
    signal: AbortSignal,
    reads: DesktopReads,
  ) => {
    if (convTarget) await reads.refreshConversation(item.projectId, item.ticketId ?? undefined);
    else if (item.target === "review") setInboxFeedbackID(item.targetId ?? undefined);
    if (item.ticketId) await reads.refreshTicketDetail(item.ticketId);
    if (signal.aborted) return;
    await revealInboxSource(inboxSourceSelector(item), signal);
    if (item.unread) await inbox.mark(item, "read");
  };

  async function startInboxItem(item: InboxItem) {
    if (opening) return;
    opening = true;
    navAbort?.abort();
    const convTarget = item.target === "conversation" || item.target === "coding";
    const ac = new AbortController();
    navAbort = ac;
    const nav = getNav();
    try {
      if (core.windowState.narrowViewport() && !convTarget) core.windowState.closeChat();
      if (core.selectedProjectID() !== item.projectId) {
        await nav.selectProject(item.projectId, true, convTarget || !item.ticketId);
        if (ac.signal.aborted) return;
      }
      await routeInbox(item, convTarget, nav);
      if (!ac.signal.aborted) await loadInbox(item, convTarget, ac.signal, reads);
    } catch (cause) {
      if (!ac.signal.aborted)
        core.setError(
          cause instanceof Error
            ? plainErrorMessage(cause.message)
            : t("desktop.errInboxSourceCouldNotOpen"),
        );
    } finally {
      opening = false;
    }
  }

  return {
    inbox,
    inboxFeedbackID,
    setInboxFeedbackID,
    abortInboxNav: () => navAbort?.abort(),
    startInboxItem,
  };
}

function createProjectSetup() {
  const [visible, setVisible] = createSignal(false);
  const [initialKind, setInitialKind] = createSignal<"starter" | "import">("starter");
  const mutation = createSettingsAction({ fallbackError: t("settingsCore.setupUnavailable") });
  return {
    visible,
    initialKind,
    pending: mutation.busy,
    error: mutation.error,
    setError: mutation.setError,
    show: setVisible,
    open(kind: "starter" | "import" = "starter") {
      setInitialKind(kind);
      setVisible(true);
      if (!mutation.busy()) mutation.clearError();
    },
    clear() {
      mutation.clearError();
    },
    async create(
      fields: ProjectSetupFields,
      token: string | undefined,
    ): Promise<ProjectSetupView | undefined> {
      let created: ProjectSetupView | undefined;
      const result = await mutation.run(async () => {
        created = await rpc.createSetupProject({
          name: fields.name,
          slug: fields.slug,
          kind: fields.kind,
          ...(fields.kind === "import" ? { sourceURL: fields.sourceURL } : {}),
          ...(fields.kind === "import" && token ? { importToken: token } : {}),
          ...(fields.kind === "import" ? { autoSetup: true } : {}),
        });
      });
      return result.ok && !mutation.disposed() ? created : undefined;
    },
  };
}

function createDesktopCore(props: KabiroDesktopProps, router: ReturnType<typeof useDesktopRouter>) {
  const initialSession = untrack(() => props.session);
  const userID = initialSession.user.id;
  const [store, setStore] = createDesktopWorkspaceStore();
  const [dockSplitDrag, setDockSplitDrag] = createSignal<DockSplitPayload | undefined>(undefined);
  const [homeProjectID, setHomeProjectIDSignal] = createSignal<string | undefined>(
    untrack(() => router.projectID() ?? props.initialProjects?.projects[0]?.id),
  );
  const selectedProjectID = createMemo(() => router.projectID() ?? homeProjectID());
  const selectedTicketID = createMemo(() => router.ticketID());
  const [recentTickets, setRecentTickets] = createSignal<RecentTicketPill[]>([]);
  const recordRecentTicket = (projectID: string, ticketID: string, title: string) =>
    setRecentTickets((prev) => {
      if (prev.find((r) => r.projectID === projectID && r.ticketID === ticketID)?.title === title)
        return prev;
      return [
        ...prev.filter((r) => !(r.projectID === projectID && r.ticketID === ticketID)),
        { projectID, ticketID, title },
      ].slice(-12);
    });
  const removeRecentTicket = (projectID: string, ticketID: string) =>
    setRecentTickets((prev) =>
      prev.filter((r) => !(r.projectID === projectID && r.ticketID === ticketID)),
    );

  const assistantTicketID = () =>
    store.chatTarget.kind === "ticket" ? store.chatTarget.ticketID : undefined;
  const planning = createProjectPlanning(
    selectedProjectID,
    untrack(() => ({ projects: props.initialProjects, board: props.initialBoard })),
  );
  const panes = createProjectPanes(selectedProjectID);
  const primaryQueries = createPrimaryDesktopQueries({
    selectedProjectID,
    selectedTicketID,
    panes,
    recordRecentTicket,
  });
  const contextKey = () => `${selectedProjectID() ?? "none"}:${selectedTicketID() ?? "none"}`;
  const { error, setError, pendingContexts, mutate } = createSettingsAction({
    scope: contextKey,
    onErrorChange: (cleaned, onDismiss) =>
      !cleaned
        ? notify.dismiss("kabiro:desktop-error")
        : notify.error(cleaned, {
            id: "kabiro:desktop-error",
            duration: 7_500,
            dismissible: true,
            onDismiss,
            meta: { role: "alert", className: "error-toast" },
          }),
  });
  const hasMembership = (
    pid: string | undefined,
    pred: (m: { projectId: string; role: string; manageProject: boolean }) => boolean,
  ) =>
    props.session.systemManager ||
    Boolean(pid && planning.memberships()?.some((m) => m.projectId === pid && pred(m)));
  const permissions = {
    canManageProject: () => hasMembership(selectedProjectID(), (m) => m.manageProject),
    canDevelopProject: () => hasMembership(selectedProjectID(), (m) => m.role === "developer"),
    canManageSettingsProject: (pid: string | undefined) =>
      hasMembership(pid, (m) => m.manageProject),
    canDevelopSettingsProject: (pid: string | undefined) =>
      hasMembership(pid, (m) => m.role === "developer"),
  };

  let [disposed, hydratedPID, hydrating] = [false, undefined as string | undefined, false];
  onCleanup(() => {
    disposed = true;
  });

  const windowState = createKabiroWindowState({
    routeView: router.view,
    routeSearch: router.search,
    canDevelopProject: permissions.canDevelopProject,
    selectedProjectID,
    selectedProject: () => planning.projects()?.find((p) => p.id === selectedProjectID()),
    chatTarget: () => store.chatTarget,
    canManageProject: permissions.canManageProject,
    saveDesktopBackground: (projectId, desktopBackgroundKey) =>
      runOptimistic(
        planning.projectsQuery,
        (prev) => ({
          ...prev,
          projects: prev.projects.map((p) =>
            p.id === projectId ? { ...p, desktopBackgroundKey } : p,
          ),
        }),
        () => rpc.setProjectBackground({ projectId, desktopBackgroundKey }),
        (cur, updated) => ({
          ...cur,
          projects: cur.projects.map((p) => (p.id === updated.id ? updated : p)),
        }),
      ),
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
        s.session = { kind: "latest" };
        s.islandMode = "idle";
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

  const detail = primaryQueries.ticketDetailQuery.data;
  const changes = () => primaryQueries.lifecycleQuery.data()?.changes ?? [];
  const attempts = () => primaryQueries.lifecycleQuery.data()?.attempts ?? [];
  const appPreviews = () => primaryQueries.lifecycleQuery.data()?.previews ?? [];
  const scopedTickets = createMemo<Ticket[]>(() => [
    ...((planning.tickets() as Ticket[] | undefined)?.slice(0, planning.ticketLimit()) ?? []),
    ...((planning.history() as Ticket[] | undefined)?.slice(0, planning.historyLimit()) ?? []),
  ]);
  const boardTicketIndex = createMemo(
    () =>
      new Map(
        [
          ...scopedTickets(),
          ...((planning.prerequisiteTickets() as Ticket[] | undefined) ?? []),
        ].map((tk) => [tk.id, tk]),
      ),
  );
  const selectedExternalTicket = createMemo(() => {
    const selected = detail()?.ticket;
    return selected && !boardTicketIndex().has(selected.id) ? selected : undefined;
  });
  const ticketList = createMemo(() => {
    const base = [...boardTicketIndex().values()];
    const external = selectedExternalTicket();
    return external ? [...base, external] : base;
  });
  const ticketIndex = createMemo(() => ({ byID: new Map(ticketList().map((tk) => [tk.id, tk])) }));
  const changesByTicket = createMemo(() => new Map(changes().map((c) => [c.id, c])));
  const changeFor = (ticketID: string) => changesByTicket().get(ticketID);
  const prerequisitesByTicket = createMemo(() => {
    const byId = ticketIndex().byID;
    const result = new Map<string, PrerequisiteView[]>();
    for (const edge of planning.dependencies() ?? []) {
      const tk = byId.get(edge.prerequisiteId);
      if (!tk) continue;
      const list = result.get(edge.ticketId) ?? [];
      list.push({
        id: tk.id,
        title: tk.title,
        state: tk.state,
        delivered: prerequisiteIsDelivered({
          ticketState: tk.state,
          deliveryState: changeFor(tk.id)?.deliveryState,
        }),
      });
      result.set(edge.ticketId, list);
    }
    return result;
  });
  const prerequisitesFor = (ticketID: string) => prerequisitesByTicket().get(ticketID) ?? [];
  const stageInput = (tk: Ticket) => {
    const c = changeFor(tk.id);
    return {
      ticketState: tk.state,
      changeState: c?.state,
      verificationState: c?.verificationState,
      buildTurnState: c?.buildTurnState,
      buildTurnPurpose: c?.buildTurnPurpose,
    };
  };
  const lane = (tk: Ticket): BoardStage | "history" => ticketBoardStage(stageInput(tk));
  const board = {
    selectedProject: createMemo(() =>
      (planning.projects() ?? []).find((p) => p.id === selectedProjectID()),
    ),
    ticketList,
    ticketIndex,
    changeFor,
    stagingRuntimeFor: (projectID: string) =>
      attempts().find(
        (a) =>
          a.projectId === projectID &&
          a.runtimeKind === "staging" &&
          a.currentStaging === true &&
          !["stopped", "failed"].includes(a.state),
      ),
    epicList: () => planning.epics() ?? [],
    prerequisitesFor,
    dependencyCandidates(ticketID: string) {
      const edges = planning.dependencies() ?? [];
      const linked = new Set(
        edges.filter((e) => e.ticketId === ticketID).map((e) => e.prerequisiteId),
      );
      return ticketList()
        .filter(
          (tk) =>
            tk.id !== ticketID &&
            !linked.has(tk.id) &&
            !dependencyWouldCycle(edges, ticketID, tk.id),
        )
        .sort((a, b) => a.title.localeCompare(b.title));
    },
    blockersFor: (ticketID: string) => prerequisitesFor(ticketID).filter((p) => !p.delivered),
    historyTickets: createMemo(() => scopedTickets().filter((tk) => lane(tk) === "history")),
    boardStatus: (tk: Ticket) => ticketBoardStatusCode(stageInput(tk)),
    scopedTickets,
    lane,
  };

  const resetOnProject = <T,>(init: () => T) =>
    createSignal<T>(() => {
      selectedProjectID();
      return init();
    });
  const [activeContextItem, setActiveContextItem] = resetOnProject<ContextItem | undefined>(
    () => undefined,
  );
  const [pinnedContextItems, setPinnedContextItems] = resetOnProject<ContextItem[]>(() => []);
  const [dismissedPassiveKeys, setDismissedPassiveKeys] = resetOnProject<ReadonlySet<string>>(
    () => new Set(),
  );
  const [codingDraftRequest, setCodingDraftRequest] = resetOnProject<
    | {
        readonly seq: number;
        readonly text: string;
        readonly contextItem?: ContextItem | undefined;
      }
    | undefined
  >(() => undefined);
  const [ideBridge, setIdeBridge] = createSignal<
    | {
        readonly activeFile: () => string | undefined;
        readonly workspaceFiles: () => readonly string[];
        readonly openFile: (path: string, line?: number, opts?: { openDiff?: boolean }) => void;
        readonly onAgentTurnComplete: () => void;
        readonly draftRequest: () =>
          | {
              readonly seq: number;
              readonly text: string;
              readonly contextItem?: ContextItem | undefined;
            }
          | undefined;
        readonly consumeDraftRequest: (seq: number) => void;
      }
    | undefined
  >(undefined);

  let wakeRetries = 0;
  let wakeTimer: ReturnType<typeof setTimeout> | undefined;
  const clearWakeTimer = () => {
    if (wakeTimer !== undefined) {
      clearTimeout(wakeTimer);
      wakeTimer = undefined;
    }
  };
  onCleanup(clearWakeTimer);
  createChangeEffect(
    () => [selectedProjectID(), windowState.desktopSpace() === "ide"] as const,
    () => {
      wakeRetries = 0;
      clearWakeTimer();
    },
  );
  const studioWsQuery = createAsyncRead<string | undefined, string>({
    scope: () => {
      const pid = selectedProjectID();
      return pid && permissions.canDevelopProject() && windowState.desktopSpace() === "ide"
        ? pid
        : undefined;
    },
    fallbackError: "",
    fetch: async (pid, signal) =>
      (await rpc.startPersonalWorkspace(pid, signal)).workspaceId ?? undefined,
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

  const scopeKey = () =>
    conversationScopeKey(
      selectedProjectID(),
      assistantTicketID(),
      assistantTicketID() ? undefined : sessionSelectionKey(store.session),
    );
  const conversationActive = () => windowState.agentOpen() || store.islandMode === "peek";
  const [threadSwitcherOpen, setThreadSwitcherOpen] = createSignal(false);
  const conversationQuery = createConversationRead({
    selectedProjectID,
    assistantTicketID,
    session: () => store.session,
    conversationActive,
    onSuccess: (v) => conversationState.onPublished(v),
  });
  const sessionsQuery = createAsyncRead({
    scope: () =>
      conversationActive() || threadSwitcherOpen() ? selectedProjectID() || undefined : undefined,
    dedupeKey: (pid) => `conversations:${pid}`,
    readSource: (projectId) => ({
      projectId,
      scope: "conversation" as const,
      resourceId: projectId,
    }),
    fetch: (projectId, signal) => rpc.listConversations(projectId, signal),
    fallbackError: "",
  });
  const conversationState = createConversationState({
    scopeKey,
    current: conversationQuery.data,
    setCurrent: conversationQuery.mutate,
  });

  let nextComposerSeq = 0;
  const [composerRequest, setComposerRequest] = createSignal<ComposerRequest | undefined>();
  const composerQueue = createComposerQueueStore();
  createChangeEffect(
    () => [windowState.desktopSpace(), selectedTicketID(), selectedProjectID()] as const,
    () => setDismissedPassiveKeys(new Set<string>()),
    { defer: true },
  );

  const [openingSandbox, setOpeningSandbox] = createSignal(false);
  const openPersonalSandbox = async (): Promise<string | undefined> => {
    if (openingSandbox()) return undefined;
    setOpeningSandbox(true);
    try {
      const res = await rpc.openPersonalSandbox({ locale: resolvedLocale() });
      void planning.projectsQuery.reload();
      return res.projectID;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t("settingsCore.setupUnavailable"));
      return undefined;
    } finally {
      setOpeningSandbox(false);
    }
  };

  const publicCore = {
    selectedProjectID,
    selectedTicketID,
    routeProjectID: () => router.projectID(),
    assistantTicketID,
    store,
    setStore,
    planning,
    board,
    panes,
    windowState,
    permissions,
    studio: {
      activeContextItem,
      setActiveContextItem,
      pinnedContextItems,
      pinContextItem: (item: ContextItem) =>
        setPinnedContextItems((prev) =>
          prev.some((p) => p.kind === item.kind && p.id === item.id)
            ? prev
            : [...prev, item].slice(-6),
        ),
      removePinnedContextItem: (key: string) =>
        setPinnedContextItems((prev) => prev.filter((p) => `${p.kind}:${p.id}` !== key)),
      clearPinnedContextItems: () => setPinnedContextItems([]),
      dismissPassiveContext: (key: string) =>
        setDismissedPassiveKeys((prev) => new Set([...prev, key])),
      restorePassiveContext: (key: string) =>
        setDismissedPassiveKeys((prev) => {
          if (!prev.has(key)) return prev;
          const next = new Set(prev);
          next.delete(key);
          return next;
        }),
      resetDismissedPassive: () => setDismissedPassiveKeys(new Set<string>()),
      isPassiveDismissed: (key: string) => dismissedPassiveKeys().has(key),
      studioWorkspaceID: studioWsQuery.data,
      wakePersonalWorkspace: () => void studioWsQuery.reload(),
    },
    ideBridge,
    setIdeBridge,
    dockSplitDrag,
    setDockSplitDrag,
    codingDraftRequest,
    requestCodingDraft: (text: string, contextItem?: ContextItem) =>
      setCodingDraftRequest({
        seq: ++nextComposerSeq,
        text,
        ...(contextItem ? { contextItem } : {}),
      }),
    consumeCodingDraft: (seq: number) =>
      setCodingDraftRequest((cur) => (cur?.seq === seq ? undefined : cur)),
    projectSetup: initialSession.systemManager ? createProjectSetup() : undefined,
    personalSandbox: {
      enabled: () => props.personalSandboxEnabled !== false,
      busy: openingSandbox,
      open: openPersonalSandbox,
    },
    pending: () => (pendingContexts()[contextKey()] ?? 0) > 0,
    mutate,
    setError,
    detail,
    ticketDetailQuery: primaryQueries.ticketDetailQuery,
    changes,
    attempts,
    appPreviews,
    appPreviewsLoaded: () => Boolean(primaryQueries.lifecycleQuery.data()),
    delivery: () => primaryQueries.deliveryQuery.data(),
    ticketDrafts: new Map<string, TicketDraft>(),
    personalDrafts: new Map<string, PersonalTicketDraft>(),
    recentTickets,
    removeRecentTicket,
    composerRequest,
    requestComposer: (input: { text?: string; replace?: boolean; focus?: boolean }) =>
      setComposerRequest({ ...input, focus: input.focus ?? true, seq: ++nextComposerSeq }),
    consumeComposerRequest: (seq: number) =>
      setComposerRequest((cur) => (cur?.seq === seq ? undefined : cur)),
    composerQueue,
    conversationScopeKey: scopeKey,
    conversationState,
    sessions: () => sessionsQuery.data() ?? [],
    setThreadSwitcherOpen,
    reloadSessions: () => void sessionsQuery.reload(),
    assistantContextLoading: () =>
      Boolean(selectedProjectID() && conversationActive() && conversationQuery.loading()),
    assistantPending: () =>
      (pendingContexts()[scopeKey()] ?? 0) > 0 ||
      isActiveTurnState(conversationState.current()?.turn?.state),
  };

  return {
    ...publicCore,
    publicCore,
    userID,
    setHomeProjectID,
    hydrateProjectState,
    recordRecentTicket,
    lifecycleProjectID: () =>
      primaryQueries.lifecycleQuery.data() ? selectedProjectID() : undefined,
    lifecycleQuery: primaryQueries.lifecycleQuery,
    deliveryQuery: primaryQueries.deliveryQuery,
    conversationQuery,
    isDisposed: () => disposed,
    error,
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
  const reads = createDesktopReads({ core, agentState, presentation });
  const inboxCtrl = createInboxController(core, reads, () => nav);
  const nav = createKabiroNavigation({
    core,
    agentState,
    abortInboxNav: inboxCtrl.abortInboxNav,
    setInboxFeedbackID: inboxCtrl.setInboxFeedbackID,
    refreshTicketDetail: reads.refreshTicketDetail,
    refreshConversation: reads.refreshConversation,
    navigate: router.navigate,
  });
  const commands = createKabiroWorkspaceCommands({
    core,
    agentState,
    presentation,
    nav,
    reads,
    personalDraftKey: () => `ticket-draft:${props.session.user.id}:${core.selectedProjectID()}`,
  });
  const coding = createPersonalCodingController(
    {
      projectID: core.selectedProjectID,
      workspaceID: () =>
        (core.store.chatTarget.kind === "coding" ? core.store.chatTarget.workspaceID : undefined) ??
        core.panes.ide()?.workspaceID ??
        core.studio.studioWorkspaceID(),
      enabled: core.permissions.canDevelopProject,
      onWakeWorkspace: () => {
        const changeID = core.panes.ide()?.changeID;
        if (changeID) void commands.space.openTicketIDE(changeID);
        else core.studio.wakePersonalWorkspace();
      },
    },
    () =>
      Boolean(
        core.permissions.canDevelopProject() &&
          (core.windowState.desktopSpace() === "ide" ||
            (core.windowState.agentOpen() && core.store.chatTarget.kind === "coding")),
      ),
  );
  createChangeEffect(
    () => coding.isWorking(),
    (working, prev) => prev && !working && core.ideBridge()?.onAgentTurnComplete(),
    { defer: true },
  );

  onSettled(() => core.hydrateProjectState(untrack(core.selectedProjectID)));

  let selectionClearedByRemoval = false;
  createChangeEffect(core.planning.projectsQuery.data, (snapshot) => {
    if (!snapshot) return;
    const list = snapshot.projects;
    const selected = untrack(core.selectedProjectID);
    if (selected && !list.some((p) => p.id === selected)) {
      selectionClearedByRemoval = true;
      core.setHomeProjectID(undefined);
      core.conversationState.replace(undefined);
      agentState.resetAgentView();
      if (untrack(core.windowState.desktopSpace) !== "settings") {
        core.windowState.showStage();
        if (untrack(router.projectID) === selected) void router.navigate({ to: "/", search: {} });
      }
    } else if (selected) {
      selectionClearedByRemoval = false;
      core.windowState.syncBackground(list.find((p) => p.id === selected));
    }
    if (
      untrack(() => router.view() === "home") &&
      !selected &&
      !selectionClearedByRemoval &&
      list[0]
    )
      core.setHomeProjectID(list[0].id);
  });

  createChangeEffect(
    () => [router.view(), router.projectID(), router.ticketID()] as const,
    ([view, pid, tid]) => {
      if (!view) return;
      if (pid) core.hydrateProjectState(pid);
      if (view !== "home" && view !== "project") core.projectSetup?.show(false);
      if (view === "ticket" && pid && tid)
        core.recordRecentTicket(
          pid,
          tid,
          untrack(() => core.board.ticketIndex().byID.get(tid)?.title) ?? tid.slice(0, 8),
        );
      if (routeViewToWorkspaceView(view)) core.windowState.showStage();
    },
  );

  return {
    bootstrap: props,
    userProfile,
    setUserProfile,
    modelRelayConfigured,
    refreshModelAvailability: async () => {
      const gen = ++modelGen;
      const value = await rpc.getModelAvailability();
      if (!core.isDisposed() && gen === modelGen)
        setModelRelayConfigured(value.modelRelayConfigured);
    },
    ...core.publicCore,
    agentState,
    presentation,
    personalWorkspaceID: createMemo(() =>
      !core.selectedProjectID() || !core.permissions.canDevelopProject()
        ? undefined
        : (core.panes.personalWorkspaceID() ??
          (!core.panes.ide()?.changeID ? core.panes.ide()?.workspaceID : undefined) ??
          core.studio.studioWorkspaceID()),
    ),
    inbox: {
      client: inboxCtrl.inbox,
      feedbackID: inboxCtrl.inboxFeedbackID,
      allNeedsYou: createMemo<InboxItem[]>(() =>
        (inboxCtrl.inbox.view()?.items ?? []).filter((i) => i.needsAction),
      ),
      open: (item: InboxItem) => inboxCtrl.startInboxItem(item),
      async openCrossProject(item: InboxItem) {
        const pid = core.selectedProjectID();
        if (pid && item.projectId !== pid)
          core.setStore((s) => {
            s.crossProjectReturn = {
              projectID: pid,
              projectName: core.board.selectedProject()?.name ?? t("common.project"),
              target: core.store.chatTarget,
            };
          });
        await inboxCtrl.startInboxItem(item);
      },
    },
    nav,
    syncError: reads.syncError,
    refreshServerState: reads.refreshServerState,
    commands,
    coding,
  };
}

export type DesktopContext = ReturnType<typeof buildDesktopContext>;

export const AuthenticatedKabiro = (props: Bootstrap & { session: Session }) => (
  <DesktopShellContext
    value={buildDesktopContext({
      session: props.session,
      identity: props.identity,
      modelRelayConfigured: props.modelRelayConfigured,
      forgeOrigins: props.forgeOrigins,
      attachmentLimits: props.attachmentLimits,
      initialProjects: props.initialProjects,
      initialBoard: props.initialBoard,
    })}
  >
    <KabiroDesktopShell attachmentLimits={props.attachmentLimits} />
  </DesktopShellContext>
);
