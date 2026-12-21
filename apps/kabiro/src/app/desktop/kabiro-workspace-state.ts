import { useMatches, useNavigate, useRouter } from "@tanstack/solid-router";
import type { Accessor } from "solid-js";
import { createMemo, createSignal, onCleanup, untrack } from "solid-js";
import { createInboxClient, revealInboxSource } from "../../planning/inbox/client";
import type { InboxItem } from "../../planning/inbox/contracts";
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
import type { Bootstrap } from "../bootstrap/contracts";
import { t } from "../i18n/client";
import { isUuid, type KabiroRouteView } from "../navigation/params";
import type { createAssistantPresentation } from "./assistant-presentation";
import type { DesktopCore } from "./kabiro";
import type { createKabiroAgentState } from "./kabiro-agent-state";
import {
  createKabiroWorkspaceActions,
  type DesktopRouteTarget,
  routeViewToWorkspaceView,
} from "./kabiro-window-state";
import { createDesktopReads } from "./reads";

export type { DesktopCore };
export type KabiroDesktopProps = Pick<
  Bootstrap,
  "modelRelayConfigured" | "forgeOrigins" | "initialProjects" | "initialBoard"
> & { session: Session };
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
    systemManager() || Boolean(pid && memberships()?.some((m) => m.projectId === pid && pred(m)));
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
    const navigateTo = (target: DesktopRouteTarget, replace = false): Promise<void> => {
      if (target.view === "home") return Promise.resolve(navigate({ to: "/", replace }));
      if (target.view === "project")
        return Promise.resolve(
          navigate({
            to: "/projects/$projectId",
            params: { projectId: target.projectID },
            replace,
          }),
        );
      if (target.view === "ticket")
        return Promise.resolve(
          navigate({
            to: "/projects/$projectId/tickets/$ticketId",
            params: { projectId: target.projectID, ticketId: target.ticketID },
            replace,
          }),
        );
      if (target.view === "system")
        return Promise.resolve(
          navigate({
            to: "/projects/$projectId/system",
            params: { projectId: target.projectID },
            search: target.tab ? { tab: target.tab } : {},
            replace,
          }),
        );
      if (target.view === "knowledge")
        return Promise.resolve(
          navigate(
            target.pageID
              ? {
                  to: "/projects/$projectId/wiki/$pageId",
                  params: { projectId: target.projectID, pageId: target.pageID },
                  replace,
                }
              : {
                  to: "/projects/$projectId/wiki",
                  params: { projectId: target.projectID },
                  replace,
                },
          ),
        );
      const search = {
        ...(target.scope ? { scope: target.scope } : {}),
        ...(target.category ? { category: target.category } : {}),
      };
      return Promise.resolve(
        navigate(
          target.projectID
            ? {
                to: "/projects/$projectId/settings",
                params: { projectId: target.projectID },
                search,
                replace,
              }
            : { to: "/settings", search, replace },
        ),
      );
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

export function createKabiroWorkspaceControllers(
  core: DesktopCore,
  agentState: ReturnType<typeof createKabiroAgentState>,
  presentation: ReturnType<typeof createAssistantPresentation>,
  router: ReturnType<typeof useDesktopRouter>,
) {
  const {
    planning,
    workspaces,
    selectedProjectID,
    setHomeProjectID,
    setStore,
    windowState,
    projectSetup,
    conversationState,
    setError,
  } = core;
  const inbox = createInboxClient();
  const [inboxFeedbackID, setInboxFeedbackID] = createSignal<string | undefined>();
  let [inboxOpening, inboxNav] = [false, undefined as AbortController | undefined];
  onCleanup(() => inboxNav?.abort());

  const navigateTo = (target: DesktopRouteTarget, replace = false) =>
    router?.navigateTo(target, replace);

  const reads = createDesktopReads({ core, agentState, presentation });
  const workspaceActions = createKabiroWorkspaceActions({
    core,
    agentState,
    abortInboxNav: () => inboxNav?.abort(),
    setInboxFeedbackID,
    refreshTicketDetail: reads.refreshTicketDetail,
    refreshConversation: reads.refreshConversation,
    navigateTo,
  });

  const routeInboxTarget = async (item: InboxItem, convTarget: boolean) => {
    if (item.target === "inputs")
      await workspaceActions.openSettings(
        { scope: "project", category: "monitoring" },
        item.projectId,
      );
    else if (item.ticketId && !convTarget)
      await workspaceActions.selectTicket(item.ticketId, true, true, item.projectId);
    else if (!item.ticketId) {
      await workspaceActions.openBoard(true, item.projectId);
      windowState.dockChat();
    }
    if (!convTarget) return;
    setStore((s) => {
      s.chatTarget = item.ticketId
        ? { kind: "ticket", ticketID: item.ticketId }
        : { kind: "orchestrator" };
    });
    windowState.dockChat();
  };

  const loadInboxDestination = async (
    item: InboxItem,
    convTarget: boolean,
    signal: AbortSignal,
  ) => {
    if (convTarget) await reads.refreshConversation(item.projectId, item.ticketId ?? undefined);
    else if (item.target === "review") setInboxFeedbackID(item.targetId ?? undefined);
    if (item.ticketId && item.target !== "inputs") await reads.refreshTicketDetail(item.ticketId);
    if (signal.aborted) return;
    await revealInboxSource(inboxSourceSelector(item), signal);
    if (item.unread) await inbox.mark(item, "read");
  };

  async function startInboxItem(item: InboxItem) {
    if (inboxOpening) return;
    inboxOpening = true;
    inboxNav?.abort();
    const convTarget = item.target === "conversation" || item.target === "coding";
    const nav = new AbortController();
    inboxNav = nav;
    try {
      if (windowState.narrowViewport() && !convTarget) windowState.closeChat();
      if (selectedProjectID() !== item.projectId) {
        const needsProjectRoute = convTarget || (!item.ticketId && item.target !== "inputs");
        await workspaceActions.selectProject(item.projectId, true, needsProjectRoute);
        if (nav.signal.aborted) return;
      }
      await routeInboxTarget(item, convTarget);
      if (!nav.signal.aborted) await loadInboxDestination(item, convTarget, nav.signal);
    } catch (cause) {
      if (!nav.signal.aborted)
        setError(
          cause instanceof Error
            ? plainErrorMessage(cause.message)
            : t("desktop.errInboxSourceCouldNotOpen"),
        );
    } finally {
      inboxOpening = false;
    }
  }

  let selectionClearedByRemoval = false;
  createChangeEffect(planning.projectsQuery.data, (snapshot) => {
    if (!snapshot) return;
    const list = snapshot.projects;
    const selected = untrack(selectedProjectID);
    if (selected && !list.some((p) => p.id === selected)) {
      selectionClearedByRemoval = true;
      setHomeProjectID(undefined);
      setStore((s) => {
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
      setHomeProjectID(list[0].id);
  });

  // One-way Router -> Layout sync (URL is the single source of truth for routed views).
  const syncRouterLayout = (
    view: KabiroRouteView | undefined,
    pid: string | undefined,
    tid: string | undefined,
  ) => {
    if (!view) return;
    if (pid) core.hydrateProjectState(pid);
    if (view !== "home" && view !== "project") projectSetup?.show(false);
    if (view === "ticket" && pid && tid)
      core.recordRecentTicket(
        pid,
        tid,
        untrack(() => core.board.ticketIndex().byID.get(tid)?.title) ?? tid.slice(0, 8),
      );
    const routedView = routeViewToWorkspaceView(view);
    if (routedView) {
      windowState.setEphemeralActive(false);
      if (!untrack(() => windowState.hasPane("document"))) windowState.openStageTab(routedView);
      return;
    }
    if (view === "home" || view === "project") {
      if (windowState.consumePreserveEphemeral()) return;
      windowState.openStageBoard();
    }
  };
  if (router) {
    createChangeEffect(
      () => [router.view(), router.projectID(), router.ticketID()] as const,
      ([view, pid, tid]) => syncRouterLayout(view, pid, tid),
    );
  }

  return {
    workspaceActions,
    reads,
    inboxState: { inbox, inboxFeedbackID, startInboxItem },
    navigateTo,
  };
}

export type DesktopControllers = ReturnType<typeof createKabiroWorkspaceControllers>;
