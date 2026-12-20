import { useMatches, useNavigate, useRouter } from "@tanstack/solid-router";
import type { Accessor } from "solid-js";
import { createMemo, createStore, onCleanup, untrack } from "solid-js";
import { createInboxClient, revealInboxSource } from "../../planning/inbox/client";
import {
  type InboxItem,
  type InboxQueue,
  nextInboxQueueItem,
} from "../../planning/inbox/contracts";
import { createKnowledgeState } from "../../planning/knowledge/state";
import type { ProjectSummary } from "../../planning/projects/contracts";
import type { createProjectPlanning } from "../../planning/projects/planning";
import type {
  RequirementProposal,
  TechnicalDesignRevision,
  Ticket,
  TicketDocumentRevision,
} from "../../planning/tickets/contracts";
import type { Session } from "../../platform/access/contracts";
import { createChangeEffect } from "../../shared/change-effect";
import { plainErrorMessage } from "../../shared/command-error";
import type { WorkspaceTab } from "../../shared/workspace-tabs";
import type { Bootstrap } from "../bootstrap/contracts";
import { t } from "../i18n/client";
import { isUuid, type KabiroRouteView } from "../navigation/params";
import type { createAssistantPresentation } from "./assistant-presentation";
import type { DesktopCore } from "./kabiro";
import type { createKabiroAgentState } from "./kabiro-agent-state";
import { createKabiroWorkspaceActions, type DesktopRouteTarget } from "./kabiro-window-state";
import { createDesktopReads } from "./reads";

export type { DesktopCore };
export type KabiroDesktopProps = Pick<Bootstrap, "modelRelayConfigured" | "forgeOrigins"> & {
  session: Session;
};
export type DesktopProject = ProjectSummary;
export type TicketDetail = {
  ticket: Ticket;
  documentRevisions: TicketDocumentRevision[];
  proposal?: RequirementProposal | null;
  origin: { id: string; title: string } | null;
  followUps: Array<{ id: string; title: string }>;
  technicalDesigns?: TechnicalDesignRevision[] | undefined;
  technicalDesignPresent?: boolean | undefined;
  technicalPlanningPending?: boolean | undefined;
};
export type ReadTicketDetail = (
  ticketID?: string,
  followInFlight?: boolean,
) => Promise<TicketDetail | undefined>;
export type DesktopMutation = <T>(
  operation: () => Promise<T>,
  contextIsCurrent?: () => boolean,
  key?: string,
) => Promise<{ ok: true; value: Awaited<T> } | { ok: false; value?: never }>;

export function createKabiroProjectPermissions(
  systemManager: () => boolean,
  memberships: ReturnType<typeof createProjectPlanning>["memberships"],
  selectedProjectID: Accessor<string | undefined>,
) {
  const has = (
    pid: string | undefined,
    pred: (m: { projectId: string; role: string; manageProject: boolean }) => boolean,
  ) =>
    systemManager() ||
    Boolean(pid && memberships.data()?.some((m) => m.projectId === pid && pred(m)));
  return {
    canManageProject: () => has(selectedProjectID(), (m) => m.manageProject),
    canDevelopProject: () => has(selectedProjectID(), (m) => m.role === "developer"),
    canManageSettingsProject: (pid: string | undefined) => has(pid, (m) => m.manageProject),
    canDevelopSettingsProject: (pid: string | undefined) => has(pid, (m) => m.role === "developer"),
  };
}

const inboxSourceSelector = (i: InboxItem) =>
  i.target === "inputs"
    ? `#input-event-${i.targetId}`
    : i.target === "coding" && i.targetId
      ? `#coding-message-${CSS.escape(i.targetId)}`
      : i.target === "conversation" && i.targetId
        ? `#conversation-entry-${i.targetId}`
        : ".agent-panel";

