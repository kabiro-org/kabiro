import type { Accessor, Setter, SourceAccessor } from "solid-js";
import { onSettled, untrack } from "solid-js";
import type { StudioFocus } from "#domain/conversation";
import type { createConversationSelection } from "../../agents/orchestrator/selection";
import { serverCall } from "../../platform/server-functions/result";
import { startTicketWorkspace } from "../../platform/server-functions/runtime";
import { t } from "../i18n/client";
import type { createAssistantPresentation } from "./assistant-presentation";
import type { createConversationState } from "./conversation-state";
import {
  type ChatTarget,
  type DesktopSpaceKind,
  popChatHistory,
  pushChatHistory,
  type SplitPaneSlot,
} from "./desktop-space-state";
import type { createKabiroAgentState } from "./kabiro-agent-state";
import type { createKabiroWindowState } from "./kabiro-window-state";
import type { createKabiroWorkspaceActions } from "./kabiro-workspace-actions";
import type { createDesktopReads } from "./reads";
import type { createRuntimeNavigation } from "./runtime-navigation";

type DesktopSpaceActionDependencies = {
  selectedProjectID: SourceAccessor<string | undefined>;
  assistantTicketID: () => string | undefined;
  chatTarget: Accessor<ChatTarget>;
  setChatTarget: Setter<ChatTarget>;
  chatHistory: Accessor<ChatTarget[]>;
  setChatHistory: Setter<ChatTarget[]>;
  setActiveStudioFocus?: Setter<StudioFocus | undefined>;
  canDevelopProject: () => boolean;
  windowState: ReturnType<typeof createKabiroWindowState>;
  agentState: ReturnType<typeof createKabiroAgentState>;
  presentation: ReturnType<typeof createAssistantPresentation>;
  workspaceActions: ReturnType<typeof createKabiroWorkspaceActions>;
  runtimeNavigation: ReturnType<typeof createRuntimeNavigation>;
  conversationSelection: ReturnType<typeof createConversationSelection>;
  conversationState: ReturnType<typeof createConversationState>;
  reads: ReturnType<typeof createDesktopReads>;
  requestComposerFocus: () => void;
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
    if (
      typeof document !== "undefined" &&
      document.querySelector(":popover-open, [role='dialog'][data-open], [role='menu'][data-open]")
    ) {
      return;
    }
    dependencies.requestComposerFocus();
  }

  function clearAllSplits() {
    windowState.setChatDock("closed");
    windowState.setSecondaryPane(null);
    windowState.setRuntimeSplit("none");
    windowState.setPanesSwapped(false);
  }

  function openSecondaryRuntimePane(pane: "ide" | "preview") {
    windowState.setChatDock("closed");
    windowState.setRuntimeSplit("none");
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
    if (companion === "preview") {
      windowState.setChatDock("closed");
      windowState.setSecondaryPane(null);
      windowState.setRuntimeSplit("ide-preview");
      return;
    }
    windowState.applySplitCompanion(companion, "ide");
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
    if (companion === "ide") {
      windowState.setChatDock("closed");
      windowState.setSecondaryPane(null);
      windowState.setRuntimeSplit("ide-preview");
      return;
    }
    windowState.applySplitCompanion(companion, "preview");
  }

  async function openPreviewWithOpenIDE(
    currentSpace: DesktopSpaceKind,
    target: NonNullable<ReturnType<typeof mainPreviewTarget>>,
  ) {
    clearAllSplits();
    if (currentSpace === "ticket") {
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
        return true;
      case "ide": {
        const ideTarget = personalIDETarget();
        if (ideTarget) await runtimeNavigation.openIDETarget(ideTarget);
        return true;
      }
      case "preview": {
        const previewTarget = mainPreviewTarget();
        if (previewTarget) await runtimeNavigation.openPreviewTarget(previewTarget);
        return true;
      }
      case "document":
        if (space === "ticket") windowState.setTicketArtifactMode("document");
        return true;
      default:
        return false;
    }
  }

  async function openOrchestratorWithCompanion(
    space: DesktopSpaceKind,
    companion: SplitPaneSlot | null,
  ): Promise<boolean> {
    if (companion === null || companion === "chat") {
      windowState.setPanesSwapped(false);
      windowState.setRuntimeSplit("none");
      windowState.setSecondaryPane(null);
      windowState.setChatDock("expanded");
      focusChatComposer();
      return true;
    }
    const prepared = await prepareOrchestratorCompanion(space, companion);
    if (!prepared) return false;
    windowState.setRuntimeSplit("none");
    windowState.setSecondaryPane(null);
    windowState.setChatDock("docked");
    focusChatComposer();
    return true;
  }

  function openHome() {
    windowState.clearStageSplit();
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
    windowState.clearStageSplit();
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
    if (isIDECurrentlyOpen(currentSpace) && !beside && companion !== null) {
      await openPreviewWithOpenIDE(currentSpace, target);
      return;
    }
    if (beside && currentSpace !== "live-app") {
      await openPreviewBesideDocument(currentSpace, target);
      return;
    }
    windowState.clearStageSplit();
    await runtimeNavigation.openPreviewTarget(target);
  }

  async function openTicketPreview(beside = false, options?: { solo?: boolean }) {
    const target = await resolveOrStartTicketPreviewTarget();
    if (!target) return;
    const ideCurrentlyOpen =
      windowState.ticketArtifactMode() === "ide" || windowState.secondaryPane() === "ide";
    if (ideCurrentlyOpen && !beside && !options?.solo) {
      clearAllSplits();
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
    clearAllSplits();
    windowState.setTicketArtifactMode("preview");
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
    clearAllSplits();
    windowState.setTicketArtifactMode("ide");
    if (windowState.narrowViewport()) windowState.setNarrowSplitPane("primary");
    await runtimeNavigation.openIDETarget(target, { activate: false });
  }

  function chatBackTarget(): ChatTarget | undefined {
    if (dependencies.chatTarget().kind === "orchestrator") return undefined;
    return dependencies.chatHistory().at(-1) ?? { kind: "orchestrator" };
  }

  function dockChatBesideStage(openOnlyIfClosed = false) {
    windowState.setRuntimeSplit("none");
    windowState.setSecondaryPane(null);
    resetTicketArtifactIfMode(["split-ide-preview"]);
    if (!openOnlyIfClosed || untrack(windowState.chatDock) === "closed") {
      windowState.setChatDock("docked");
    }
    if (windowState.narrowViewport()) windowState.setNarrowSplitPane("primary");
  }

  async function refreshChatTarget(projectID: string, next: ChatTarget) {
    if (next.kind === "ticket") {
      ensureThreadSelection(projectID, next.ticketID);
      const active = await settleAndRefreshConversation(projectID, {
        mode: "exact",
        ticketID: next.ticketID,
      });
      if (active) focusChatComposer();
      return;
    }
    if (next.kind === "orchestrator") {
      ensureThreadSelection(projectID, undefined);
    }
    if (next.kind === "coding" && (next.space === "ide" || dependencies.canDevelopProject())) {
      focusChatComposer();
      return;
    }
    const active = await settleAndRefreshConversation(projectID, {
      mode: "exact",
      ticketID: undefined,
    });
    if (active) focusChatComposer();
  }

  async function selectChatTarget(
    next: ChatTarget,
    options?: { recordHistory?: boolean; openDock?: boolean },
  ) {
    const projectID = dependencies.selectedProjectID();
    const from = untrack(dependencies.chatTarget);
    if (next.kind === "orchestrator") {
      dependencies.setChatHistory([]);
      dependencies.setActiveStudioFocus?.(undefined);
    } else if (options?.recordHistory !== false) {
      dependencies.setChatHistory((history) => pushChatHistory(history, from, next));
    }
    dependencies.setChatTarget(next);
    if (options?.openDock) dockChatBesideStage(true);
    if (projectID) {
      await refreshChatTarget(projectID, next).catch(() => undefined);
    }
  }

  async function openTicketThread(ticketID: string, recordHistory = true) {
    if (!ticketID) return;
    await selectChatTarget({ kind: "ticket", ticketID }, { recordHistory, openDock: true });
  }

  async function goBackChat() {
    const history = untrack(dependencies.chatHistory);
    const { target, rest } = popChatHistory(history);
    dependencies.setChatHistory(rest);
    await selectChatTarget(target, { recordHistory: false });
  }

  async function expandOrchestratorFull(projectID: string) {
    windowState.setPanesSwapped(false);
    windowState.setRuntimeSplit("none");
    windowState.setSecondaryPane(null);
    windowState.setChatDock("expanded");
    const active = await settleAndRefreshConversation(projectID, { mode: "current" });
    if (active) focusChatComposer();
  }

  /**
   * ONE unified Chat Dock ("closed" | "docked" | "expanded"):
   * opens/toggles beside any stage without overriding the active ChatTarget.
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
    if (options?.companion !== undefined && !full) {
      if (await openOrchestratorWithCompanion(windowState.desktopSpace(), options.companion))
        return;
    }
    if (full) {
      await expandOrchestratorFull(projectID);
      return;
    }

    const currentDock = windowState.chatDock();
    if (toggle && currentDock !== "closed") {
      windowState.setChatDock("closed");
      return;
    }
    if (currentDock === "expanded") {
      windowState.setPanesSwapped(false);
      dockChatBesideStage();
      focusChatComposer();
      return;
    }
    if (beside === false) return;
    const space = windowState.desktopSpace();
    if (
      currentDock === "closed" &&
      dependencies.chatTarget().kind === "orchestrator" &&
      (space === "system" || space === "agents")
    ) {
      await selectChatTarget({ kind: "coding", space }, { openDock: true });
      return;
    }
    dockChatBesideStage();
    const active = await settleAndRefreshConversation(projectID, { mode: "current" });
    if (active) focusChatComposer();
  }

  return {
    mainPreviewTarget,
    openHome,
    openPersonalIDE,
    openLiveApp,
    openTicketPreview,
    openTicketIDE,
    openOrchestrator,
    selectChatTarget,
    openTicketThread,
    goBackChat,
    chatBackTarget,
  };
}
