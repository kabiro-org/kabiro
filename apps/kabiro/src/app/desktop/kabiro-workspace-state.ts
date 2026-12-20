import { useMatches, useNavigate, useRouter } from "@tanstack/solid-router";
import type { Accessor, Setter, SourceAccessor } from "solid-js";
import { createMemo, createStore, onCleanup, onSettled, type StoreSetter, untrack } from "solid-js";
import type { createConversationSelection } from "../../agents/orchestrator/selection";
import type {
  Change,
  PersonalTicketDraft,
  RequirementProposal,
  TechnicalDesignRevision,
  Ticket,
  TicketDocumentRevision,
  TicketDraft,
} from "../../coding/change/contracts";
import type { DeliveryView } from "../../coding/delivery/contracts";
import type { AppPreview, RuntimeAttempt } from "../../coding/runtime/contracts";
import type { createWorkspaceState } from "../../coding/workspace/state";
import { createInboxClient, revealInboxSource } from "../../planning/inbox/client";
import {
  type InboxItem,
  type InboxQueue,
  nextInboxQueueItem,
} from "../../planning/inbox/contracts";
import { createKnowledgeState } from "../../planning/knowledge/state";
import type { ProjectSummary } from "../../planning/projects/contracts";
import type { createProjectPlanning } from "../../planning/projects/planning";
import type { Session } from "../../platform/access/contracts";
import type { createProjectSetupInteraction } from "../../platform/setup/panel";
import { createChangeEffect } from "../../shared/change-effect";
import { plainErrorMessage } from "../../shared/command-error";
import type { WorkspaceTab } from "../../shared/workspace-tabs";
import type { Bootstrap } from "../bootstrap/contracts";
import { t } from "../i18n/client";
import { isUuid, type KabiroRouteView } from "../navigation/params";
import type { LiveQuery } from "../realtime/reads";
import type { createAssistantPresentation } from "./assistant-presentation";
import type { createBoardProjection } from "./board-projection";
import type { createConversationState } from "./conversation-state";
import { createDesktopWorkspaceStore, type DesktopWorkspaceStore } from "./desktop-space-state";
import type { createKabiroStudioState } from "./kabiro";
import type { createKabiroAgentState } from "./kabiro-agent-state";
import {
  type createKabiroWindowState,
  createKabiroWorkspaceActions,
  type DesktopLifecycleGuard,
  type DesktopRouteTarget,
} from "./kabiro-window-state";
import { createDesktopReads, type createPrimaryDesktopQueries } from "./reads";

export { createDesktopWorkspaceStore };

export type KabiroDesktopProps = Pick<Bootstrap, "modelRelayConfigured" | "forgeOrigins"> & {
  session: Session;
};
export type DesktopProject = ProjectSummary;
export interface TicketDetail {
  ticket: Ticket;
  documentRevisions: TicketDocumentRevision[];
  proposal?: RequirementProposal | null;
  origin: { id: string; title: string } | null;
  followUps: Array<{ id: string; title: string }>;
  technicalDesigns?: TechnicalDesignRevision[] | undefined;
  technicalDesignPresent?: boolean | undefined;
  technicalPlanningPending?: boolean | undefined;
}
export type ReadTicketDetail = (
  ticketID?: string,
  followInFlight?: boolean,
) => Promise<TicketDetail | undefined>;
export type DesktopMutation = <T>(
  operation: () => Promise<T>,
  contextIsCurrent?: () => boolean,
  key?: string,
) => Promise<{ ok: true; value: Awaited<T> } | { ok: false; value?: never }>;

type PrimaryDesktopQueries = ReturnType<typeof createPrimaryDesktopQueries>;

