import type { useNavigate } from "@tanstack/solid-router";
import type { Accessor, Setter } from "solid-js";
import { createMemo, createSignal, onSettled, untrack } from "solid-js";
import { type DesktopBackgroundKey, defaultDesktopBackgroundKey } from "#domain/interface";
import { plainErrorMessage } from "../../shared/command-error";
import { createSettingsAction } from "../../shared/settings-action";
import { t } from "../i18n/client";
import {
  type ActiveStagePane,
  isUuid,
  type KabiroRouteView,
  parseProjectIDFromPath,
  type RootSearchParams,
  type SettingsRouteCategory,
  type SettingsRouteScope,
} from "../navigation/params";
import { readCachedDesktopBackground } from "../ui/theme";
import type {
  ChatTarget,
  DesktopProject,
  DesktopSpaceKind,
  IDEPaneState,
  PreviewPaneState,
  ProjectPaneState,
  TicketDetail,
  WorkspaceView,
} from "./desktop-space-state";
import type { DesktopCore } from "./kabiro";
import type { createKabiroAgentState } from "./kabiro-agent-state";

export const desktopBackgrounds = (
  [
    ["seaport-at-sunrise", "A Seaport at Sunrise", "Claude Lorrain", "1674"],
    ["the-harvesters", "The Harvesters", "Pieter Bruegel the Elder", "1565"],
    ["vesuvius-from-portici", "Eruption of Vesuvius", "Joseph Wright of Derby", "c. 1774–1776"],
    ["gulf-of-marseille", "The Gulf of Marseille", "Paul Cézanne", "c. 1885"],
    ["grand-canal-venice", "The Grand Canal, Venice", "Canaletto", "1730s"],
    ["keelmen-by-moonlight", "Keelmen Heaving in Coals by Moonlight", "J. M. W. Turner", "1835"],
  ] as readonly [DesktopBackgroundKey, string, string, string][]
).map(([key, title, artist, date]) => ({ key, title, artist, date }));

const applyBackground = (key: DesktopBackgroundKey, projectID?: string) => {
  document.documentElement.dataset["background"] = key;
  try {
    localStorage.setItem("kabiro:bg:last", key);
    if (projectID) localStorage.setItem(`kabiro:bg:project:${projectID}`, key);
  } catch {}
};

type DesktopMenuOverlay = "none" | "project-menu" | "profile-menu";

export const routeViewToWorkspaceView = (
  view: KabiroRouteView | undefined,
): WorkspaceView | undefined =>
  view === "ticket" || view === "unavailable"
    ? "ticket"
    : view === "system" || view === "knowledge" || view === "settings" || view === "trash"
      ? view
      : undefined;

export function createProjectPanes(projectID: Accessor<string | undefined>) {
  const [byProject, setByProject] = createSignal<Record<string, ProjectPaneState>>({});
  const keyOf = (key?: string) => key ?? projectID() ?? "kabiro";
  const current = () => byProject()[keyOf()];
  const patch = (key: string, fn: (cur: ProjectPaneState) => ProjectPaneState) =>
    setByProject((all) => {
      const prev = all[key] ?? {};
      const next = fn(prev);
      return next === prev ? all : { ...all, [key]: next };
    });

  return {
    ide: () => current()?.ide,
    preview: () => current()?.preview,
    personalWorkspaceID: () => current()?.personalWorkspaceID,
    drafts: () => current()?.drafts ?? [],
    setIDE: (ide: IDEPaneState, key?: string) =>
      patch(keyOf(key), (cur) => ({
        ...cur,
        ide,
        ...(!ide.changeID && ide.workspaceID ? { personalWorkspaceID: ide.workspaceID } : {}),
      })),
    setPreview: (preview: PreviewPaneState, key?: string) =>
      patch(keyOf(key), (cur) => ({ ...cur, preview })),
    upsertDraft: (id: string, label: string, key?: string) =>
      patch(keyOf(key), (cur) => {
        const prev = cur.drafts ?? [];
        const entry = { id, label };
        return {
          ...cur,
          drafts: prev.some((d) => d.id === id)
            ? prev.map((d) => (d.id === id ? entry : d))
            : [...prev, entry],
        };
      }),
    closeDraft(id: string, key?: string): boolean {
      const k = keyOf(key);
      if (!byProject()[k]?.drafts?.some((d) => d.id === id)) return false;
      patch(k, (s) => ({
        ...s,
        drafts: (s.drafts ?? []).filter((d) => d.id !== id),
      }));
      return true;
    },
    followStaging(targetProjectID: string, readyAttemptID: string | undefined) {
      if (!readyAttemptID) return;
      const stagingID = `preview:staging:${targetProjectID}`;
      patch(targetProjectID, (cur) => {
        const p = cur.preview;
        return !p ||
          !(p.id === stagingID || p.id.startsWith(`${stagingID}:`)) ||
          p.attemptID === readyAttemptID
          ? cur
          : { ...cur, preview: { ...p, attemptID: readyAttemptID } };
      });
    },
  };
}

