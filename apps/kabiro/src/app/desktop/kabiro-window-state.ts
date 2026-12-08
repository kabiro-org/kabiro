import type { Accessor, Setter, SourceAccessor } from "solid-js";
import { createEffect, createMemo, createSignal, onSettled, untrack } from "solid-js";
import type { DesktopBackgroundKey } from "#domain/interface/background";
import { type KabiroZeroContext, type KabiroZeroSchema, zeroMutators } from "#zero-schema";
import type { useZero } from "#zero-solid";
import { orderedDesktopBackgrounds } from "./artworks";
import { plainErrorMessage } from "../../shared/command-error";
import { t } from "../i18n/client";
import { type ProjectWorkspaceState, selectedWorkspaceTab } from "../../shared/workspace-tabs";
import {
  projectIDFromPathname,
  readCachedDesktopBackground,
  writeCachedDesktopBackground,
} from "./background-cache";
import type { DesktopProject } from "./contracts";
import {
  type RuntimeSplitMode,
  resolveDesktopSpace,
  resolveSplitLayout,
  type SplitPaneSlot,
  type TicketArtifactMode,
} from "./desktop-space-state";
import {
  createBackgroundPickerState,
  createDesktopDomRefs,
  createFocusOpenerState,
  createInitialDesktopChromeState,
  type DesktopChromeEvent,
  type DesktopDomRefs,
  type DesktopMenuOverlay,
  deferEffect,
  type FocusOpenerState,
  isFocusableElement,
  resolveDesktopTitle,
  resolveNoticesInset,
  selectWorkspaceFocusSelector,
  shouldCancelWorkspaceFocusHandoff,
  shouldRestoreWorkspaceFocus,
  transitionDesktopChrome,
  updateBackgroundPickerExpanded,
} from "./window-state-machine";

export type { DesktopMenuOverlay } from "./window-state-machine";

function createDesktopFocusController(options: {
  refs: DesktopDomRefs;
  openers: FocusOpenerState;
  workspaceVisible: SourceAccessor<boolean>;
  setWorkspaceVisibleSignal: Setter<boolean>;
  setWorkspaceFocusTarget: Setter<string | undefined>;
}) {
  const { refs, openers, workspaceVisible, setWorkspaceVisibleSignal, setWorkspaceFocusTarget } =
    options;

  function setWorkspaceVisible(value: boolean) {
    const restore = shouldRestoreWorkspaceFocus(
      value,
      untrack(workspaceVisible),
      Boolean(
        refs.workspaceElement?.contains(document.activeElement) ||
          document.activeElement === document.body,
      ),
    );
    setWorkspaceVisibleSignal(value);
    if (!value) setWorkspaceFocusTarget(undefined);
    if (restore)
      requestAnimationFrame(() => {
        if (workspaceVisible()) return;
        // Cached Board updates and responsive navigation can replace the original button.
        const label = openers.workspace?.getAttribute("aria-label");
        const replacement = label
          ? Array.from(
              document.querySelectorAll<HTMLElement>(`button[aria-label="${CSS.escape(label)}"]`),
            ).find(isFocusableElement)
          : undefined;
        const target = isFocusableElement(openers.workspace) ? openers.workspace : replacement;
        target?.focus({ preventScroll: true });
      });
  }

  function captureWorkspaceOpener() {
    if (
      document.activeElement instanceof HTMLElement &&
      document.activeElement !== document.body &&
      !refs.workspaceElement?.contains(document.activeElement)
    )
      openers.workspace = document.activeElement;
  }

  function captureReopenOpener() {
    if (document.activeElement instanceof HTMLElement) openers.workspace = document.activeElement;
  }

  return {
    setWorkspaceVisible,
    captureWorkspaceOpener,
    captureReopenOpener,
  };
}

export async function commitZeroMutation(operation: Promise<unknown>) {
  const result = await operation;
  if (
    result &&
    typeof result === "object" &&
    "type" in result &&
    result.type === "error" &&
    "error" in result &&
    result.error &&
    typeof result.error === "object" &&
    "message" in result.error
  ) {
    throw new Error(String(result.error.message));
  }
}

export interface KabiroWindowStateDependencies {
  currentWorkspaceState: Accessor<ProjectWorkspaceState | undefined>;
  selectedProjectID: SourceAccessor<string | undefined>;
  selectedProject: Accessor<DesktopProject | undefined>;
  setProjectMenuOpen: Setter<boolean>;
  canManageProject: () => boolean;
  defaultBackgroundKey: () => DesktopBackgroundKey;
  zero: ReturnType<typeof useZero<KabiroZeroSchema, undefined, KabiroZeroContext>>;
  setError: Setter<string>;
}

