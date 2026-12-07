import { createMemo, createSignal, onSettled } from "solid-js";
import type { StudioFocus } from "#domain/conversation/conversation";
import { t } from "../i18n/client";
import type { InboxItem } from "../inbox/contracts";
import { ticketReference } from "../projects/ticket-content";
import { buildAssistantPanelModel } from "./assistant-panel-model";
import { buildProjectBoardModel, buildTopDockModel } from "./board-dock-models";
import { resolveSplitLayout, type SplitPaneSlot } from "./desktop-space-state";
import { buildDocumentWindowModel } from "./document-window-model";
import { resolveBesideCompanion } from "./kabiro-workspace-commands";
import type { OpenTicketPill } from "./top-dock";
import type {
  InterviewReplyTarget,
  KabiroViewModelsDependencies,
  SharedDesktopViewContext,
} from "./view-model-types";

export type { ComposerRequest } from "./kabiro-workspace-commands";
export type { InterviewReplyTarget, KabiroViewModelsDependencies };

export function createKabiroViewModels(dependencies: KabiroViewModelsDependencies) {
  const {
    workspaces,
    windowState,
    workspaceActions,
    inboxState,
    projectCommands,
    conversationCommands,
    spaceActions,
    composerRequests,
  } = dependencies;

  const needsYouItems = createMemo<InboxItem[]>(() => {
    const projectID = dependencies.selectedProjectID();
    const items = inboxState.inbox.view()?.items ?? [];
    return items.filter(
      (item) =>
        item.needsAction &&
        item.target !== "inputs" &&
        (!projectID || item.projectId === projectID),
    );
  });

  const runningBuildCount = createMemo(() => {
    const projectID = dependencies.selectedProjectID();
    if (!projectID) return 0;
    return dependencies
      .changes()
      .filter(
        (change) =>
          change.projectId === projectID &&
          (change.buildTurnState === "running" ||
            change.buildTurnState === "queued" ||
            change.state === "working" ||
            change.state === "verifying" ||
            change.state === "delivering"),
      ).length;
  });

  const chatOpen = createMemo(
    () =>
      windowState.desktopSpace() === "chat" ||
      windowState.secondaryPane() === "chat" ||
      (windowState.desktopSpace() === "ticket" && windowState.ticketChatOpen()),
  );

  const settingsAlertCount = createMemo(() => {
    const items = inboxState.inbox.view()?.items ?? [];
    return items.filter(
      (item) => item.target === "inputs" && (item.needsAction || (item.unread && !item.archived)),
    ).length;
  });

  const activeSlots = createMemo<SplitPaneSlot[]>(() => {
    const layout = resolveSplitLayout({
      space: windowState.desktopSpace(),
      runtimeSplit: windowState.runtimeSplit(),
      ticketArtifactMode: windowState.ticketArtifactMode(),
      ticketChatOpen: windowState.ticketChatOpen(),
      secondaryPane: windowState.secondaryPane(),
      panesSwapped: windowState.panesSwapped(),
    });
    return [layout.primary, layout.secondary].filter((slot): slot is SplitPaneSlot =>
      Boolean(slot),
    );
  });

  const openTicketPills = createMemo<OpenTicketPill[]>(() => {
    const activeTicketID =
      windowState.desktopSpace() === "ticket"
        ? (windowState.activeWorkspaceTab()?.ticketID ?? dependencies.selectedTicketID())
        : undefined;
    return workspaces
      .tabs()
      .filter((tab): tab is typeof tab & { ticketID: string } =>
        Boolean(tab.view === "ticket" && tab.ticketID),
      )
      .slice(-3)
      .map((tab) => ({
        id: tab.id,
        ticketID: tab.ticketID,
        ref: ticketReference(tab.ticketID),
        title: tab.label,
        active: tab.ticketID === activeTicketID,
      }));
  });

  function openDocumentSpace(
    space: "agents" | "system",
    beside: boolean,
    companion: SplitPaneSlot | null | undefined,
    openTab: () => void,
  ) {
    if (beside && companion !== undefined) {
      openTab();
      windowState.setRuntimeSplit("none");
      windowState.setTicketChatOpen(false);
      windowState.setSecondaryPane(companion === "document" ? null : companion);
      return;
    }
    if (beside && windowState.desktopSpace() !== space) {
      const nextCompanion = resolveBesideCompanion(windowState);
      openTab();
      windowState.setSecondaryPane(nextCompanion);
      return;
    }
    windowState.setSecondaryPane(null);
    windowState.setRuntimeSplit("none");
    windowState.setPanesSwapped(false);
    windowState.setTicketChatOpen(false);
    openTab();
  }

  const [agentsInitialTarget, setAgentsInitialTarget] = createSignal<
    { kind: "agent" | "workflow"; id: string; nonce?: number } | undefined
  >(undefined);

  function openAgentsSpace(
    beside = false,
    companion?: SplitPaneSlot | null,
    target?: { kind: "agent" | "workflow"; id: string },
  ) {
    const projectID = dependencies.selectedProjectID();
    if (!projectID) return;
    if (target) setAgentsInitialTarget({ ...target, nonce: Date.now() });
    openDocumentSpace("agents", beside, companion, () =>
      workspaceActions.openWorkspaceTab({
        id: `agents:${projectID}`,
        view: "agents",
        label: t("desktop.agents"),
      }),
    );
  }

  const [systemInitialTab, setSystemInitialTab] = createSignal<
    "topology" | "releases" | "signals" | "targets" | undefined
  >(undefined);

  function openSystemSpace(
    beside = false,
    companion?: SplitPaneSlot | null,
    initialTab?: "topology" | "releases" | "signals" | "targets",
  ) {
    const projectID = dependencies.selectedProjectID();
    if (!projectID) return;
    if (initialTab) setSystemInitialTab(initialTab);
    openDocumentSpace("system", beside, companion, () =>
      workspaceActions.openWorkspaceTab({
        id: `system:${projectID}`,
        view: "system",
        label: t("desktop.system"),
      }),
    );
  }

  function openTicketBeside(ticketID: string, companion?: SplitPaneSlot | null) {
    const currentSpace = windowState.desktopSpace();
    if (companion !== undefined) {
      workspaceActions.selectTicket(ticketID, false, true, true, "document");
      windowState.setRuntimeSplit("none");
      if (companion === "chat") {
        windowState.setTicketChatOpen(true);
        windowState.setSecondaryPane("chat");
      } else {
        windowState.setTicketChatOpen(false);
        windowState.setSecondaryPane(companion === "document" ? null : companion);
      }
      return;
    }
    const keepChat = currentSpace === "chat" || windowState.secondaryPane() === "chat";
    const keepIDE = currentSpace === "my-ide" || windowState.secondaryPane() === "ide";
    const keepPreview = currentSpace === "live-app" || windowState.secondaryPane() === "preview";
    workspaceActions.selectTicket(ticketID, false, true, true, "document");
    if (keepChat) windowState.setTicketChatOpen(true);
    else if (keepIDE) windowState.setSecondaryPane("ide");
    else if (keepPreview) windowState.setSecondaryPane("preview");
    else windowState.setSecondaryPane("board");
  }

  async function planAgentInTicketThread(input: { title?: string | undefined; prompt: string }) {
    const ticketID = await projectCommands.createAgentPlanningTicket(input);
    if (!ticketID) return;
    workspaceActions.selectTicket(ticketID, false, true, true, "document");
    windowState.setSecondaryPane("chat");
    windowState.setTicketChatOpen(true);
    await new Promise<void>((resolve) => onSettled(resolve));
    await conversationCommands.beginRequirementsInterview("requirements-interview");
  }

  async function openStudioOrchestrator(input: {
    focus: StudioFocus;
    message?: string | undefined;
    mode?: "build" | "plan" | undefined;
    autoSend?: boolean | undefined;
  }) {
    const projectID = dependencies.selectedProjectID();
    if (!projectID) return;
    const trimmed = input.message?.trim();
    dependencies.setChatThreadTicketID(undefined);
    dependencies.studio?.setAssistantSpace?.(input.focus.studio === "agents" ? "agents" : "system");
    dependencies.studio?.setActiveStudioFocus?.(input.focus);
    await spaceActions.openOrchestrator(true);

    // When Developer is in System/Agents Studio, dispatch directly to Personal OpenCode (queues seamlessly if still pre-warming).
    if (dependencies.canDevelopProject()) {
      if (input.autoSend && trimmed) {
        dependencies.studio?.setStudioQueuedPrompt?.({
          text: trimmed,
          mode: input.mode ?? "build",
          focus: input.focus,
        });
        return;
      }
      composerRequests.requestComposer({ ...(trimmed ? { text: trimmed } : {}), focus: true });
      return;
    }

    if (input.autoSend && trimmed && dependencies.modelRelayConfigured()) {
      await conversationCommands.sendProjectMessage(trimmed, undefined, undefined, input.focus);
      dependencies.studio?.setActiveStudioFocus?.(undefined);
      return;
    }
    composerRequests.requestComposer({ ...(trimmed ? { text: trimmed } : {}), focus: true });
  }

  async function askFromHome(message: string) {
    const projectID = dependencies.selectedProjectID();
    if (!projectID || !message.trim()) return;
    dependencies.setChatThreadTicketID(undefined);
    await spaceActions.openOrchestrator(true);
    await new Promise<void>((resolve) => onSettled(resolve));
    await conversationCommands.sendProjectMessage(message.trim());
  }

  async function openInboxFromHome(item: InboxItem, beside = false) {
    await inboxState.startInboxItem(
      item,
      needsYouItems().map((entry) => entry.id),
    );
    if (beside && item.ticketId) {
      windowState.setTicketArtifactMode("document");
      windowState.setTicketChatOpen(true);
    }
  }

  const shared: SharedDesktopViewContext = {
    needsYouItems,
    runningBuildCount,
    chatOpen,
    settingsAlertCount,
    activeSlots,
    openTicketPills,
    agentsInitialTarget,
    systemInitialTab,
    openAgentsSpace,
    openSystemSpace,
    openTicketBeside,
    planAgentInTicketThread,
    openStudioOrchestrator,
    askFromHome,
    openInboxFromHome,
  };

  return {
    documentWindowModel: buildDocumentWindowModel(dependencies, shared),
    assistantPanelModel: buildAssistantPanelModel(dependencies, shared),
    projectBoardModel: buildProjectBoardModel(dependencies, shared),
    topDockModel: buildTopDockModel(dependencies, shared),
  };
}

export type KabiroViewModels = ReturnType<typeof createKabiroViewModels>;
export type DocumentWindowModel = KabiroViewModels["documentWindowModel"];
export type AssistantPanelModel = KabiroViewModels["assistantPanelModel"];
export type ProjectBoardModel = KabiroViewModels["projectBoardModel"];
export type TopDockModel = KabiroViewModels["topDockModel"];
