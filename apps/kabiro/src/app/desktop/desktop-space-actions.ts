import { flush, untrack } from "solid-js";
import { startTicketWorkspace } from "../../platform/server-functions/coding";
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
  core: DesktopCore;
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
    conversationSelection.setSelections((prev) => ({ ...prev, [key]: prev[key] ?? "original" }));
  }

  async function refreshConversationAndFocus(
    projectID: string,
    ticketCheck: { mode: "exact"; ticketID: string | undefined } | { mode: "current" },
  ) {
    flush();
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

  const resolveTicketIDETarget = (fallback: NonNullable<ReturnType<typeof personalIDETarget>>) => {
    const changeID = presentation.selectedChange()?.id;
    return windowState.desktopSpace() === "ticket" && changeID
      ? (agentState.ideTargets().find((c) => c.changeId === changeID) ?? fallback)
      : fallback;
  };

  const resolveTicketPreviewTarget = (
    currentSpace: DesktopSpaceKind,
    fallback: NonNullable<ReturnType<typeof mainPreviewTarget>>,
  ) =>
    currentSpace === "ticket"
      ? (runtimeNavigation.ticketPreviewTarget(presentation.selectedChange()?.id) ?? fallback)
      : fallback;

  const orderedPair = (a: SplitPaneSlot, b: SplitPaneSlot, leftSlot?: SplitPaneSlot) =>
    leftSlot === a ? ([a, b] as const) : ([b, a] as const);

  async function openRuntimeSpace(options: {
    kind: "ide" | "preview";
    ownSpace: "my-ide" | "live-app";
    beside: boolean;
    companion: SplitPaneSlot | null | undefined;
    leftSlot?: SplitPaneSlot | undefined;
    openActive: () => Promise<void>;
    openBackground: () => Promise<void>;
  }) {
    if (!options.beside) {
      windowState.clearStageSplit();
      await options.openActive();
      return;
    }
    if (options.companion === undefined) {
      if (windowState.desktopSpace() !== options.ownSpace) {
        await options.openBackground();
        windowState.openBeside(defaultStageSlot(windowState.desktopSpace()), options.kind);
        return;
      }
      windowState.clearStageSplit();
      await options.openActive();
      return;
    }
    if (options.companion === "document") {
      await options.openBackground();
      const [first, second] = orderedPair(options.kind, "document", options.leftSlot);
      windowState.openBeside(first, second);
      return;
    }
    await options.openActive();
    const otherRuntime = options.kind === "ide" ? "preview" : "ide";
    if (options.companion === otherRuntime) {
      const [first, second] = orderedPair("preview", "ide", options.leftSlot);
      windowState.openBeside(first, second);
      return;
    }
    windowState.applySplitCompanion(options.companion, options.kind, options.leftSlot);
  }

  async function openTicketRuntimePane(
    kind: "ide" | "preview",
    beside: boolean,
    openBackground: () => Promise<void>,
  ) {
    if (beside && windowState.desktopSpace() === "ticket") {
      windowState.openBeside("document", kind);
    } else {
      windowState.openSolo(kind, {
        narrowPane: windowState.narrowViewport() ? "primary" : undefined,
      });
    }
    await openBackground();
  }

  async function resolveOrStartTicketPreviewTarget() {
    const change = presentation.selectedChange();
    const existing = runtimeNavigation.ticketPreviewTarget(change?.id);
    if (existing) return existing;
    if (change?.state !== "active" || !permissions.canDevelopProject()) return undefined;
    const attempt = await startTicketWorkspace({ data: [change.id] });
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
    } else if (companion === "board") {
      workspaceActions.openBoard();
      windowState.openBeside("chat", "board", { workspaceVisible: false });
    } else if (companion === "ide") {
      const target = personalIDETarget();
      if (target) await runtimeNavigation.openIDETarget(target);
      windowState.openBeside("chat", "ide");
    } else if (companion === "preview") {
      const target = mainPreviewTarget();
      if (target) await runtimeNavigation.openPreviewTarget(target);
      windowState.openBeside("chat", "preview");
    } else {
      windowState.openBeside("chat", "document");
    }
    focusChatComposer();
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
      windowState.openBeside("ide", "preview");
      await runtimeNavigation.openPreviewTarget(
        resolveTicketPreviewTarget(currentSpace, target),
        currentSpace === "ticket" || currentSpace === "my-ide" ? { activate: false } : undefined,
      );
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

  const chatBackTarget = (): ChatTarget | undefined =>
    signals.chatHistory().at(-1) ??
    signals.crossProjectReturn()?.target ??
    (signals.chatTarget().kind === "orchestrator" ? undefined : { kind: "orchestrator" });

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
    if (!projectID) return;
    if (next.kind === "coding" && (next.space === "ide" || permissions.canDevelopProject())) {
      focusChatComposer();
      return;
    }
    const ticketID = next.kind === "ticket" ? next.ticketID : undefined;
    if (next.kind !== "coding") ensureThreadSelection(projectID, ticketID);
    await refreshConversationAndFocus(projectID, { mode: "exact", ticketID }).catch(
      () => undefined,
    );
  }

  async function openTicketThread(ticketID: string, recordHistory = true) {
    if (ticketID) {
      await selectChatTarget({ kind: "ticket", ticketID }, { recordHistory, openDock: true });
    }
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
      flush();
      await selectChatTarget(crossReturn.target, { recordHistory: false, openDock: true });
      return;
    }
    await selectChatTarget({ kind: "orchestrator" }, { recordHistory: false });
  }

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
    if (options?.toggle && windowState.agentOpen()) {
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
    openHome: () => workspaceActions.openBoard(),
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
