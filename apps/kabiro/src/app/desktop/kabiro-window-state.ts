import type { Accessor, Setter } from "solid-js";
import { createMemo, createSignal, onSettled, untrack } from "solid-js";
import { type DesktopBackgroundKey, defaultDesktopBackgroundKey } from "#domain/interface";
import { plainErrorMessage } from "../../shared/command-error";
import { t } from "../i18n/client";
import {
  isUuid,
  type KabiroRouteView,
  parseProjectIDFromPath,
  type SettingsRouteCategory,
  type SettingsRouteScope,
} from "../navigation/params";
import { createScopedCommand } from "../ui/client";
import { readCachedDesktopBackground } from "../ui/theme";
import {
  type ChatTarget,
  closePane as closeLayoutPane,
  createInitialDesktopLayout,
  type DesktopLayoutState,
  type DesktopProject,
  type DesktopRouteTarget,
  type DesktopSpaceKind,
  defaultStageSlot,
  dockChat as dockLayoutChat,
  type EphemeralDocumentView,
  type IDEPaneState,
  type LayoutOptions,
  type OpenSlotMode,
  openLayout,
  type PreviewPaneState,
  type ProjectPaneState,
  resolveDesktopSpace,
  resolvePaneLayout,
  type SplitPaneSlot,
  type StagePaneSlot,
  swapPanes as swapLayoutPanes,
  type TicketDetail,
  type WorkspaceView,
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
  ] as const
).map(([key, title, artist, date]: readonly [DesktopBackgroundKey, string, string, string]) => ({
  key,
  title,
  artist,
  date,
}));

const applyBackground = (key: DesktopBackgroundKey, projectID?: string) => {
  if (typeof document !== "undefined") document.documentElement.dataset["background"] = key;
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
    : view === "system" || view === "knowledge" || view === "settings"
      ? view
      : undefined;

const resolveBesideCompanion = (l: DesktopLayoutState): SplitPaneSlot =>
  l.primary === "chat"
    ? "chat"
    : l.primary === "ide" || l.secondary === "ide"
      ? "ide"
      : l.primary === "preview" || l.secondary === "preview"
        ? "preview"
        : "board";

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
    active: () => current()?.active,
    hasKabiroEphemeral: () =>
      Boolean(byProject()["kabiro"]?.active || byProject()["kabiro"]?.drafts?.length),
    setIDE(ide: IDEPaneState, activate = true, key?: string) {
      patch(keyOf(key), (cur) => ({
        ...cur,
        ide,
        ...(!ide.changeID && ide.workspaceID ? { personalWorkspaceID: ide.workspaceID } : {}),
        ...(activate ? { active: { view: "ide" as const } } : {}),
      }));
    },
    setPreview(preview: PreviewPaneState, activate = true, key?: string) {
      patch(keyOf(key), (cur) => ({
        ...cur,
        preview,
        ...(activate ? { active: { view: "preview" as const } } : {}),
      }));
    },
    openEphemeral(view: EphemeralDocumentView, key?: string) {
      patch(keyOf(key), (cur) => {
        if (view.view !== "ticket-draft") return { ...cur, active: view };
        const prev = cur.drafts ?? [];
        const drafts = prev.some((d) => d.id === view.id)
          ? prev.map((d) => (d.id === view.id ? { id: view.id, label: view.label } : d))
          : [...prev, { id: view.id, label: view.label }];
        return { ...cur, drafts, active: view };
      });
    },
    updateDraftLabel(id: string, label: string, key?: string) {
      patch(keyOf(key), (cur) => ({
        ...cur,
        drafts: (cur.drafts ?? []).map((d) => (d.id === id ? { id, label } : d)),
        ...(cur.active?.view === "ticket-draft" && cur.active.id === id
          ? { active: { view: "ticket-draft" as const, id, label } }
          : {}),
      }));
    },
    closeDraft(id: string, key?: string): boolean {
      const k = keyOf(key);
      if (!byProject()[k]?.drafts?.some((d) => d.id === id)) return false;
      patch(k, (s) => ({
        ...s,
        drafts: (s.drafts ?? []).filter((d) => d.id !== id),
        ...(s.active?.view === "ticket-draft" && s.active.id === id ? { active: undefined } : {}),
      }));
      return true;
    },
    clearActive(id?: string, key?: string): boolean {
      const k = keyOf(key);
      const active = byProject()[k]?.active;
      if (!active || (id && (!("id" in active) || active.id !== id))) return false;
      patch(k, (s) => ({ ...s, active: undefined }));
      return true;
    },
    followStaging(targetProjectID: string, readyAttemptID: string | undefined) {
      if (!readyAttemptID) return;
      const stagingID = `preview:staging:${targetProjectID}`;
      patch(targetProjectID, (cur) => {
        const p = cur.preview;
        if (
          !p ||
          !(p.id === stagingID || p.id.startsWith(`${stagingID}:`)) ||
          p.attemptID === readyAttemptID
        )
          return cur;
        return { ...cur, preview: { ...p, attemptID: readyAttemptID } };
      });
    },
  };
}