export type ProjectPanes = ReturnType<typeof createProjectPanes>;

export function createKabiroWindowState(deps: {
  routeView: Accessor<KabiroRouteView | undefined>;
  routeSearch: Accessor<RootSearchParams>;
  canDevelopProject: Accessor<boolean>;
  selectedProjectID: Accessor<string | undefined>;
  selectedProject: Accessor<DesktopProject | undefined>;
  chatTarget: Accessor<ChatTarget>;
  canManageProject: () => boolean;
  saveDesktopBackground: (projectId: string, key: DesktopBackgroundKey) => Promise<unknown>;
  setError: Setter<string>;
  onPersistDesktopState: (pid: string, chatOpen: boolean, ticketId: string | null) => void;
}) {
  const [chatOpen, setChatOpen] = createSignal(false);
  const [chatFull, setChatFull] = createSignal(false);
  const [narrowPane, setNarrowPane] = createSignal<"chat" | "stage">("stage");
  const [activeMenu, setActiveMenu] = createSignal<DesktopMenuOverlay>("none");
  const [narrowViewport, setNarrowViewport] = createSignal(false);
  const bgCmd = createSettingsAction();

  const activeDraftID = createMemo(() => {
    const { pane, draft } = deps.routeSearch();
    const pid = deps.selectedProjectID();
    if (pane || !draft || !pid) return undefined;
    const prefix = `ticket-draft:${pid}`;
    return draft === prefix || draft.startsWith(`${prefix}:`) ? draft : undefined;
  });
  const desktopSpace = createMemo<DesktopSpaceKind>(() => {
    const { pane } = deps.routeSearch();
    if (pane === "ide" && deps.canDevelopProject()) return "ide";
    if (pane === "preview") return "preview";
    if (activeDraftID()) return "ticket-draft";
    return routeViewToWorkspaceView(deps.routeView()) ?? "board";
  });
  const workspaceVisible = () => desktopSpace() !== "board";

  const persistState = (nextChatOpen = untrack(chatOpen), targetOverride?: ChatTarget) => {
    const pid = untrack(deps.selectedProjectID);
    if (!pid) return;
    const target = targetOverride ?? untrack(deps.chatTarget);
    deps.onPersistDesktopState(
      pid,
      nextChatOpen,
      target.kind === "ticket" ? target.ticketID : null,
    );
  };
  const setChat = (nextOpen: boolean, nextFull = false, nextNarrow?: "chat" | "stage") => {
    const changed = nextOpen !== untrack(chatOpen);
    setChatOpen(nextOpen);
    setChatFull(nextOpen && nextFull);
    if (nextNarrow) setNarrowPane(nextNarrow);
    if (changed) persistState(nextOpen);
  };
  const dockChat = (options?: {
    openOnlyIfClosed?: boolean | undefined;
    full?: boolean | undefined;
  }) => {
    const full = Boolean(options?.full);
    if (options?.openOnlyIfClosed && untrack(chatOpen)) {
      if (untrack(narrowViewport)) setNarrowPane("chat");
      return;
    }
    setChat(true, full, untrack(narrowViewport) ? "chat" : undefined);
  };
  const closeChat = () => setChat(false, false, "stage");
  const showStage = () => {
    setChatFull(false);
    setNarrowPane("stage");
  };

  const desktopBackgroundKey = () =>
    deps.selectedProject()?.desktopBackgroundKey ??
    readCachedDesktopBackground(
      deps.selectedProjectID() ?? parseProjectIDFromPath(window.location.pathname),
    ) ??
    defaultDesktopBackgroundKey;
  const syncBackground = (project?: DesktopProject) => {
    document.documentElement.dataset["background"] =
      project?.desktopBackgroundKey ?? untrack(desktopBackgroundKey);
    if (project?.desktopBackgroundKey) applyBackground(project.desktopBackgroundKey, project.id);
  };

  onSettled(() => {
    syncBackground(untrack(deps.selectedProject));
    const query = window.matchMedia("(max-width: 760px)");
    const update = () => {
      setActiveMenu("none");
      setNarrowViewport(query.matches);
    };
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  });

  return {
    desktopSpace,
    workspaceVisible,
    agentOpen: chatOpen,
    chatExpanded: chatFull,
    activeDraftID,
    setAgentOpen: (value: boolean) => (value ? dockChat({ openOnlyIfClosed: true }) : closeChat()),
    dockChat,
    closeChat,
    showStage,
    persistDesktopState: (targetOverride?: ChatTarget) => persistState(undefined, targetOverride),
    syncBackground,
    narrowPane,
    setNarrowPane,
    narrowViewport,
    activeMenu,
    setActiveMenu,
    toggleMenu: (menu: Exclude<DesktopMenuOverlay, "none">) =>
      setActiveMenu(untrack(activeMenu) === menu ? "none" : menu),
    closeMenus: () => untrack(activeMenu) !== "none" && setActiveMenu("none"),
    desktopBackgroundKey,
    savingBackground: () => bgCmd.pending(),
    async chooseDesktopBackground(key: DesktopBackgroundKey) {
      const project = deps.selectedProject();
      if (
        !project ||
        !deps.canManageProject() ||
        bgCmd.pending() ||
        key === project.desktopBackgroundKey
      )
        return;
      applyBackground(key, project.id);
      const res = await bgCmd.mutate(() => deps.saveDesktopBackground(project.id, key));
      if (!res.ok)
        deps.setError(
          t("desktop.backgroundSaveFailed", {
            project: project.name,
            reason: bgCmd.error() ? plainErrorMessage(bgCmd.error()) : t("desktop.tryAgain"),
          }),
        );
    },
  };
}

