import type { Setter, SourceAccessor } from "solid-js";
import { onSettled } from "solid-js";
import { t } from "../i18n/client";
import type { createConversationSelection } from "../project-agent/selection";
import { serverCall } from "../server-functions/result";
import { startTicketWorkspace } from "../server-functions/runtime";
import type { createAssistantPresentation } from "./assistant-presentation";
import type { createConversationState } from "./conversation-state";
import type { DesktopSpaceKind, SplitPaneSlot } from "./desktop-space-state";
import type { createKabiroAgentState } from "./kabiro-agent-state";
import type { createKabiroWindowState } from "./kabiro-window-state";
import type { createKabiroWorkspaceActions } from "./kabiro-workspace-actions";
import type { createDesktopReads } from "./reads";
import type { createRuntimeNavigation } from "./runtime-navigation";

type DesktopSpaceActionDependencies = {
  selectedProjectID: SourceAccessor<string | undefined>;
  assistantTicketID: () => string | undefined;
  setChatThreadTicketID: Setter<string | undefined>;
  canDevelopProject: () => boolean;
  windowState: ReturnType<typeof createKabiroWindowState>;
  agentState: ReturnType<typeof createKabiroAgentState>;
  presentation: ReturnType<typeof createAssistantPresentation>;
  workspaceActions: ReturnType<typeof createKabiroWorkspaceActions>;
  runtimeNavigation: ReturnType<typeof createRuntimeNavigation>;
  conversationSelection: ReturnType<typeof createConversationSelection>;
  conversationState: ReturnType<typeof createConversationState>;
  reads: ReturnType<typeof createDesktopReads>;
};