export function createKabiroProjectPermissions(
  systemManager: () => boolean,
  memberships: ReturnType<typeof createProjectPlanning>["memberships"],
  selectedProjectID: Accessor<string | undefined>,
) {
  const has = (
    projectID: string | undefined,
    pred: (m: { projectId: string; role: string; manageProject: boolean }) => boolean,
  ) =>
    systemManager() ||
    Boolean(projectID && memberships.data()?.some((m) => m.projectId === projectID && pred(m)));
  return {
    canManageProject: () => has(selectedProjectID(), (m) => m.manageProject),
    canDevelopProject: () => has(selectedProjectID(), (m) => m.role === "developer"),
    canManageSettingsProject: (projectID: string | undefined) =>
      has(projectID, (m) => m.manageProject),
    canDevelopSettingsProject: (projectID: string | undefined) =>
      has(projectID, (m) => m.role === "developer"),
  };
}

export interface DesktopCore {
  readonly userID: string;
  readonly systemManager: boolean;
  readonly planning: ReturnType<typeof createProjectPlanning>;
  readonly workspaces: ReturnType<typeof createWorkspaceState>;
  readonly store: DesktopWorkspaceStore;
  readonly setStore: StoreSetter<DesktopWorkspaceStore>;
  readonly setSelectedProjectID: (projectID: string | undefined) => void;
  readonly assistantTicketID: () => string | undefined;
  readonly detail: () => TicketDetail | undefined;
  readonly setDetail: (next: TicketDetail | undefined) => void;
  readonly changes: () => Change[];
  readonly attempts: () => RuntimeAttempt[];
  readonly appPreviews: () => AppPreview[];
  readonly lifecycleProjectID: () => string | undefined;
  readonly delivery: () => DeliveryView | undefined;
  readonly setDelivery: (next: DeliveryView | undefined) => void;
  readonly clarificationOrigins: Map<string, string | undefined>;
  readonly ticketDrafts: Map<string, TicketDraft>;
  readonly personalDrafts: Map<string, PersonalTicketDraft>;
  readonly lifecycleQuery: PrimaryDesktopQueries["lifecycleQuery"];
  readonly ticketDetailQuery: LiveQuery<TicketDetail, { projectId: string; ticketId: string }>;
  readonly deliveryQuery: PrimaryDesktopQueries["deliveryQuery"];
  readonly permissions: ReturnType<typeof createKabiroProjectPermissions>;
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
  readonly routeProjectID: Accessor<string | undefined>;
  readonly routeView: Accessor<KabiroRouteView | undefined>;
}

const inboxSourceSelector = (item: InboxItem): string =>
  item.target === "inputs"
    ? `#input-event-${item.targetId}`
    : item.target === "coding" && item.targetId
      ? `#coding-message-${CSS.escape(item.targetId)}`
      : item.target === "conversation" && item.targetId
        ? `#conversation-entry-${item.targetId}`
        : ".agent-panel";

export function useDesktopRouter() {
  try {
    if (!useRouter({ warn: false })) return undefined;
    const navigate = useNavigate();
    const matches = useMatches();
    const leaf = createMemo(() => matches().at(-1));
    const view = createMemo<KabiroRouteView | undefined>(() => leaf()?.staticData?.view);
    const paramUuid = (key: string) =>
      createMemo(() => {
        const id = ((leaf()?.params ?? {}) as Record<string, unknown>)[key];
        return isUuid(id) ? id : undefined;
      });
    const [projectID, ticketID, pageID] = [
      paramUuid("projectId"),
      paramUuid("ticketId"),
      paramUuid("pageId"),
    ];

    function navigateTo(target: DesktopRouteTarget, replace = false) {
      if (target.view === "home") return void navigate({ to: "/", replace });
      if (target.view === "project")
        return void navigate({
          to: "/projects/$projectId",
          params: { projectId: target.projectID },
          replace,
        });
      if (target.view === "ticket")
        return void navigate({
          to: "/projects/$projectId/tickets/$ticketId",
          params: { projectId: target.projectID, ticketId: target.ticketID },
          replace,
        });
      if (target.view === "system")
        return void navigate({
          to: "/projects/$projectId/system",
          params: { projectId: target.projectID },
          search: target.tab ? { tab: target.tab } : {},
          replace,
        });
      if (target.view === "knowledge")
        return target.pageID
          ? void navigate({
              to: "/projects/$projectId/wiki/$pageId",
              params: { projectId: target.projectID, pageId: target.pageID },
              replace,
            })
          : void navigate({
              to: "/projects/$projectId/wiki",
              params: { projectId: target.projectID },
              replace,
            });
      const search = {
        ...(target.scope ? { scope: target.scope } : {}),
        ...(target.category ? { category: target.category } : {}),
      };
      return target.projectID
        ? void navigate({
            to: "/projects/$projectId/settings",
            params: { projectId: target.projectID },
            search,
            replace,
          })
        : void navigate({ to: "/settings", search, replace });
    }

    return { view, projectID, ticketID, pageID, navigateTo };
  } catch {
    return undefined;
  }
}

