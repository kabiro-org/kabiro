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
  type ChatDock,
  type ChatTarget,
  type DesktopSpaceKind,
  popChatHistory,
  pushChatHistory,
  type RuntimeSplitMode,
  type SplitPaneSlot,
  type StageSecondaryPane,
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

  function setStageSplit(options?: {
    chatDock?: ChatDock | undefined;
    secondaryPane?: StageSecondaryPane | null;
    runtimeSplit?: RuntimeSplitMode;
    resetSwap?: boolean;
  }) {
    if (options?.resetSwap) windowState.setPanesSwapped(false);
    windowState.setRuntimeSplit(options?.runtimeSplit ?? "none");
    windowState.setSecondaryPane(options?.secondaryPane ?? null);
    if (options?.chatDock !== undefined) windowState.setChatDock(options.chatDock);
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

  async function refreshConversationAndFocus(
    projectID: string,
    ticketCheck: { mode: "exact"; ticketID: string | undefined } | { mode: "current" },
  ) {
    await new Promise<void>((resolve) => onSettled(resolve));
    if (dependencies.selectedProjectID() !== projectID) return;
    const expectedTicket =
      ticketCheck.mode === "exact" ? ticketCheck.ticketID : dependencies.assistantTicketID();
    if (ticketCheck.mode === "exact" && dependencies.assistantTicketID() !== expectedTicket) return;
    const current = conversationState.current();
    if (
      !current ||
      current.projectId !== projectID ||
      (current.ticketId ?? undefined) !== expectedTicket
    ) {
      await reads.refreshConversation(projectID, expectedTicket);
    }
    focusChatComposer();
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

  async function openRuntimeBesideDocument(
    kind: "ide" | "preview",
    openBackground: () => Promise<void>,
  ) {
    await openBackground();
    resetTicketArtifactIfMode([kind, "split-ide-preview"]);
    setStageSplit({ chatDock: "closed", secondaryPane: kind });
  }

  async function openRuntimeSpace(options: {
    kind: "ide" | "preview";
    ownSpace: "my-ide" | "live-app";
    beside: boolean;
    companion: SplitPaneSlot | null | undefined;
    openActive: () => Promise<void>;
    openBackground: () => Promise<void>;
  }) {
    if (options.beside && options.companion !== undefined) {
      if (options.companion === "document") {
        await openRuntimeBesideDocument(options.kind, options.openBackground);
        return;
      }
      await options.openActive();
      if (options.companion === (options.kind === "ide" ? "preview" : "ide")) {
        setStageSplit({ chatDock: "closed", runtimeSplit: "ide-preview" });
        return;
      }
      windowState.applySplitCompanion(options.companion, options.kind);
      return;
    }
    if (options.beside && windowState.desktopSpace() !== options.ownSpace) {
      await openRuntimeBesideDocument(options.kind, options.openBackground);
      return;
    }
    windowState.clearStageSplit();
    await options.openActive();
  }

  async function openTicketRuntimePane(
    kind: "ide" | "preview",
    beside: boolean,
    openBackground: () => Promise<void>,
  ) {
    if (beside && windowState.desktopSpace() === "ticket") {
      resetTicketArtifactIfMode([kind, "split-ide-preview"]);
      setStageSplit({ chatDock: "closed", secondaryPane: kind });
      await openBackground();
      return;
    }
    setStageSplit({ chatDock: "closed", resetSwap: true });
    windowState.setTicketArtifactMode(kind);
    if (windowState.narrowViewport()) windowState.setNarrowSplitPane("primary");
    await openBackground();
  }

  async function openPreviewWithOpenIDE(
    currentSpace: DesktopSpaceKind,
    target: NonNullable<ReturnType<typeof mainPreviewTarget>>,
  ) {
    setStageSplit({ chatDock: "closed", resetSwap: true });
    if (currentSpace === "ticket") {
      windowState.setTicketArtifactMode("split-ide-preview");
      await runtimeNavigation.openPreviewTarget(resolveTicketPreviewTarget(currentSpace, target), {
        activate: false,
      });
      return;
    }
    windowState.setRuntimeSplit("ide-preview");
    await runtimeNavigation.openPreviewTarget(
      target,
      currentSpace === "my-ide" ? { activate: false } : undefined,
    );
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

  async function openOrchestratorWithCompanion(
    space: DesktopSpaceKind,
    companion: SplitPaneSlot | null,
  ) {
    if (companion === null || companion === "chat") {
      setStageSplit({ chatDock: "expanded", resetSwap: true });
      focusChatComposer();
      return;
    }
    if (companion === "board") {
      workspaceActions.openBoard();
    } else if (companion === "ide") {
      const ideTarget = personalIDETarget();
      if (ideTarget) await runtimeNavigation.openIDETarget(ideTarget);
    } else if (companion === "preview") {
      const previewTarget = mainPreviewTarget();
      if (previewTarget) await runtimeNavigation.openPreviewTarget(previewTarget);
    } else if (space === "ticket") {
      windowState.setTicketArtifactMode("document");
    }
    setStageSplit({ chatDock: "docked" });
    focusChatComposer();
  }

  function openHome() {
    windowState.clearStageSplit();
    workspaceActions.openBoard();
  }

  async function openPersonalIDE(beside = false, companion?: SplitPaneSlot | null) {
    const target = personalIDETarget();
    if (!target) return;
    await openRuntimeSpace({
      kind: "ide",
      ownSpace: "my-ide",
      beside,
      companion,
      openActive: () => runtimeNavigation.openIDETarget(target),
      openBackground: () =>
        runtimeNavigation.openIDETarget(resolveTicketIDETarget(target), { activate: false }),
    });
  }

  async function openLiveApp(beside = false, companion?: SplitPaneSlot | null) {
    const target = mainPreviewTarget();
    if (!target) return;
    const currentSpace = windowState.desktopSpace();
    if (isIDECurrentlyOpen(currentSpace) && !beside && companion !== null) {
      await openPreviewWithOpenIDE(currentSpace, target);
      return;
    }
    await openRuntimeSpace({
      kind: "preview",
      ownSpace: "live-app",
      beside,
      companion,
      openActive: () => runtimeNavigation.openPreviewTarget(target),
      openBackground: () =>
        runtimeNavigation.openPreviewTarget(resolveTicketPreviewTarget(currentSpace, target), {
          activate: false,
        }),
    });
  }

  async function openTicketPreview(beside = false, options?: { solo?: boolean }) {
    const target = await resolveOrStartTicketPreviewTarget();
    if (!target) return;
    const openBackground = () => runtimeNavigation.openPreviewTarget(target, { activate: false });
    const ideCurrentlyOpen =
      windowState.ticketArtifactMode() === "ide" || windowState.secondaryPane() === "ide";
    if (ideCurrentlyOpen && !beside && !options?.solo) {
      setStageSplit({ chatDock: "closed", resetSwap: true });
      windowState.setTicketArtifactMode("split-ide-preview");
      if (windowState.narrowViewport()) windowState.setNarrowSplitPane("secondary");
      await openBackground();
      return;
    }
    await openTicketRuntimePane("preview", beside, openBackground);
  }

  async function openTicketIDE(beside = false) {
    const changeID = presentation.selectedChange()?.id;
    const target = agentState.ideTargets().find((candidate) => candidate.changeId === changeID);
    if (!target) return;
    await openTicketRuntimePane("ide", beside, () =>
      runtimeNavigation.openIDETarget(target, { activate: false }),
    );
  }

  function chatBackTarget(): ChatTarget | undefined {
    if (dependencies.chatTarget().kind === "orchestrator") return undefined;
    return dependencies.chatHistory().at(-1) ?? { kind: "orchestrator" };
  }

  function dockChatBesideStage(openOnlyIfClosed = false) {
    resetTicketArtifactIfMode(["split-ide-preview"]);
    setStageSplit({
      chatDock:
        !openOnlyIfClosed || untrack(windowState.chatDock) === "closed" ? "docked" : undefined,
    });
    if (windowState.narrowViewport()) windowState.setNarrowSplitPane("primary");
  }

  async function refreshChatTarget(projectID: string, next: ChatTarget) {
    if (next.kind === "coding" && (next.space === "ide" || dependencies.canDevelopProject())) {
      focusChatComposer();
      return;
    }
    const ticketID = next.kind === "ticket" ? next.ticketID : undefined;
    if (next.kind !== "coding") ensureThreadSelection(projectID, ticketID);
    await refreshConversationAndFocus(projectID, { mode: "exact", ticketID });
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
    const { target, rest } = popChatHistory(untrack(dependencies.chatHistory));
    dependencies.setChatHistory(rest);
    await selectChatTarget(target, { recordHistory: false });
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

    if (options?.full) {
      setStageSplit({ chatDock: "expanded", resetSwap: true });
      await refreshConversationAndFocus(projectID, { mode: "current" });
      return;
    }
    if (options?.companion !== undefined) {
      await openOrchestratorWithCompanion(windowState.desktopSpace(), options.companion);
      return;
    }

    const currentDock = windowState.chatDock();
    if (options?.toggle && currentDock !== "closed") {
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
    await refreshConversationAndFocus(projectID, { mode: "current" });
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