export function useDesktopRouter() {
  try {
    if (!useRouter({ warn: false })) return undefined;
    const [navigate, matches] = [useNavigate(), useMatches()];
    const leaf = createMemo(() => matches().at(-1));
    const paramUuid = (key: string) =>
      createMemo(() => {
        const id = ((leaf()?.params ?? {}) as Record<string, unknown>)[key];
        return isUuid(id) ? id : undefined;
      });
    const navigateTo = (target: DesktopRouteTarget, replace = false) => {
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
        return void (target.pageID
          ? navigate({
              to: "/projects/$projectId/wiki/$pageId",
              params: { projectId: target.projectID, pageId: target.pageID },
              replace,
            })
          : navigate({
              to: "/projects/$projectId/wiki",
              params: { projectId: target.projectID },
              replace,
            }));
      const search = {
        ...(target.scope ? { scope: target.scope } : {}),
        ...(target.category ? { category: target.category } : {}),
      };
      return void (target.projectID
        ? navigate({
            to: "/projects/$projectId/settings",
            params: { projectId: target.projectID },
            search,
            replace,
          })
        : navigate({ to: "/settings", search, replace }));
    };
    return {
      view: createMemo<KabiroRouteView | undefined>(() => leaf()?.staticData?.view),
      projectID: paramUuid("projectId"),
      ticketID: paramUuid("ticketId"),
      pageID: paramUuid("pageId"),
      navigateTo,
    };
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
  }>({ queue: undefined, sourceOpening: false, feedbackID: undefined });
  const patchInbox = (patch: Partial<typeof inboxStore>) =>
    setInboxStore((s) => {
      Object.assign(s, patch);
    });
  let inboxNav: AbortController | undefined;
  onCleanup(() => inboxNav?.abort());

  const clearInboxNavigation = (resetQueue = true) => {
    inboxNav?.abort();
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
    if (!tab || URL_BACKED_VIEWS.has(tab.view))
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

  const routeInboxItem = (item: InboxItem, convTarget: boolean) => {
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
    conversationSelection.setSelections((p) => ({
      ...p,
      [`${item.projectId}:${item.ticketId ?? "none"}`]: item.contextId ?? "original",
    }));
    windowState.dockChat();
  };

  async function loadAndRevealInbox(item: InboxItem, convTarget: boolean, signal: AbortSignal) {
    if (convTarget) await reads.refreshConversation(item.projectId, item.ticketId ?? undefined);
    else if (item.target === "review") patchInbox({ feedbackID: item.targetId ?? undefined });
    if (item.ticketId && item.target !== "inputs") await reads.refreshTicketDetail(item.ticketId);
    if (signal.aborted) return;
    await revealInboxSource(inboxSourceSelector(item), signal);
    if (item.unread) await inbox.mark(item, "read");
  }

  async function openInboxItem(item: InboxItem) {
    inboxNav?.abort();
    const convTarget = item.target === "conversation" || item.target === "coding";
    if (windowState.narrowViewport() && !convTarget) windowState.closeChat();
    if (store.selectedProjectID !== item.projectId) {
      workspaceActions.selectProject(item.projectId, true, false);
      if (store.selectedProjectID !== item.projectId) return;
    }
    const nav = new AbortController();
    inboxNav = nav;
    try {
      routeInboxItem(item, convTarget);
      if (!nav.signal.aborted && store.selectedProjectID === item.projectId)
        await loadAndRevealInbox(item, convTarget, nav.signal);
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
  createChangeEffect(planning.projectsQuery.data, (snapshot) => {
    if (!snapshot) return;
    const list = snapshot.projects;
    const selected = untrack(() => store.selectedProjectID);
    if (selected && !list.some((p) => p.id === selected)) {
      selectionClearedByRemoval = true;
      setSelectedProjectID(undefined);
      setStore((s) => {
        s.selectedTicketID = undefined;
        s.syncError = "";
      });
      conversationState.replace(undefined);
      agentState.resetAgentView();
      if (untrack(windowState.workspaceView) !== "settings") windowState.openStageBoard();
    } else if (selected) {
      selectionClearedByRemoval = false;
      windowState.syncBackground(list.find((p) => p.id === selected));
    }
    if (
      untrack(() => !router || router.view() === "home") &&
      !selected &&
      !selectionClearedByRemoval &&
      !untrack(() => Boolean(workspaces.states()["kabiro"]?.tabs.length)) &&
      list[0]
    )
      setSelectedProjectID(list[0].id);
  });

  function resolveSettingsTab(pid: string | undefined): WorkspaceTab {
    const project = pid
      ? untrack(() => planning.projects.data()?.find((c) => c.id === pid))
      : undefined;
    return {
      id: `settings:${pid ?? "kabiro"}`,
      view: "settings",
      label: t("common.settings"),
      ...(project ? { settingsProject: { id: project.id, name: project.name } } : {}),
    };
  }

  function resolveRoutedTab(
    view: KabiroRouteView,
    pid: string | undefined,
    tid: string | undefined,
    pageId: string | undefined,
  ): WorkspaceTab | undefined {
    if (view === "ticket" && tid) {
      if (untrack(() => store.selectedTicketID) !== tid)
        workspaceActions.loadTicketContext(tid, false);
      return {
        id: `ticket:${tid}`,
        view: "ticket",
        label: untrack(() => core.board.ticketIndex().byID.get(tid)?.title) ?? tid.slice(0, 8),
        ticketID: tid,
      };
    }
    if (view === "system" && pid)
      return { id: `system:${pid}`, view: "system", label: t("common.system") };
    if (view === "knowledge" && pid) {
      if (pageId) knowledge.select(pageId);
      return { id: `knowledge:${pid}`, view: "knowledge", label: t("common.wiki") };
    }
    if (view === "settings") return resolveSettingsTab(pid);
    return view === "unavailable"
      ? { id: "unavailable", view: "ticket", label: t("desktop.unavailableLink") }
      : undefined;
  }

  function applyRoute(
    view: KabiroRouteView | undefined,
    pid: string | undefined,
    tid: string | undefined,
    pageId: string | undefined,
  ) {
    if (!view) return;
    if (pid && untrack(() => store.selectedProjectID) !== pid) setSelectedProjectID(pid);
    if (view !== "home" && view !== "project") projectSetup?.show(false);
    const tab = resolveRoutedTab(view, pid, tid, pageId);
    if (tab) {
      const keepSplit = untrack(() => windowState.hasPane("document"));
      workspaces.open(tab);
      if (!keepSplit) windowState.openStageTab(tab.view);
      return;
    }
    const active = untrack(windowState.activeWorkspaceTab);
    if ((view === "home" || view === "project") && (!active || URL_BACKED_VIEWS.has(active.view)))
      windowState.openStageBoard();
  }

  if (router) {
    createChangeEffect(
      () => [router.view(), router.projectID(), router.ticketID(), router.pageID()] as const,
      ([view, pid, tid, pageId]) => applyRoute(view, pid, tid, pageId),
    );
  }

  const navKnowledgeRoot = (pid: string | undefined) => {
    if (pid && store.selectedProjectID === pid) navigateTo({ view: "knowledge", projectID: pid });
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
        if (await knowledge.archive()) navKnowledgeRoot(pid);
      },
      openDocument: async (path: string) => {
        const pid = store.selectedProjectID;
        if (await knowledge.openDocument(path)) navKnowledgeRoot(pid);
      },
    },
  };
}

export type DesktopControllers = ReturnType<typeof createKabiroWorkspaceControllers>;