export function createKabiroNavigation(deps: {
  core: DesktopCore;
  agentState: Pick<ReturnType<typeof createKabiroAgentState>, "resetAgentView">;
  abortInboxNav: () => void;
  setInboxFeedbackID: (value: string | undefined) => void;
  refreshTicketDetail: (ticketID?: string) => Promise<TicketDetail | undefined>;
  refreshConversation: (projectID?: string, ticketID?: string) => Promise<unknown>;
  navigate: ReturnType<typeof useNavigate>;
}) {
  const c = deps.core;
  const openBoard = (navigate = true, projectOverride?: string) => {
    c.windowState.closeMenus();
    c.windowState.showStage();
    const pid = projectOverride ?? c.selectedProjectID();
    if (navigate)
      return Promise.resolve(
        pid
          ? deps.navigate({ to: "/projects/$projectId", params: { projectId: pid }, search: {} })
          : deps.navigate({ to: "/", search: {} }),
      );
  };
  const patchSearch = (patch: Partial<RootSearchParams>, replace = false) =>
    Promise.resolve(
      deps.navigate({
        to: ".",
        search: (prev) => ({ ...prev, ...patch }),
        replace,
      }),
    );
  const openPane = (pane: ActiveStagePane) => {
    c.windowState.showStage();
    return Promise.resolve(
      deps.navigate({
        to: ".",
        search: (prev) => ({
          ...prev,
          pane,
          draft: undefined,
          ...(prev.beside === pane ? { beside: undefined } : {}),
        }),
      }),
    );
  };
  const clearPane = () => {
    c.windowState.showStage();
    return patchSearch({ pane: undefined, draft: undefined });
  };
  const closeDraft = (id: string, navigateToBoard = true) => {
    const wasActive = c.windowState.activeDraftID() === id;
    if (c.panes.closeDraft(id) || wasActive) {
      if (wasActive) {
        if (navigateToBoard) void openBoard();
        else void clearPane();
      }
    }
  };

  return {
    navigate: deps.navigate,
    openBoard,
    openPane,
    clearPane,
    openSystemSpace: (tab?: "topology" | "releases" | "signals") => {
      const pid = c.selectedProjectID();
      c.windowState.showStage();
      return pid
        ? Promise.resolve(
            deps.navigate({
              to: "/projects/$projectId/system",
              params: { projectId: pid },
              search: tab ? { tab } : {},
            }),
          )
        : undefined;
    },
    openWikiSpace: (pageID?: string, projectOverride?: string) => {
      const pid = projectOverride ?? c.selectedProjectID();
      c.windowState.showStage();
      if (!pid) return undefined;
      return Promise.resolve(
        pageID
          ? deps.navigate({
              to: "/projects/$projectId/wiki/$pageId",
              params: { projectId: pid, pageId: pageID },
              search: {},
            })
          : deps.navigate({
              to: "/projects/$projectId/wiki",
              params: { projectId: pid },
              search: {},
            }),
      );
    },
    openTrash: () => {
      const pid = c.selectedProjectID();
      c.windowState.showStage();
      return pid
        ? Promise.resolve(
            deps.navigate({
              to: "/projects/$projectId/trash",
              params: { projectId: pid },
              search: {},
            }),
          )
        : undefined;
    },
    openDraft(id: string, label: string) {
      deps.abortInboxNav();
      c.panes.upsertDraft(id, label);
      c.windowState.showStage();
      return patchSearch({ pane: undefined, draft: id });
    },
    closeDraft,
    closeDocument() {
      const draftID = c.windowState.activeDraftID();
      if (draftID) return closeDraft(draftID, true);
      const [pid, tid] = [c.selectedProjectID(), c.selectedTicketID()];
      if (c.windowState.desktopSpace() === "ticket" && pid && tid) c.removeRecentTicket(pid, tid);
      openBoard();
    },
    openSettings(
      selection?: { scope: SettingsRouteScope; category: SettingsRouteCategory },
      projectOverride?: string,
    ) {
      c.windowState.closeMenus();
      c.windowState.showStage();
      const projectID =
        projectOverride ??
        (c.projectSetup?.visible()
          ? c.projectSetup.created()?.projectID
          : c.board.selectedProject()?.id);
      const search = {
        ...(selection?.scope ? { scope: selection.scope } : {}),
        ...(selection?.category ? { category: selection.category } : {}),
      };
      return Promise.resolve(
        projectID
          ? deps.navigate({
              to: "/projects/$projectId/settings",
              params: { projectId: projectID },
              search,
            })
          : deps.navigate({ to: "/settings", search }),
      );
    },
    selectTicket(ticketID: string, fromInbox = false, read = true, projectOverride?: string) {
      if (!fromInbox) deps.abortInboxNav();
      deps.setInboxFeedbackID(undefined);
      const pid = projectOverride ?? c.selectedProjectID();
      const same = c.selectedTicketID() === ticketID;
      if (!same) deps.agentState.resetAgentView();
      c.windowState.showStage();
      const nav = pid
        ? Promise.resolve(
            deps.navigate({
              to: "/projects/$projectId/tickets/$ticketId",
              params: { projectId: pid, ticketId: ticketID },
              search: {},
            }),
          )
        : undefined;
      if (read && same) void deps.refreshTicketDetail(ticketID).catch(() => undefined);
      if (read && c.assistantTicketID() === ticketID)
        void deps.refreshConversation(pid, ticketID).catch(() => undefined);
      return nav;
    },
    selectProject(projectID: string, fromInbox = false, navigate = true) {
      if (!fromInbox) {
        deps.abortInboxNav();
        c.setStore((s) => {
          s.crossProjectReturn = undefined;
        });
      }
      if (navigate || fromInbox) c.projectSetup?.show(false);
      deps.agentState.resetAgentView();
      const switching = c.selectedProjectID() !== projectID;
      if (!switching)
        c.setStore((s) => {
          s.chatTarget = { kind: "orchestrator" };
        });
      else c.setHomeProjectID(projectID);
      c.windowState.showStage();
      c.conversationState.replace(undefined);
      if (!switching && c.windowState.agentOpen())
        void deps.refreshConversation(projectID, c.assistantTicketID()).catch(() => undefined);
      c.windowState.closeMenus();
      if (navigate)
        return Promise.resolve(
          deps.navigate({
            to: "/projects/$projectId",
            params: { projectId: projectID },
            search: {},
          }),
        );
    },
  };
}

