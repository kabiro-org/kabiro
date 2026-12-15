import { flush, untrack } from "solid-js";
import { startTicketWorkspace } from "../../platform/server-functions/coding";
import { t } from "../i18n/client";
import type { createRuntimeNavigation } from "./desktop-runtime-panes";
import {
  type ChatTarget,
  type DesktopSpaceKind,
  defaultStageSlot,
  popChatHistory,
  pushChatHistory,
  type SplitPaneSlot,
} from "./desktop-space-state";
import type { KabiroWorkspaceCommandsDependencies } from "./kabiro-workspace-commands";

export function createDesktopSpaceActions(
  dependencies: KabiroWorkspaceCommandsDependencies,
  runtimeNavigation: ReturnType<typeof createRuntimeNavigation>,
  requestComposerFocus: () => void,
) {
  const { signals, permissions, windowState, studio, conversationSelection, conversationState } =
    dependencies.core;
  const { agentState, presentation } = dependencies;
  const { workspaceActions, reads } = dependencies.controllers;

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
  const focusChatComposer = () => {
    if (
      typeof document === "undefined" ||
      !document.querySelector(":popover-open, [role='dialog'][data-open], [role='menu'][data-open]")
    )
      requestComposerFocus();
  };
  const ensureThreadSelection = (projectID: string, ticketID: string | undefined) =>
    conversationSelection.setSelections((prev) => ({
      ...prev,
      [`${projectID}:${ticketID ?? "none"}`]:
        prev[`${projectID}:${ticketID ?? "none"}`] ?? "original",
    }));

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
    )
      await reads.refreshConversation(projectID, expectedTicket);
    focusChatComposer();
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
    const pair = (a: SplitPaneSlot, b: SplitPaneSlot) =>
      options.leftSlot === a ? ([a, b] as const) : ([b, a] as const);
    if (
      !options.beside ||
      (options.companion === undefined && windowState.desktopSpace() === options.ownSpace)
    ) {
      windowState.clearStageSplit();
      return options.openActive();
    }
    if (options.companion === undefined) {
      await options.openBackground();
      return windowState.openBeside(defaultStageSlot(windowState.desktopSpace()), options.kind);
    }
    if (options.companion === "document") {
      await options.openBackground();
      return windowState.openBeside(...pair(options.kind, "document"));
    }
    await options.openActive();
    if (options.companion === (options.kind === "ide" ? "preview" : "ide")) {
      return windowState.openBeside(...pair("preview", "ide"));
    }
    windowState.applySplitCompanion(options.companion, options.kind, options.leftSlot);
  }

  async function openTicketRuntimePane(
    kind: "ide" | "preview",
    beside: boolean,
    openBackground: () => Promise<void>,
  ) {
    if (beside && windowState.desktopSpace() === "ticket") windowState.openBeside("document", kind);
    else
      windowState.openSolo(kind, {
        narrowPane: windowState.narrowViewport() ? "primary" : undefined,
      });
    await openBackground();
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
    if (!projectID) return;
    if (next.kind === "coding" && (next.space === "ide" || permissions.canDevelopProject()))
      return focusChatComposer();
    const ticketID = next.kind === "ticket" ? next.ticketID : undefined;
    if (next.kind !== "coding") ensureThreadSelection(projectID, ticketID);
    await refreshConversationAndFocus(projectID, { mode: "exact", ticketID }).catch(
      () => undefined,
    );
  }

  async function openWithCompanion(companion: SplitPaneSlot | null) {
    if (companion === null || companion === "chat") windowState.openSolo("chat");
    else if (companion === "board") {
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
    } else windowState.openBeside("chat", "document");
    focusChatComposer();
  }

  return {
    mainPreviewTarget,
    openHome: () => workspaceActions.openBoard(),
    async openPersonalIDE(
      beside = false,
      companion?: SplitPaneSlot | null,
      leftSlot?: SplitPaneSlot,
    ) {
      const target = personalIDETarget();
      if (!target) return;
      const changeID = presentation.selectedChange()?.id;
      const ticketTarget =
        windowState.desktopSpace() === "ticket" && changeID
          ? (agentState.ideTargets().find((c) => c.changeId === changeID) ?? target)
          : target;
      await openRuntimeSpace({
        kind: "ide",
        ownSpace: "my-ide",
        beside,
        companion,
        leftSlot,
        openActive: () => runtimeNavigation.openIDETarget(target),
        openBackground: () => runtimeNavigation.openIDETarget(ticketTarget, { activate: false }),
      });
    },
    async openLiveApp(beside = false, companion?: SplitPaneSlot | null, leftSlot?: SplitPaneSlot) {
      const target = mainPreviewTarget();
      if (!target) return;
      const currentSpace: DesktopSpaceKind = windowState.desktopSpace();
      const resolvedTicketTarget =
        currentSpace === "ticket"
          ? (runtimeNavigation.ticketPreviewTarget(presentation.selectedChange()?.id) ?? target)
          : target;
      if (windowState.hasPane("ide") && !beside && companion !== null) {
        windowState.openBeside("ide", "preview");
        await runtimeNavigation.openPreviewTarget(
          resolvedTicketTarget,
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
          runtimeNavigation.openPreviewTarget(resolvedTicketTarget, { activate: false }),
      });
    },
    async openTicketPreview(beside = false, options?: { solo?: boolean }) {
      const change = presentation.selectedChange();
      let target = runtimeNavigation.ticketPreviewTarget(change?.id);
      if (!target && change?.state === "active" && permissions.canDevelopProject()) {
        const attempt = await startTicketWorkspace({ data: [change.id] });
        await reads.refreshServerState();
        target = runtimeNavigation.ticketPreviewTarget(change.id) ?? {
          id: `ticket:${change.id}:app`,
          label: t("common.preview"),
          detail: t("workspace.runtimeStartingShort"),
          attemptId: attempt.id,
          changeId: change.id,
          appChannel: "app" as const,
        };
      }
      if (!target) return;
      const openBackground = () => runtimeNavigation.openPreviewTarget(target, { activate: false });
      if (windowState.hasPane("ide") && !beside && !options?.solo) {
        windowState.openBeside("ide", "preview", {
          narrowPane: windowState.narrowViewport() ? "secondary" : undefined,
        });
        return openBackground();
      }
      await openTicketRuntimePane("preview", beside, openBackground);
    },
    async openTicketIDE(beside = false, explicitChangeID?: string) {
      const changeID = explicitChangeID ?? presentation.selectedChange()?.id;
      const target = agentState.ideTargets().find((c) => c.changeId === changeID);
      if (target)
        await openTicketRuntimePane("ide", beside, () =>
          runtimeNavigation.openIDETarget(target, { activate: false }),
        );
    },
    selectChatTarget,
    openTicketThread: async (ticketID: string, recordHistory = true) => {
      if (ticketID)
        await selectChatTarget({ kind: "ticket", ticketID }, { recordHistory, openDock: true });
    },
    async goBackChat() {
      const history = untrack(signals.chatHistory);
      if (history.length > 0) {
        const { target, rest } = popChatHistory(history);
        signals.setChatHistory(rest);
        return selectChatTarget(target, { recordHistory: false });
      }
      const crossReturn = untrack(signals.crossProjectReturn);
      if (crossReturn) {
        signals.setCrossProjectReturn(undefined);
        workspaceActions.selectProject(crossReturn.projectID);
        flush();
        return selectChatTarget(crossReturn.target, { recordHistory: false, openDock: true });
      }
      await selectChatTarget({ kind: "orchestrator" }, { recordHistory: false });
    },
    chatBackTarget: (): ChatTarget | undefined =>
      signals.chatHistory().at(-1) ??
      signals.crossProjectReturn()?.target ??
      (signals.chatTarget().kind === "orchestrator" ? undefined : { kind: "orchestrator" }),
    async openOrchestrator(
      beside = true,
      options?: { toggle?: boolean; full?: boolean; companion?: SplitPaneSlot | null },
    ) {
      const projectID = signals.selectedProjectID();
      if (!projectID) return;
      ensureThreadSelection(projectID, signals.assistantTicketID());
      if (options?.full) {
        windowState.openSolo("chat");
        return refreshConversationAndFocus(projectID, { mode: "current" });
      }
      if (options?.companion !== undefined) return openWithCompanion(options.companion);
      if (options?.toggle && windowState.agentOpen()) return windowState.closeChat();
      if (windowState.chatExpanded()) {
        windowState.dockChat();
        return focusChatComposer();
      }
      if (beside === false) return;
      windowState.dockChat();
      await refreshConversationAndFocus(projectID, { mode: "current" });
    },
  };
}