export function createDesktopSpaceActions(dependencies: DesktopSpaceActionDependencies) {
  const {
    windowState,
    agentState,
    presentation,
    workspaceActions,
    runtimeNavigation,
    conversationSelection,
    conversationState,
    reads,
  } = dependencies;

  const personalIDETarget = () => {
    const projectID = dependencies.selectedProjectID();
    if (!projectID || !dependencies.canDevelopProject()) return undefined;
    return (
      agentState.ideTargets().find((target) => !target.changeId) ?? {
        id: `personal:${projectID}`,
        label: t("desktop.myWorkspaceMain"),
        detail: t("desktop.startsOrResumesCompute"),
        projectId: projectID,
      }
    );
  };

  const mainPreviewTarget = () => {
    const projectID = dependencies.selectedProjectID();
    if (!projectID) return undefined;
    return (
      agentState.previewTargets().find((target) => target.id.startsWith(`staging:${projectID}`)) ??
      agentState.previewTargets()[0] ?? {
        id: `staging:${projectID}`,
        label: t("desktop.liveAppMain"),
        detail: t("desktop.opensWhenSelected"),
        projectId: projectID,
      }
    );
  };

  function focusChatComposer() {
    queueMicrotask(() => {
      const textarea = windowState.refs.agentPanelElement?.querySelector<HTMLTextAreaElement>(
        'textarea[name="message"]:not(:disabled)',
      );
      textarea?.focus({ preventScroll: true });
    });
  }

  function clearSplitAndSwap() {
    windowState.setSecondaryPane(null);
    windowState.setRuntimeSplit("none");
    windowState.setPanesSwapped(false);
  }

  function openSecondaryRuntimePane(pane: "ide" | "preview") {
    windowState.setRuntimeSplit("none");
    windowState.setTicketChatOpen(false);
    windowState.setSecondaryPane(pane);
  }

  function resetTicketArtifactIfMode(
    modes: ReadonlyArray<"ide" | "preview" | "split-ide-preview">,
  ) {
    if (
      windowState.desktopSpace() === "ticket" &&
      modes.includes(windowState.ticketArtifactMode() as "ide" | "preview" | "split-ide-preview")
    ) {
      windowState.setTicketArtifactMode("document");
    }
  }

  function ensureThreadSelection(projectID: string, ticketID: string | undefined) {
    const key = `${projectID}:${ticketID ?? "none"}`;
    conversationSelection.setSelections((previous) => ({
      ...previous,
      [key]: previous[key] ?? "original",
    }));
  }

  async function settleAndRefreshConversation(
    projectID: string,
    ticketCheck: { mode: "exact"; ticketID: string | undefined } | { mode: "current" },
  ): Promise<boolean> {
    await new Promise<void>((resolve) => onSettled(resolve));
    if (dependencies.selectedProjectID() !== projectID) return false;
    const expectedTicket =
      ticketCheck.mode === "exact" ? ticketCheck.ticketID : dependencies.assistantTicketID();
    if (ticketCheck.mode === "exact" && dependencies.assistantTicketID() !== expectedTicket) {
      return false;
    }
    const current = conversationState.current();
    const mismatch =
      !current ||
      current.projectId !== projectID ||
      (current.ticketId ?? undefined) !== expectedTicket;
    if (mismatch) {
      await reads.refreshConversation(projectID, expectedTicket);
    }
    return true;
  }

  function resolveTicketIDETarget(fallback: NonNullable<ReturnType<typeof personalIDETarget>>) {
    const changeID = presentation.selectedChange()?.id;
    if (windowState.desktopSpace() !== "ticket" || !changeID) return fallback;
    return agentState.ideTargets().find((candidate) => candidate.changeId === changeID) ?? fallback;
  }

  function resolveTicketPreviewTarget(
    currentSpace: DesktopSpaceKind,
    fallback: NonNullable<ReturnType<typeof mainPreviewTarget>>,
  ) {
    if (currentSpace !== "ticket") return fallback;
    return runtimeNavigation.ticketPreviewTarget(presentation.selectedChange()?.id) ?? fallback;
  }

  async function openIDEBesideDocument(target: NonNullable<ReturnType<typeof personalIDETarget>>) {
    await runtimeNavigation.openIDETarget(resolveTicketIDETarget(target), { activate: false });
    resetTicketArtifactIfMode(["ide", "split-ide-preview"]);
    openSecondaryRuntimePane("ide");
  }

  async function openIDEWithCompanion(
    target: NonNullable<ReturnType<typeof personalIDETarget>>,
    companion: SplitPaneSlot | null,
  ) {
    if (companion === "document") {
      await openIDEBesideDocument(target);
      return;
    }
    await runtimeNavigation.openIDETarget(target);
    windowState.setTicketChatOpen(false);
    if (companion === "preview") {
      windowState.setSecondaryPane(null);
      windowState.setRuntimeSplit("ide-preview");
    } else {
      windowState.setRuntimeSplit("none");
      windowState.setSecondaryPane(companion === "ide" ? null : companion);
    }
  }

  async function openPreviewBesideDocument(
    currentSpace: DesktopSpaceKind,
    target: NonNullable<ReturnType<typeof mainPreviewTarget>>,
  ) {
    await runtimeNavigation.openPreviewTarget(resolveTicketPreviewTarget(currentSpace, target), {
      activate: false,
    });
    resetTicketArtifactIfMode(["preview", "split-ide-preview"]);
    openSecondaryRuntimePane("preview");
  }

  async function openPreviewWithCompanion(
    currentSpace: DesktopSpaceKind,
    target: NonNullable<ReturnType<typeof mainPreviewTarget>>,
    companion: SplitPaneSlot | null,
  ) {
    if (companion === "document") {
      await openPreviewBesideDocument(currentSpace, target);
      return;
    }
    await runtimeNavigation.openPreviewTarget(target);
    windowState.setTicketChatOpen(false);
    if (companion === "ide") {
      windowState.setSecondaryPane(null);
      windowState.setRuntimeSplit("ide-preview");
    } else {
      windowState.setRuntimeSplit("none");
      windowState.setSecondaryPane(companion === "preview" ? null : companion);
    }
  }

  async function openPreviewWithOpenIDE(
    currentSpace: DesktopSpaceKind,
    target: NonNullable<ReturnType<typeof mainPreviewTarget>>,
  ) {
    windowState.setSecondaryPane(null);
    windowState.setPanesSwapped(false);
    if (currentSpace === "ticket") {
      windowState.setTicketChatOpen(false);
      windowState.setTicketArtifactMode("split-ide-preview");
      await runtimeNavigation.openPreviewTarget(resolveTicketPreviewTarget(currentSpace, target), {
        activate: false,
      });
      return;
    }
    windowState.setRuntimeSplit("ide-preview");
    if (currentSpace === "my-ide") {
      await runtimeNavigation.openPreviewTarget(target, { activate: false });
      return;
    }
    // IDE was open as secondaryPane beside another space: keep IDE on the left and Preview on the right.
    await runtimeNavigation.openPreviewTarget(target);
  }

  function isIDECurrentlyOpen(currentSpace: DesktopSpaceKind): boolean {
    return (
      currentSpace === "my-ide" ||
      windowState.secondaryPane() === "ide" ||
      (currentSpace === "ticket" && windowState.ticketArtifactMode() === "ide")
    );
  }

  async function resolveOrStartTicketPreviewTarget() {
    const change = presentation.selectedChange();
    const existing = runtimeNavigation.ticketPreviewTarget(change?.id);
    if (existing) return existing;
    if (change?.state !== "active" || !dependencies.canDevelopProject()) return undefined;
    const attempt = await serverCall(startTicketWorkspace({ data: [change.id] }));
    await reads.refreshServerState();
    return (
      runtimeNavigation.ticketPreviewTarget(change.id) ?? {
        id: `ticket:${change.id}:app`,
        label: t("desktop.preview"),
        detail: t("workspace.runtimeStartingShort"),
        attemptId: attempt.id,
        changeId: change.id,
        appChannel: "app" as const,
      }
    );
  }

  async function prepareOrchestratorCompanion(
    space: DesktopSpaceKind,
    companion: Exclude<SplitPaneSlot, "chat">,
  ): Promise<boolean> {
    switch (companion) {
      case "board":
        workspaceActions.openBoard();
        windowState.setTicketChatOpen(false);
        return true;
      case "ide": {
        const ideTarget = personalIDETarget();
        if (ideTarget) await runtimeNavigation.openIDETarget(ideTarget);
        windowState.setTicketChatOpen(false);
        return true;
      }
      case "preview": {
        const previewTarget = mainPreviewTarget();
        if (previewTarget) await runtimeNavigation.openPreviewTarget(previewTarget);
        windowState.setTicketChatOpen(false);
        return true;
      }
      case "document":
        if (space === "ticket") {
          windowState.setTicketArtifactMode("document");
          windowState.setTicketChatOpen(true);
        }
        return true;
      default:
        return false;
    }
  }

  async function openOrchestratorWithCompanion(
    projectID: string,
    space: DesktopSpaceKind,
    companion: SplitPaneSlot | null,
  ): Promise<boolean> {
    if (companion === null || companion === "chat") {
      windowState.setSecondaryPane(null);
      windowState.setTicketChatOpen(false);
      windowState.setRuntimeSplit("none");
      workspaceActions.openChat(projectID);
      focusChatComposer();
      return true;
    }
    const prepared = await prepareOrchestratorCompanion(space, companion);
    if (!prepared) return false;
    windowState.setRuntimeSplit("none");
    windowState.setSecondaryPane("chat");
    focusChatComposer();
    return true;
  }

  async function openOrchestratorFull(projectID: string) {
    clearSplitAndSwap();
    windowState.setTicketChatOpen(false);
    workspaceActions.openChat(projectID);
    const active = await settleAndRefreshConversation(projectID, { mode: "current" });
    if (active) focusChatComposer();
  }

  function dockOrchestratorFromFullChat(toggle: boolean) {
    windowState.setRuntimeSplit("none");
    windowState.setPanesSwapped(false);
    windowState.setTicketChatOpen(false);
    workspaceActions.openBoard();
    windowState.setSecondaryPane(toggle ? null : "chat");
    if (!toggle) focusChatComposer();
  }

  function toggleOrchestratorOnTicket(toggle: boolean) {
    if (windowState.ticketArtifactMode() === "none") {
      windowState.setTicketArtifactMode("document");
      windowState.setTicketChatOpen(!toggle);
      windowState.setSecondaryPane(toggle ? null : "chat");
      return;
    }
    const isOpen = windowState.ticketChatOpen() || windowState.secondaryPane() === "chat";
    if (toggle && isOpen) {
      windowState.setTicketChatOpen(false);
      windowState.setSecondaryPane(null);
      return;
    }
    if (windowState.ticketArtifactMode() === "split-ide-preview") {
      windowState.setTicketArtifactMode("document");
    }
    windowState.setRuntimeSplit("none");
    windowState.setSecondaryPane("chat");
    windowState.setTicketChatOpen(true);
    if (windowState.narrowViewport()) windowState.setNarrowSplitPane("primary");
    focusChatComposer();
  }

  async function toggleOrchestratorBeside(projectID: string, toggle: boolean) {
    if (toggle && windowState.secondaryPane() === "chat") {
      windowState.setSecondaryPane(null);
      windowState.setTicketChatOpen(false);
      return;
    }
    windowState.setRuntimeSplit("none");
    windowState.setSecondaryPane("chat");
    windowState.setTicketChatOpen(true);
    if (windowState.narrowViewport()) windowState.setNarrowSplitPane("primary");
    const active = await settleAndRefreshConversation(projectID, { mode: "current" });
    if (active) focusChatComposer();
  }

  function openHome() {
    windowState.setRuntimeSplit("none");
    // Preserve the left Chat Side Panel if it was open; clear any non-chat split companion.
    if (windowState.secondaryPane() !== "chat") {
      windowState.setSecondaryPane(null);
    }
    windowState.setPanesSwapped(false);
    workspaceActions.openBoard();
  }

  async function openPersonalIDE(beside = false, companion?: SplitPaneSlot | null) {
    const target = personalIDETarget();
    if (!target) return;
    if (beside && companion !== undefined) {
      await openIDEWithCompanion(target, companion);
      return;
    }
    if (beside && windowState.desktopSpace() !== "my-ide") {
      await openIDEBesideDocument(target);
      return;
    }
    clearSplitAndSwap();
    await runtimeNavigation.openIDETarget(target);
  }

  async function openLiveApp(beside = false, companion?: SplitPaneSlot | null) {
    const target = mainPreviewTarget();
    if (!target) return;
    const currentSpace = windowState.desktopSpace();
    if (beside && companion !== undefined) {
      await openPreviewWithCompanion(currentSpace, target, companion);
      return;
    }
    // Sidequest UX rule: whenever IDE is open, opening Preview always opens IDE | Preview split-screen.
    if (isIDECurrentlyOpen(currentSpace) && !beside) {
      await openPreviewWithOpenIDE(currentSpace, target);
      return;
    }
    if (beside && currentSpace !== "live-app") {
      await openPreviewBesideDocument(currentSpace, target);
      return;
    }
    clearSplitAndSwap();
    await runtimeNavigation.openPreviewTarget(target);
  }

  function closeTicketArtifact() {
    windowState.setTicketArtifactMode("none");
    windowState.setTicketChatOpen(false);
    clearSplitAndSwap();
    if (windowState.narrowViewport()) windowState.setNarrowSplitPane("primary");
  }

  async function openTicketPreview(beside = false) {
    const target = await resolveOrStartTicketPreviewTarget();
    if (!target) return;
    const ideCurrentlyOpen =
      windowState.ticketArtifactMode() === "ide" || windowState.secondaryPane() === "ide";
    if (ideCurrentlyOpen && !beside) {
      clearSplitAndSwap();
      windowState.setTicketChatOpen(false);
      windowState.setTicketArtifactMode("split-ide-preview");
      if (windowState.narrowViewport()) windowState.setNarrowSplitPane("secondary");
      await runtimeNavigation.openPreviewTarget(target, { activate: false });
      return;
    }
    if (beside && windowState.desktopSpace() === "ticket") {
      resetTicketArtifactIfMode(["preview", "split-ide-preview"]);
      openSecondaryRuntimePane("preview");
      await runtimeNavigation.openPreviewTarget(target, { activate: false });
      return;
    }
    clearSplitAndSwap();
    windowState.setTicketArtifactMode("preview");
    windowState.setTicketChatOpen(false);
    if (windowState.narrowViewport()) windowState.setNarrowSplitPane("primary");
    await runtimeNavigation.openPreviewTarget(target, { activate: false });
  }

  async function openTicketIDE(beside = false) {
    const changeID = presentation.selectedChange()?.id;
    const target = agentState.ideTargets().find((candidate) => candidate.changeId === changeID);
    if (!target) return;
    if (beside && windowState.desktopSpace() === "ticket") {
      resetTicketArtifactIfMode(["ide", "split-ide-preview"]);
      openSecondaryRuntimePane("ide");
      await runtimeNavigation.openIDETarget(target, { activate: false });
      return;
    }
    clearSplitAndSwap();
    windowState.setTicketArtifactMode("ide");
    windowState.setTicketChatOpen(false);
    if (windowState.narrowViewport()) windowState.setNarrowSplitPane("primary");
    await runtimeNavigation.openIDETarget(target, { activate: false });
  }

  async function openTicketThread(ticketID: string) {
    const projectID = dependencies.selectedProjectID();
    if (!projectID || !ticketID) return;
    dependencies.setChatThreadTicketID(ticketID);
    ensureThreadSelection(projectID, ticketID);
    if (windowState.desktopSpace() === "ticket") {
      resetTicketArtifactIfMode(["split-ide-preview"]);
      windowState.setTicketChatOpen(true);
    }
    windowState.setRuntimeSplit("none");
    windowState.setSecondaryPane("chat");
    if (windowState.narrowViewport()) windowState.setNarrowSplitPane("primary");
    const active = await settleAndRefreshConversation(projectID, { mode: "exact", ticketID });
    if (active) focusChatComposer();
  }

  async function returnToOrchestrator() {
    const projectID = dependencies.selectedProjectID();
    if (!projectID) return;
    dependencies.setChatThreadTicketID(undefined);
    conversationSelection.setSelections((previous) => ({
      ...previous,
      [`${projectID}:none`]: "original",
    }));
    const active = await settleAndRefreshConversation(projectID, {
      mode: "exact",
      ticketID: undefined,
    });
    if (active) focusChatComposer();
  }

  async function openOrchestratorForSpace(
    projectID: string,
    space: DesktopSpaceKind,
    beside: boolean,
    toggle: boolean,
  ) {
    // If currently in expanded full-width chat, dock back cleanly onto Home (or close if toggling)
    if (space === "chat") {
      dockOrchestratorFromFullChat(toggle);
      return;
    }
    // On a Ticket, toggle/open the unified Left Chat Side Panel without changing the active thread
    if (space === "ticket") {
      toggleOrchestratorOnTicket(toggle);
      return;
    }
    // On Board, Wiki, IDE, Preview, Settings, Trash, etc.: toggle/open Side Panel WITHOUT closing window
    if (beside !== false) {
      await toggleOrchestratorBeside(projectID, toggle);
    }
  }

  /**
   * ONE unified Chat Side Panel: opens/toggles beside whatever window is currently open
   * (Board, Ticket, Wiki, IDE, Preview, Settings) without closing it and without
   * overriding the user's chosen thread (Main Orchestrator vs drilled-in Ticket Thread).
   * Only expands to full-width chat when `options.full === true` (via the panel's Expand button).
   */
  async function openOrchestrator(
    beside = true,
    options?: { toggle?: boolean; full?: boolean; companion?: SplitPaneSlot | null },
  ) {
    const projectID = dependencies.selectedProjectID();
    if (!projectID) return;
    ensureThreadSelection(projectID, dependencies.assistantTicketID());

    const full = Boolean(options?.full);
    const toggle = Boolean(options?.toggle);
    const space = windowState.desktopSpace();

    if (options?.companion !== undefined && !full) {
      if (await openOrchestratorWithCompanion(projectID, space, options.companion)) return;
    }
    if (full) {
      await openOrchestratorFull(projectID);
      return;
    }
    await openOrchestratorForSpace(projectID, space, beside, toggle);
  }

  return {
    mainPreviewTarget,
    openHome,
    openPersonalIDE,
    openLiveApp,
    closeTicketArtifact,
    openTicketPreview,
    openTicketIDE,
    openOrchestrator,
    openTicketThread,
    returnToOrchestrator,
  };
}
