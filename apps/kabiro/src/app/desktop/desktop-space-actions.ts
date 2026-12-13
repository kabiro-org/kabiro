import { onSettled, untrack } from "solid-js";
import { startTicketWorkspace } from "../../platform/server-functions/coding";
import { serverCall } from "../../platform/server-functions/result";
import { t } from "../i18n/client";
import type { createAssistantPresentation } from "./assistant-presentation";
import {
  type ChatTarget,
  type DesktopSpaceKind,
  defaultStageSlot,
  popChatHistory,
  pushChatHistory,
  type SplitPaneSlot,
} from "./desktop-space-state";
import type { createKabiroAgentState } from "./kabiro-agent-state";
import type { createKabiroWorkspaceActions } from "./kabiro-workspace-actions";
import type { DesktopCore } from "./kabiro-workspace-state";
import type { createDesktopReads } from "./reads";
import type { createRuntimeNavigation } from "./runtime-navigation";

interface DesktopSpaceActionDependencies {
  core: Pick<
    DesktopCore,
    | "signals"
    | "permissions"
    | "windowState"
    | "studio"
    | "conversationSelection"
    | "conversationState"
  >;
  agentState: ReturnType<typeof createKabiroAgentState>;
  presentation: ReturnType<typeof createAssistantPresentation>;
  workspaceActions: ReturnType<typeof createKabiroWorkspaceActions>;
  runtimeNavigation: ReturnType<typeof createRuntimeNavigation>;
  reads: ReturnType<typeof createDesktopReads>;
  requestComposerFocus: () => void;
}