export function createKabiroWindowState(dependencies: KabiroWindowStateDependencies) {
  const [workspaceVisible, setWorkspaceVisibleSignal] = createSignal(false);
  const [workspaceFocusTarget, setWorkspaceFocusTarget] = createSignal<string>();
  const [agentOpen, setAgentVisible] = createSignal(false);
  const [runtimeSplit, setRuntimeSplit] = createSignal<RuntimeSplitMode>("none");
  const [ticketArtifactMode, setTicketArtifactMode] = createSignal<TicketArtifactMode>("none");
  const [ticketChatOpen, setTicketChatOpen] = createSignal(false);
  const [secondaryPane, setSecondaryPane] = createSignal<SplitPaneSlot | null>(null);
  const [panesSwapped, setPanesSwapped] = createSignal(false);
  const [narrowSplitPane, setNarrowSplitPane] = createSignal<"primary" | "secondary">("primary");
  const [chrome, setChrome] = createSignal(createInitialDesktopChromeState());
  const refs = createDesktopDomRefs();
  const openers = createFocusOpenerState();

  function setAgentOpen(value: boolean | ((previous: boolean) => boolean)) {
    const next = typeof value === "function" ? value(untrack(agentOpen)) : value;
    setAgentVisible(next);
    if (next) {
      setTicketChatOpen(true);
      if (untrack(ticketArtifactMode) === "split-ide-preview") {
        setTicketArtifactMode("document");
      }
      if (untrack(narrowViewport) && untrack(ticketArtifactMode) !== "none") {
        setNarrowSplitPane("secondary");
      }
    }
    return next;
  }

  function dispatchChrome(event: DesktopChromeEvent) {
    const next = transitionDesktopChrome(untrack(chrome), event);
    setChrome(next);
    dependencies.setProjectMenuOpen(next.activeMenu === "project-menu");
    return next;
  }

  const activeMenu = createMemo(() => chrome().activeMenu);
  const narrowViewport = createMemo(() => chrome().narrowViewport);
  const projectMenuOpen = () => activeMenu() === "project-menu";

  const setActiveMenu = (menu: DesktopMenuOverlay) => dispatchChrome({ type: "set-menu", menu });
  const toggleMenu = (menu: Exclude<DesktopMenuOverlay, "none">) =>
    dispatchChrome({ type: "toggle-menu", menu });
  const closeMenus = () => dispatchChrome({ type: "close-menus" });

  function setProjectMenuOpen(value: boolean | ((previous: boolean) => boolean)) {
    const next = typeof value === "function" ? value(untrack(projectMenuOpen)) : value;
    if (next) setActiveMenu("project-menu");
    else if (untrack(activeMenu) === "project-menu") closeMenus();
    return next;
  }

  const focus = createDesktopFocusController({
    refs,
    openers,
    workspaceVisible,
    setWorkspaceVisibleSignal,
    setWorkspaceFocusTarget,
  });

  const activeWorkspaceTab = () => {
    if (!workspaceVisible()) return undefined;
    return selectedWorkspaceTab(dependencies.currentWorkspaceState());
  };
  const workspaceView = () => activeWorkspaceTab()?.view;
  const desktopSpace = createMemo(() =>
    resolveDesktopSpace(workspaceVisible(), activeWorkspaceTab()),
  );
  const stageSplit = createMemo(
    () =>
      resolveSplitLayout({
        space: desktopSpace(),
        runtimeSplit: runtimeSplit(),
        ticketArtifactMode: ticketArtifactMode(),
        ticketChatOpen: ticketChatOpen(),
        secondaryPane: secondaryPane(),
        panesSwapped: panesSwapped(),
      }).split,
  );

  createEffect(stageSplit, (split) => {
    if (!split) setPanesSwapped(false);
  });

  // Sync agentOpen with the current space so conversation subscriptions stay accurate.
  createEffect(
    () => [desktopSpace(), ticketChatOpen(), ticketArtifactMode(), secondaryPane()] as const,
    ([space, chatOpen, artifactMode, secondary]) => {
      const shouldBeOpen =
        space === "chat" ||
        secondary === "chat" ||
        (space === "ticket" &&
          (artifactMode === "none" || (chatOpen && artifactMode !== "split-ide-preview")));
      if (untrack(agentOpen) !== shouldBeOpen) setAgentVisible(shouldBeOpen);
    },
  );

  // Lasting notices take layout space so they never hide the window tab bar or Board controls.
  onSettled(() => {
    const root = refs.desktopElement;
    const notices = refs.noticesElement;
    if (!root || !notices) return;
    const measure = () => {
      root.style.setProperty("--notices-inset", resolveNoticesInset(notices.children));
    };
    const observer = new ResizeObserver(measure);
    observer.observe(notices);
    measure();
    return () => {
      observer.disconnect();
      root.style.removeProperty("--notices-inset");
    };
  });

  onSettled(() => {
    const query = window.matchMedia("(max-width: 760px)");
    const update = () => {
      dispatchChrome({ type: "viewport-changed", narrow: query.matches });
    };
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  });

  createEffect(
    () => [workspaceVisible(), activeWorkspaceTab()?.id, workspaceFocusTarget()] as const,
    ([visible, id, requested]) => {
      if (!visible || !id || requested !== id) return;
      return deferEffect(onSettled, (signal) => {
        const panel = document.getElementById("workspace-view-panel");
        if (!panel) return undefined;
        const handoff = () => {
          if (signal.aborted || !workspaceVisible() || activeWorkspaceTab()?.id !== id) return;
          const active = document.activeElement;
          // A late document read must not steal a later control's focus.
          if (
            shouldCancelWorkspaceFocusHandoff({
              panelContainsActive: panel.contains(active),
              activeMenu: activeMenu(),
              activeIsExternalControl:
                active instanceof HTMLElement &&
                active !== document.body &&
                active !== openers.workspace,
            })
          ) {
            setWorkspaceFocusTarget(undefined);
            return;
          }
          const selector = selectWorkspaceFocusSelector(activeWorkspaceTab()?.view);
          const target = selector ? panel.querySelector<HTMLElement>(selector) : panel;
          if (!target || target.closest("[inert]")) return;
          target.focus({ preventScroll: true });
          setWorkspaceFocusTarget(undefined);
        };
        const observer = new MutationObserver(handoff);
        observer.observe(panel, { childList: true, subtree: true });
        handoff();
        return () => observer.disconnect();
      });
    },
  );

  createEffect(
    () =>
      [
        workspaceVisible() ? activeWorkspaceTab()?.label : undefined,
        dependencies.selectedProject()?.name,
      ] as const,
    ([tab, project]) => {
      document.title = resolveDesktopTitle(tab, project);
    },
  );

  const desktopBackgroundKey = () =>
    dependencies.selectedProject()?.desktopBackgroundKey ??
    readCachedDesktopBackground(
      dependencies.selectedProjectID() ??
        (typeof window !== "undefined"
          ? projectIDFromPathname(window.location.pathname)
          : undefined),
    ) ??
    dependencies.defaultBackgroundKey();

  createEffect(
    () =>
      [
        dependencies.selectedProject()?.id,
        dependencies.selectedProject()?.desktopBackgroundKey,
      ] as const,
    ([projectID, key]) => {
      if (key) writeCachedDesktopBackground(key, projectID);
    },
  );
  const [backgroundSaves, setBackgroundSaves] = createSignal<Record<string, boolean>>({});
  const [backgroundPicker, setBackgroundPicker] = createSignal(
    createBackgroundPickerState(untrack(dependencies.defaultBackgroundKey)),
  );
  const backgroundPickerExpanded = () => backgroundPicker().expanded;
  const setBackgroundPickerExpanded = (value: boolean | ((previous: boolean) => boolean)) =>
    setBackgroundPicker((current) => updateBackgroundPickerExpanded(current, value)).expanded;
  const backgroundChoices = createMemo(() =>
    orderedDesktopBackgrounds(backgroundPicker().firstKey),
  );

  createEffect(
    () => [activeMenu(), dependencies.selectedProjectID()] as const,
    ([menu]) => {
      if (menu !== "wallpaper-menu") return;
      // Snapshot on open, not on selection, so saving never moves the focused choice.
      setBackgroundPicker(createBackgroundPickerState(untrack(desktopBackgroundKey)));
    },
  );

  async function chooseDesktopBackground(key: DesktopBackgroundKey) {
    const project = dependencies.selectedProject();
    const client = dependencies.zero();
    if (!project || !client || !dependencies.canManageProject() || backgroundSaves()[project.id])
      return;
    if (key === project.desktopBackgroundKey) return;
    writeCachedDesktopBackground(key, project.id);
    setBackgroundSaves((current) => ({ ...current, [project.id]: true }));
    try {
      await commitZeroMutation(
        client.mutate(
          zeroMutators.projects.setBackground({
            projectId: project.id,
            desktopBackgroundKey: key,
          }),
        ).server,
      );
    } catch (cause) {
      dependencies.setError(
        t("desktop.backgroundSaveFailed", {
          project: project.name,
          reason: cause instanceof Error ? plainErrorMessage(cause.message) : t("desktop.tryAgain"),
        }),
      );
    } finally {
      setBackgroundSaves((current) => {
        const next = { ...current };
        delete next[project.id];
        return next;
      });
    }
  }

  return {
    workspaceVisible,
    setWorkspaceVisible: focus.setWorkspaceVisible,
    workspaceFocusTarget,
    setWorkspaceFocusTarget,
    activeWorkspaceTab,
    workspaceView,
    desktopSpace,
    agentOpen,
    setAgentOpen,
    runtimeSplit,
    setRuntimeSplit,
    ticketArtifactMode,
    setTicketArtifactMode,
    ticketChatOpen,
    setTicketChatOpen,
    secondaryPane,
    setSecondaryPane,
    panesSwapped,
    setPanesSwapped,
    swapPanes: () => setPanesSwapped((current) => !current),
    narrowSplitPane,
    setNarrowSplitPane,
    narrowViewport,
    activeMenu,
    setActiveMenu,
    toggleMenu,
    closeMenus,
    projectMenuOpen,
    setProjectMenuOpen,
    captureWorkspaceOpener: focus.captureWorkspaceOpener,
    captureReopenOpener: focus.captureReopenOpener,
    desktopBackgroundKey,
    backgroundSaves,
    backgroundPickerExpanded,
    setBackgroundPickerExpanded,
    backgroundChoices,
    chooseDesktopBackground,
    refs,
  };
}