const URL_BACKED_VIEWS = new Set(["ticket", "system", "knowledge", "settings", "inbox"]);

export function createKabiroWorkspaceControllers(
  core: DesktopCore,
  agentState: ReturnType<typeof createKabiroAgentState>,
  presentation: ReturnType<typeof createAssistantPresentation>,
  router: ReturnType<typeof useDesktopRouter>,
) {
  const {
    userID,
    planning,
    workspaces,
    store,
    setStore,
    setSelectedProjectID,
    windowState,
    projectSetup,
    conversationSelection,
    conversationState,
    setError,
  } = core;

  const inbox = createInboxClient();
  const [inboxStore, setInboxStore] = createStore<{
    queue: InboxQueue | undefined;
    sourceOpening: boolean;
    feedbackID: string | undefined;
  }>({
    queue: undefined,
    sourceOpening: false,
    feedbackID: undefined,
  });
  const patchInbox = (patch: Partial<typeof inboxStore>) =>
    setInboxStore((s) => void Object.assign(s, patch));
  let inboxNavigation: AbortController | undefined;
  onCleanup(() => inboxNavigation?.abort());

  const clearInboxNavigation = (resetQueue = true) => {
    inboxNavigation?.abort();
    if (resetQueue) patchInbox({ queue: undefined, sourceOpening: false });
  };

  const navigateTo = (target: DesktopRouteTarget, replace = false) =>
    router?.navigateTo(target, replace);

  const navigateForTab = (tab?: WorkspaceTab) => {
    const pid = store.selectedProjectID;
    if (tab?.view === "settings")
      return navigateTo({
        view: "settings",
        ...(tab.settingsProject ? { projectID: tab.settingsProject.id } : {}),
        ...(tab.settingsSelection ?? {}),
      });
    if (pid && tab?.view === "ticket" && tab.ticketID)
      return navigateTo({ view: "ticket", projectID: pid, ticketID: tab.ticketID });
    if (pid && tab?.view === "system") return navigateTo({ view: "system", projectID: pid });
    if (pid && tab?.view === "knowledge") {
      const pageID = knowledge.selectedPageID();
      return navigateTo({ view: "knowledge", projectID: pid, ...(pageID ? { pageID } : {}) });
    }
    if (tab && !URL_BACKED_VIEWS.has(tab.view)) return;
    navigateTo(pid ? { view: "project", projectID: pid } : { view: "home" });
  };

  const knowledge = createKnowledgeState({
    userId: () => userID,
    projectID: () => store.selectedProjectID,
    canDevelop: core.permissions.canDevelopProject,
    tabs: () => {
      const tab = windowState.activeWorkspaceTab();
      return tab && windowState.hasPane("document") ? [tab] : [];
    },
    openTab: (tab, nav) => workspaceActions.openWorkspaceTab(tab, nav),
    mutate: core.mutate,
    onError: setError,
  });

  const reads = createDesktopReads({ core, agentState, presentation });
  const workspaceActions = createKabiroWorkspaceActions({
    core,
    agentState,
    resetKnowledge: knowledge.reset,
    clearInboxNavigation,
    setInboxFeedbackID: (feedbackID) => patchInbox({ feedbackID }),
    refreshTicketDetail: reads.refreshTicketDetail,
    refreshConversation: reads.refreshConversation,
    navigateTo,
    navigateForTab,
  });

  const routeInboxTarget = (item: InboxItem, convTarget: boolean) => {
    if (item.target === "inputs")
      workspaceActions.openSettings({ scope: "project", category: "monitoring" });
    else if (item.ticketId && !convTarget)
      workspaceActions.selectTicket(item.ticketId, true, true, true);
    else if (!item.ticketId) {
      workspaceActions.openBoard();
      windowState.dockChat();
    }
    if (!convTarget) return;
    setStore((s) => {
      s.chatTarget = item.ticketId
        ? { kind: "ticket", ticketID: item.ticketId }
        : { kind: "orchestrator" };
    });
    conversationSelection.setSelections((prev) => ({
      ...prev,
      [`${item.projectId}:${item.ticketId ?? "none"}`]: item.contextId ?? "original",
    }));
    windowState.dockChat();
  };

  async function revealOpenedInboxItem(item: InboxItem, convTarget: boolean, signal: AbortSignal) {
    routeInboxTarget(item, convTarget);
    if (signal.aborted || store.selectedProjectID !== item.projectId) return;
    if (convTarget) await reads.refreshConversation(item.projectId, item.ticketId ?? undefined);
    else if (item.target === "review") patchInbox({ feedbackID: item.targetId ?? undefined });
    if (item.ticketId && item.target !== "inputs") await reads.refreshTicketDetail(item.ticketId);
    if (signal.aborted) return;
    windowState.setWorkspaceFocusTarget(undefined);
    await revealInboxSource(inboxSourceSelector(item), signal);
    if (item.unread) await inbox.mark(item, "read");
  }

  async function openInboxItem(item: InboxItem) {
    inboxNavigation?.abort();
    const convTarget = item.target === "conversation" || item.target === "coding";
    if (windowState.narrowViewport() && !convTarget) windowState.closeChat();
    if (store.selectedProjectID !== item.projectId) {
      workspaceActions.selectProject(item.projectId, true, false);
      if (store.selectedProjectID !== item.projectId) return;
    }
    const nav = new AbortController();
    inboxNavigation = nav;
    try {
      await revealOpenedInboxItem(item, convTarget, nav.signal);
    } catch (cause) {
      if (!nav.signal.aborted)
        setError(
          cause instanceof Error
            ? plainErrorMessage(cause.message)
            : t("desktop.errInboxSourceCouldNotOpen"),
        );
    }
  }

  async function startInboxItem(item: InboxItem, ids?: readonly string[]) {
    if (inboxStore.sourceOpening) return;
    const prev = inboxStore.queue;
    const queue: InboxQueue = {
      ids: ids ?? prev?.ids ?? [item.id],
      current: item,
      section: ids ? "action" : (prev?.section ?? "action"),
      project: ids ? "" : (prev?.project ?? ""),
    };
    patchInbox({ queue, sourceOpening: true });
    try {
      await openInboxItem(item);
    } finally {
      if (inboxStore.queue === queue) patchInbox({ sourceOpening: false });
    }
  }

  let selectionClearedByRemoval = false;
  onSettled(() =>
    planning.projectsQuery.subscribe(
      (snapshot) => {
        const list = snapshot.projects;
        const selected = untrack(() => store.selectedProjectID);
        if (selected && !list.some((p) => p.id === selected)) {
          selectionClearedByRemoval = true;
          conversationState.invalidate();
          setSelectedProjectID(undefined);
          setStore((s) => {
            s.selectedTicketID = undefined;
            s.syncError = "";
          });
          conversationState.replace(undefined);
          agentState.resetAgentView();
          const view = untrack(windowState.workspaceView);
          if (view !== "settings") windowState.setWorkspaceVisible(false);
        } else if (selected) {
          selectionClearedByRemoval = false;
          windowState.syncBackground(list.find((p) => p.id === selected));
        }
        const isHome = untrack(() => !router || router.view() === "home");
        const kabiroTabs = untrack(() => Boolean(workspaces.states()["kabiro"]?.tabs.length));
        if (isHome && !selected && !selectionClearedByRemoval && !kabiroTabs && list[0])
          setSelectedProjectID(list[0].id);
      },
      { replayStale: true },
    ),
  );

  const settingsTabFor = (pid: string | undefined): WorkspaceTab => {
    const project = pid
      ? untrack(() => planning.projects.data()?.find((c) => c.id === pid))
      : undefined;
    return {
      id: `settings:${pid ?? "kabiro"}`,
      view: "settings",
      label: t("common.settings"),
      ...(project ? { settingsProject: { id: project.id, name: project.name } } : {}),
    };
  };

  function resolveRoutedDocumentTab(
    view: KabiroRouteView,
    pid: string | undefined,
    tid: string | undefined,
    pageId: string | undefined,
  ): WorkspaceTab | undefined {
    switch (view) {
      case "ticket":
        if (!tid) return undefined;
        if (untrack(() => store.selectedTicketID) !== tid)
          workspaceActions.loadTicketContext(tid, false);
        return {
          id: `ticket:${tid}`,
          view: "ticket",
          label: untrack(() => core.board.ticketIndex().byID.get(tid)?.title) ?? tid.slice(0, 8),
          ticketID: tid,
        };
      case "system":
        return pid ? { id: `system:${pid}`, view: "system", label: t("common.system") } : undefined;
      case "knowledge":
        if (!pid) return undefined;
        if (pageId) knowledge.select(pageId);
        return { id: `knowledge:${pid}`, view: "knowledge", label: t("common.wiki") };
      case "settings":
        return settingsTabFor(pid);
      case "unavailable":
        return { id: "unavailable", view: "ticket", label: t("desktop.unavailableLink") };
      default:
        return undefined;
    }
  }

  const syncFromRouter = () => {
    if (!router) return;
    const [view, pid, tid, pageId] = [
      untrack(router.view),
      untrack(router.projectID),
      untrack(router.ticketID),
      untrack(router.pageID),
    ];
    if (!view) return;
    if (pid && untrack(() => store.selectedProjectID) !== pid) setSelectedProjectID(pid);
    if (view !== "home" && view !== "project") projectSetup?.show(false);
    const tab = resolveRoutedDocumentTab(view, pid, tid, pageId);
    if (tab) {
      const keepSplit = untrack(() => windowState.hasPane("document"));
      workspaces.open(tab);
      if (!keepSplit) windowState.openStageTab(tab.view);
      return;
    }
    if (view === "home" || view === "project") {
      const active = untrack(windowState.activeWorkspaceTab);
      if (!active || URL_BACKED_VIEWS.has(active.view)) windowState.setWorkspaceVisible(false);
    }
  };

  if (router) {
    createChangeEffect(
      () => [router.view(), router.projectID(), router.ticketID(), router.pageID()] as const,
      () => syncFromRouter(),
    );
  }

  const navKnowledgeRoot = () => {
    const pid = store.selectedProjectID;
    if (pid) navigateTo({ view: "knowledge", projectID: pid });
  };

  return {
    workspaceActions,
    knowledge,
    reads,
    inboxState: {
      inbox,
      inboxFeedbackID: () => inboxStore.feedbackID,
      nextInboxItem: () =>
        inboxStore.queue
          ? nextInboxQueueItem(inboxStore.queue, inbox.view()?.items ?? [])
          : undefined,
      startInboxItem,
    },
    navigateTo,
    urlSync: {
      selectKnowledgePage(pageID: string) {
        const pid = store.selectedProjectID;
        if (!pid) return;
        knowledge.select(pageID);
        navigateTo({ view: "knowledge", projectID: pid, pageID });
      },
      archiveKnowledgePage: async () => {
        const pid = store.selectedProjectID;
        if ((await knowledge.archive()) && pid && store.selectedProjectID === pid)
          navKnowledgeRoot();
      },
      openDocument: async (path: string) => {
        const pid = store.selectedProjectID;
        if ((await knowledge.openDocument(path)) && pid && store.selectedProjectID === pid)
          navKnowledgeRoot();
      },
    },
  };
}

export type DesktopControllers = ReturnType<typeof createKabiroWorkspaceControllers>;