export function createDesktopSpaceActions(dependencies: DesktopSpaceActionDependencies) {
  const { signals, permissions, windowState, studio, conversationSelection, conversationState } =
    dependencies.core;
  const { agentState, presentation, workspaceActions, runtimeNavigation, reads } = dependencies;

  const personalIDETarget = () => {
    const projectID = signals.selectedProjectID();
    if (!projectID || !permissions.canDevelopProject()) return undefined;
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
    const projectID = signals.selectedProjectID();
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
    if (signals.selectedProjectID() !== projectID) return;
    const expectedTicket =
      ticketCheck.mode === "exact" ? ticketCheck.ticketID : signals.assistantTicketID();
    if (ticketCheck.mode === "exact" && signals.assistantTicketID() !== expectedTicket) return;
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

  async function openRuntimeSpace(options: {
    kind: "ide" | "preview";
    ownSpace: "my-ide" | "live-app";
    beside: boolean;
    companion: SplitPaneSlot | null | undefined;
    leftSlot?: SplitPaneSlot | undefined;
    openActive: () => Promise<void>;
    openBackground: () => Promise<void>;
  }) {
    if (options.beside && options.companion !== undefined) {
      if (options.companion === "document") {
        await options.openBackground();
        if (options.leftSlot === options.kind) windowState.openBeside(options.kind, "document");
        else windowState.openBeside("document", options.kind);
        return;
      }
      await options.openActive();
      const otherRuntime = options.kind === "ide" ? "preview" : "ide";
      if (options.companion === otherRuntime) {
        if (options.leftSlot === "preview") windowState.openBeside("preview", "ide");
        else windowState.openBeside("ide", "preview");
        return;
      }
      windowState.applySplitCompanion(options.companion, options.kind, options.leftSlot);
      return;
    }
    if (options.beside && windowState.desktopSpace() !== options.ownSpace) {
      const currentSlot = defaultStageSlot(windowState.desktopSpace());
      await options.openBackground();
      windowState.openBeside(currentSlot, options.kind);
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
      windowState.openBeside("document", kind);
      await openBackground();
      return;
    }
    windowState.openSolo(kind, {
      narrowPane: windowState.narrowViewport() ? "primary" : undefined,
    });
    await openBackground();
  }

  async function openPreviewWithOpenIDE(
    currentSpace: DesktopSpaceKind,
    target: NonNullable<ReturnType<typeof mainPreviewTarget>>,
  ) {
    windowState.openBeside("ide", "preview");
    if (currentSpace === "ticket") {
      await runtimeNavigation.openPreviewTarget(resolveTicketPreviewTarget(currentSpace, target), {
        activate: false,
      });
      return;
    }
    await runtimeNavigation.openPreviewTarget(
      target,
      currentSpace === "my-ide" ? { activate: false } : undefined,
    );
  }

  async function resolveOrStartTicketPreviewTarget() {
    const change = presentation.selectedChange();
    const existing = runtimeNavigation.ticketPreviewTarget(change?.id);
    if (existing) return existing;
    if (change?.state !== "active" || !permissions.canDevelopProject()) return undefined;
    const attempt = await serverCall(startTicketWorkspace({ data: [change.id] }));
    await reads.refreshServerState();
    return (
      runtimeNavigation.ticketPreviewTarget(change.id) ?? {
        id: `ticket:${change.id}:app`,
        label: t("common.preview"),
        detail: t("workspace.runtimeStartingShort"),
        attemptId: attempt.id,
        changeId: change.id,
        appChannel: "app" as const,
      }
    );
  }

  async function openOrchestratorWithCompanion(companion: SplitPaneSlot | null) {
    if (companion === null || companion === "chat") {
      windowState.openSolo("chat");
      focusChatComposer();
      return;
    }
    if (companion === "board") {
      workspaceActions.openBoard();
      windowState.openBeside("chat", "board", { workspaceVisible: false });
    } else if (companion === "ide") {
      const ideTarget = personalIDETarget();
      if (ideTarget) await runtimeNavigation.openIDETarget(ideTarget);
      windowState.openBeside("chat", "ide");
    } else if (companion === "preview") {
      const previewTarget = mainPreviewTarget();
      if (previewTarget) await runtimeNavigation.openPreviewTarget(previewTarget);
      windowState.openBeside("chat", "preview");
    } else {
      windowState.openBeside("chat", "document");
    }
    focusChatComposer();
  }

  function openHome() {
    workspaceActions.openBoard();
  }

  async function openPersonalIDE(
    beside = false,
    companion?: SplitPaneSlot | null,
    leftSlot?: SplitPaneSlot,
  ) {
    const target = personalIDETarget();
    if (!target) return;
    await openRuntimeSpace({
      kind: "ide",
      ownSpace: "my-ide",
      beside,
      companion,
      leftSlot,
      openActive: () => runtimeNavigation.openIDETarget(target),
      openBackground: () =>
        runtimeNavigation.openIDETarget(resolveTicketIDETarget(target), { activate: false }),
    });
  }

  async function openLiveApp(
    beside = false,
    companion?: SplitPaneSlot | null,
    leftSlot?: SplitPaneSlot,
  ) {
    const target = mainPreviewTarget();
    if (!target) return;
    const currentSpace = windowState.desktopSpace();
    if (windowState.hasPane("ide") && !beside && companion !== null) {
      await openPreviewWithOpenIDE(currentSpace, target);
      return;
    }
    await openRuntimeSpace({
      kind: "preview",
      ownSpace: "live-app",
      beside,
      companion,
      leftSlot,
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
    if (windowState.hasPane("ide") && !beside && !options?.solo) {
      windowState.openBeside("ide", "preview", {
        narrowPane: windowState.narrowViewport() ? "secondary" : undefined,
      });
      await openBackground();
      return;
    }
    await openTicketRuntimePane("preview", beside, openBackground);
  }

  async function openTicketIDE(beside = false, explicitChangeID?: string) {
    const changeID = explicitChangeID ?? presentation.selectedChange()?.id;
    const target = agentState.ideTargets().find((candidate) => candidate.changeId === changeID);
    if (!target) return;
    await openTicketRuntimePane("ide", beside, () =>
      runtimeNavigation.openIDETarget(target, { activate: false }),
    );
  }

  function chatBackTarget(): ChatTarget | undefined {
    const last = signals.chatHistory().at(-1);
    if (last) return last;
    const crossReturn = signals.crossProjectReturn();
    if (crossReturn) return crossReturn.target;
    if (signals.chatTarget().kind === "orchestrator") return undefined;
    return { kind: "orchestrator" };
  }

  async function refreshChatTarget(projectID: string, next: ChatTarget) {
    if (next.kind === "coding" && (next.space === "ide" || permissions.canDevelopProject())) {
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
    const projectID = signals.selectedProjectID();
    const from = untrack(signals.chatTarget);
    if (next.kind === "orchestrator") {
      signals.setChatHistory([]);
      studio.setActiveStudioFocus(undefined);
    } else if (options?.recordHistory !== false) {
      signals.setChatHistory((history) => pushChatHistory(history, from, next));
    }
    signals.setChatTarget(next);
    if (options?.openDock) windowState.dockChat({ openOnlyIfClosed: true });
    if (projectID) {
      await refreshChatTarget(projectID, next).catch(() => undefined);
    }
  }

  async function openTicketThread(ticketID: string, recordHistory = true) {
    if (!ticketID) return;
    await selectChatTarget({ kind: "ticket", ticketID }, { recordHistory, openDock: true });
  }

  async function goBackChat() {
    const history = untrack(signals.chatHistory);
    if (history.length > 0) {
      const { target, rest } = popChatHistory(history);
      signals.setChatHistory(rest);
      await selectChatTarget(target, { recordHistory: false });
      return;
    }
    const crossReturn = untrack(signals.crossProjectReturn);
    if (crossReturn) {
      signals.setCrossProjectReturn(undefined);
      workspaceActions.selectProject(crossReturn.projectID);
      await new Promise<void>((resolve) => onSettled(resolve));
      await selectChatTarget(crossReturn.target, { recordHistory: false, openDock: true });
      return;
    }
    await selectChatTarget({ kind: "orchestrator" }, { recordHistory: false });
  }

  /**
   * Unified Chat pane ("closed" | docked beside stage | expanded solo):
   * opens/toggles beside any stage without overriding the active ChatTarget.
   */
  async function openOrchestrator(
    beside = true,
    options?: { toggle?: boolean; full?: boolean; companion?: SplitPaneSlot | null },
  ) {
    const projectID = signals.selectedProjectID();
    if (!projectID) return;
    ensureThreadSelection(projectID, signals.assistantTicketID());

    if (options?.full) {
      windowState.openSolo("chat");
      await refreshConversationAndFocus(projectID, { mode: "current" });
      return;
    }
    if (options?.companion !== undefined) {
      await openOrchestratorWithCompanion(options.companion);
      return;
    }

    const chatIsOpen = windowState.agentOpen();
    if (options?.toggle && chatIsOpen) {
      windowState.closeChat();
      return;
    }
    if (windowState.chatExpanded()) {
      windowState.dockChat();
      focusChatComposer();
      return;
    }
    if (beside === false) return;
    windowState.dockChat();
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