export type KabiroNavigation = ReturnType<typeof createKabiroNavigation>;

const desktopStateKey = (userID: string, projectID: string) =>
  `kabiro:desktop-state:${userID}:${projectID}`;

export function readStoredDesktopState(userID: string, projectID: string) {
  try {
    const p = JSON.parse(
      globalThis.localStorage?.getItem(desktopStateKey(userID, projectID)) ?? "null",
    ) as Record<string, unknown> | null;
    if (
      p &&
      typeof p === "object" &&
      Object.keys(p).every((k) => k === "chatOpen" || k === "activeThreadTicketId") &&
      typeof p["chatOpen"] === "boolean" &&
      (p["activeThreadTicketId"] === null || isUuid(p["activeThreadTicketId"]))
    )
      return {
        chatOpen: p["chatOpen"],
        activeThreadTicketId: p["activeThreadTicketId"] as string | null,
      };
  } catch {}
  return { chatOpen: false, activeThreadTicketId: null as string | null };
}

export function writeStoredDesktopState(
  userID: string,
  projectID: string,
  state: { chatOpen: boolean; activeThreadTicketId: string | null },
) {
  try {
    globalThis.localStorage?.setItem(
      desktopStateKey(userID, projectID),
      JSON.stringify({
        chatOpen: state.chatOpen,
        activeThreadTicketId: state.activeThreadTicketId,
      }),
    );
  } catch {}
}