export type ProjectPanes = ReturnType<typeof createProjectPanes>;

export function createKabiroWindowState(deps: {
  panes: Pick<ProjectPanes, "active" | "clearActive">;
  routeView?: Accessor<KabiroRouteView | undefined> | undefined;
  selectedProjectID: Accessor<string | undefined>;
  selectedProject: Accessor<DesktopProject | undefined>;
  chatTarget?: Accessor<ChatTarget> | undefined;
  canManageProject: () => boolean;
  saveDesktopBackground: (projectId: string, key: DesktopBackgroundKey) => Promise<unknown>;
  setError: Setter<string>;
  onPersistDesktopState?:
    | ((pid: string, chatOpen: boolean, activeThreadTicketId: string | null) => void)
    | undefined;
}) {
  const [layoutState, setLayoutState] = createSignal<DesktopLayoutState>(
    createInitialDesktopLayout(),
  );
  const [activeMenu, setActiveMenu] = createSignal<DesktopMenuOverlay>("none");
  const [narrowViewport, setNarrowViewport] = createSignal(false);
  const bgCmd = createScopedCommand();

  const workspaceVisible = () => layoutState().workspaceVisible;
  const agentOpen = () => layoutState().primary === "chat";
  const activeEphemeral = () => (workspaceVisible() ? deps.panes.active() : undefined);
  const workspaceView = createMemo<WorkspaceView | undefined>(() =>
    !workspaceVisible()
      ? undefined
      : (deps.panes.active()?.view ?? routeViewToWorkspaceView(deps.routeView?.())),
  );
  const desktopSpace = createMemo(() => resolveDesktopSpace(workspaceVisible(), workspaceView()));
  const layout = createMemo(() => resolvePaneLayout(layoutState(), desktopSpace()));
  const currentStageSlot = (): StagePaneSlot => defaultStageSlot(untrack(desktopSpace));

  const persistState = (nextChatOpen = untrack(agentOpen), targetOverride?: ChatTarget) => {
    const pid = untrack(deps.selectedProjectID);
    if (!pid) return;
    const target = targetOverride ?? untrack(() => deps.chatTarget?.());
    deps.onPersistDesktopState?.(
      pid,
      nextChatOpen,
      target?.kind === "ticket" ? target.ticketID : null,
    );
  };

  function updateLayout(updater: (cur: DesktopLayoutState) => DesktopLayoutState) {
    let chatChanged = false;
    let committed = untrack(layoutState);
    setLayoutState((prev) => {
      const next = updater(prev);
      committed = next;
      if (next === prev) return prev;
      chatChanged = (next.primary === "chat") !== (prev.primary === "chat");
      return next;
    });
    if (chatChanged) persistState(committed.primary === "chat");
  }

  const open = (slot: SplitPaneSlot, mode: OpenSlotMode = "solo", options?: LayoutOptions) =>
    updateLayout((cur) => openLayout(cur, slot, mode, options));
  const openStageTab = (view: WorkspaceView) =>
    open(view === "ide" ? "ide" : view === "preview" ? "preview" : "document", "stage", {
      workspaceVisible: true,
    });
  const dockChat = (options?: { openOnlyIfClosed?: boolean | undefined }) =>
    updateLayout((cur) =>
      dockLayoutChat(cur, currentStageSlot(), {
        narrow: untrack(narrowViewport),
        openOnlyIfClosed: options?.openOnlyIfClosed,
      }),
    );
  const closeChat = () => updateLayout((cur) => closeLayoutPane(cur, "chat", currentStageSlot()));
  const clearStageSplit = () => open(currentStageSlot(), "stage");

  function openDocumentPane(
    openTab: () => void,
    options?: { beside?: boolean | undefined; space?: DesktopSpaceKind | undefined },
  ) {
    const companion =
      options?.beside && (!options.space || desktopSpace() !== options.space)
        ? resolveBesideCompanion(layoutState())
        : undefined;
    if (companion === undefined) {
      clearStageSplit();
      openTab();
      return;
    }
    openTab();
    open("document", { beside: companion }, { workspaceVisible: true });
  }

  const desktopBackgroundKey = () =>
    deps.selectedProject()?.desktopBackgroundKey ??
    readCachedDesktopBackground(
      deps.selectedProjectID() ??
        (typeof window !== "undefined"
          ? parseProjectIDFromPath(window.location.pathname)
          : undefined),
    ) ??
    defaultDesktopBackgroundKey;

  const syncBackground = (project?: DesktopProject) => {
    const key = project?.desktopBackgroundKey ?? untrack(desktopBackgroundKey);
    if (typeof document !== "undefined") document.documentElement.dataset["background"] = key;
    if (project?.desktopBackgroundKey) applyBackground(project.desktopBackgroundKey, project.id);
  };

  onSettled(() => {
    syncBackground(untrack(deps.selectedProject));
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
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
    layoutState,
    layout,
    hasPane: (slot: SplitPaneSlot) => layout().primary === slot || layout().secondary === slot,
    workspaceVisible,
    activeEphemeral,
    workspaceView,
    desktopSpace,
    agentOpen,
    chatExpanded: () => layoutState().primary === "chat" && layoutState().secondary === null,
    setAgentOpen: (value: boolean) => (value ? dockChat({ openOnlyIfClosed: true }) : closeChat()),
    openStageTab,
    openStageBoard: () => {
      deps.panes.clearActive();
      open("board", "stage", { workspaceVisible: false });
    },
    openSolo: (slot: SplitPaneSlot, options?: LayoutOptions) => open(slot, "solo", options),
    openBeside: (left: SplitPaneSlot, right: SplitPaneSlot | null, options?: LayoutOptions) =>
      open(left, { beside: right }, options),
    swapPanes: () => updateLayout(swapLayoutPanes),
    dockChat,
    closeChat,
    clearStageSplit,
    openDocumentPane,
    persistDesktopState: (targetOverride?: ChatTarget) => persistState(undefined, targetOverride),
    syncBackground,
    narrowSplitPane: () => layoutState().narrowPane,
    setNarrowSplitPane: (pane: "primary" | "secondary") =>
      setLayoutState((cur) => (cur.narrowPane === pane ? cur : { ...cur, narrowPane: pane })),
    narrowViewport,
    activeMenu,
    setActiveMenu,
    toggleMenu: (menu: Exclude<DesktopMenuOverlay, "none">) =>
      setActiveMenu(untrack(activeMenu) === menu ? "none" : menu),
    closeMenus: () => untrack(activeMenu) !== "none" && setActiveMenu("none"),
    projectMenuOpen: () => activeMenu() === "project-menu",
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
  core: Pick<
    DesktopCore,
    | "panes"
    | "windowState"
    | "store"
    | "setStore"
    | "selectedProjectID"
    | "selectedTicketID"
    | "setHomeProjectID"
    | "assistantTicketID"
    | "board"
    | "conversationState"
    | "projectSetup"
  >;
  agentState: Pick<ReturnType<typeof createKabiroAgentState>, "resetAgentView">;
  abortInboxNav: () => void;
  setInboxFeedbackID: (value: string | undefined) => void;
  refreshTicketDetail: (ticketID?: string) => Promise<TicketDetail | undefined>;
  refreshConversation: (projectID?: string, ticketID?: string) => Promise<unknown>;
  navigateTo: (target: DesktopRouteTarget, replace?: boolean) => Promise<void> | void;
}) {
  const {
    panes,
    windowState,
    store,
    setStore,
    selectedProjectID,
    selectedTicketID,
    setHomeProjectID,
    assistantTicketID,
    board,
    conversationState,
    projectSetup,
  } = deps.core;
  const openBoard = (navigate = true, projectOverride?: string) => {
    windowState.closeMenus();
    windowState.openStageBoard();
    const pid = projectOverride ?? selectedProjectID();
    if (navigate)
      return deps.navigateTo(pid ? { view: "project", projectID: pid } : { view: "home" });
  };
  const openDocumentRoute = (
    view: "system" | "knowledge",
    space: "system" | "wiki",
    target: DesktopRouteTarget,
    beside = false,
  ) =>
    windowState.openDocumentPane(
      () => {
        panes.clearActive();
        windowState.openStageTab(view);
        void deps.navigateTo(target);
      },
      { beside, space },
    );

  return {
    navigateTo: deps.navigateTo,
    openBoard,
    openSystemSpace(beside = false, initialTab?: "topology" | "releases" | "signals") {
      const pid = selectedProjectID();
      if (pid)
        openDocumentRoute(
          "system",
          "system",
          { view: "system", projectID: pid, ...(initialTab ? { tab: initialTab } : {}) },
          beside,
        );
    },
    openWikiSpace(beside = false) {
      const pid = selectedProjectID();
      if (pid)
        openDocumentRoute("knowledge", "wiki", { view: "knowledge", projectID: pid }, beside);
    },
    openEphemeral(view: EphemeralDocumentView) {
      deps.abortInboxNav();
      panes.openEphemeral(view);
      windowState.openStageTab(view.view);
      if (view.view === "epic-proposal" && !store.epicProposals[view.proposalID])
        void deps.refreshConversation();
    },
    closeEphemeral(id: string, navigateToBoard = true) {
      const active = windowState.activeEphemeral();
      const wasActive = Boolean(active && "id" in active && active.id === id);
      const closed = panes.closeDraft(id) || panes.clearActive(id);
      if (closed && wasActive && navigateToBoard) openBoard();
    },
    openSettings(
      selection?: { scope: SettingsRouteScope; category: SettingsRouteCategory },
      projectOverride?: string,
    ) {
      windowState.closeMenus();
      panes.clearActive();
      const projectID =
        projectOverride ??
        (projectSetup?.visible() ? projectSetup.created()?.projectID : board.selectedProject()?.id);
      windowState.openStageTab("settings");
      return deps.navigateTo({
        view: "settings",
        ...(projectID ? { projectID } : {}),
        ...(selection ?? {}),
      });
    },
    selectTicket(ticketID: string, fromInbox = false, read = true, projectOverride?: string) {
      if (!fromInbox) deps.abortInboxNav();
      deps.setInboxFeedbackID(undefined);
      const pid = projectOverride ?? selectedProjectID();
      const same = selectedTicketID() === ticketID;
      if (!same) deps.agentState.resetAgentView();
      panes.clearActive();
      windowState.openStageTab("ticket");
      const nav = pid ? deps.navigateTo({ view: "ticket", projectID: pid, ticketID }) : undefined;
      if (read && same) void deps.refreshTicketDetail(ticketID).catch(() => undefined);
      if (read && assistantTicketID() === ticketID)
        void deps.refreshConversation(pid, ticketID).catch(() => undefined);
      return nav;
    },
    selectProject(projectID: string, fromInbox = false, navigate = true) {
      if (!fromInbox) {
        deps.abortInboxNav();
        setStore((s) => {
          s.crossProjectReturn = undefined;
        });
      }
      if (navigate || fromInbox) projectSetup?.show(false);
      deps.agentState.resetAgentView();
      const switching = selectedProjectID() !== projectID;
      setStore((s) => {
        if (!switching) s.chatTarget = { kind: "orchestrator" };
      });
      if (switching) setHomeProjectID(projectID);
      windowState.openStageBoard();
      conversationState.replace(undefined);
      if (!switching && windowState.agentOpen())
        void deps.refreshConversation(projectID, assistantTicketID()).catch(() => undefined);
      windowState.closeMenus();
      if (navigate) return deps.navigateTo({ view: "project", projectID });
    },
  };
}

export type KabiroNavigation = ReturnType<typeof createKabiroNavigation>;

const desktopStateStorageKey = (userID: string, projectID: string) =>
  `kabiro:desktop-state:${userID}:${projectID}`;

export function readStoredDesktopState(userID: string, projectID: string) {
  try {
    const p = JSON.parse(
      globalThis.localStorage?.getItem(desktopStateStorageKey(userID, projectID)) ?? "null",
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
      desktopStateStorageKey(userID, projectID),
      JSON.stringify({
        chatOpen: state.chatOpen,
        activeThreadTicketId: state.activeThreadTicketId,
      }),
    );
  } catch {}
}
