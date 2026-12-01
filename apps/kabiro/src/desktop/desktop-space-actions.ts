import type { Accessor, Setter, SourceAccessor } from "solid-js";
import { onSettled } from "solid-js";
import { t } from "../i18n/client";
import type { createConversationSelection } from "../project-agent/selection";
import { serverCall } from "../server-functions/result";
import { startTicketWorkspace } from "../server-functions/runtime";
import type { createAssistantPresentation } from "./assistant-presentation";
import type { createConversationState } from "./conversation-state";
import type { SplitPaneSlot } from "./desktop-space-state";
import type { createFactoryAgentState } from "./factory-agent-state";
import type { createFactoryWindowState } from "./factory-window-state";
import type { createFactoryWorkspaceActions } from "./factory-workspace-actions";
import type { createDesktopReads } from "./reads";
import type { createRuntimeNavigation } from "./runtime-navigation";

export function createDesktopSpaceActions(dependencies: {
  selectedProjectID: SourceAccessor<string | undefined>;
  assistantTicketID: () => string | undefined;
  setChatThreadTicketID: Setter<string | undefined>;
  canDevelopProject: () => boolean;
  windowState: ReturnType<typeof createFactoryWindowState>;
  agentState: ReturnType<typeof createFactoryAgentState>;
  presentation: ReturnType<typeof createAssistantPresentation>;
  workspaceActions: ReturnType<typeof createFactoryWorkspaceActions>;
  runtimeNavigation: ReturnType<typeof createRuntimeNavigation>;
  conversationSelection: ReturnType<typeof createConversationSelection>;
  conversationState: ReturnType<typeof createConversationState>;
  reads: ReturnType<typeof createDesktopReads>;
  selectedProject: Accessor<{ id: string; name: string } | undefined>;
}) {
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
      if (companion === "document") {
        if (windowState.desktopSpace() === "ticket" && presentation.selectedChange()?.id) {
          const ticketIDE = agentState
            .ideTargets()
            .find((candidate) => candidate.changeId === presentation.selectedChange()?.id);
          await runtimeNavigation.openIDETarget(ticketIDE ?? target, { activate: false });
        } else {
          await runtimeNavigation.openIDETarget(target, { activate: false });
        }
        if (
          windowState.desktopSpace() === "ticket" &&
          (windowState.ticketArtifactMode() === "ide" ||
            windowState.ticketArtifactMode() === "split-ide-preview")
        ) {
          windowState.setTicketArtifactMode("document");
        }
        windowState.setRuntimeSplit("none");
        windowState.setTicketChatOpen(false);
        windowState.setSecondaryPane("ide");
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
      return;
    }
    if (beside && windowState.desktopSpace() !== "my-ide") {
      if (windowState.desktopSpace() === "ticket" && presentation.selectedChange()?.id) {
        const ticketIDE = agentState
          .ideTargets()
          .find((candidate) => candidate.changeId === presentation.selectedChange()?.id);
        await runtimeNavigation.openIDETarget(ticketIDE ?? target, { activate: false });
      } else {
        await runtimeNavigation.openIDETarget(target, { activate: false });
      }
      if (
        windowState.desktopSpace() === "ticket" &&
        (windowState.ticketArtifactMode() === "ide" ||
          windowState.ticketArtifactMode() === "split-ide-preview")
      ) {
        windowState.setTicketArtifactMode("document");
      }
      windowState.setRuntimeSplit("none");
      windowState.setTicketChatOpen(false);
      windowState.setSecondaryPane("ide");
      return;
    }
    windowState.setSecondaryPane(null);
    windowState.setRuntimeSplit("none");
    windowState.setPanesSwapped(false);
    await runtimeNavigation.openIDETarget(target);
  }

  async function openLiveApp(beside = false, companion?: SplitPaneSlot | null) {
    const target = mainPreviewTarget();
    if (!target) return;
    const currentSpace = windowState.desktopSpace();
    if (beside && companion !== undefined) {
      if (companion === "document") {
        if (currentSpace === "ticket") {
          const branchPreview = runtimeNavigation.ticketPreviewTarget(
            presentation.selectedChange()?.id,
          );
          await runtimeNavigation.openPreviewTarget(branchPreview ?? target, { activate: false });
        } else {
          await runtimeNavigation.openPreviewTarget(target, { activate: false });
        }
        if (
          currentSpace === "ticket" &&
          (windowState.ticketArtifactMode() === "preview" ||
            windowState.ticketArtifactMode() === "split-ide-preview")
        ) {
          windowState.setTicketArtifactMode("document");
        }
        windowState.setRuntimeSplit("none");
        windowState.setTicketChatOpen(false);
        windowState.setSecondaryPane("preview");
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
      return;
    }
    const ideCurrentlyOpen =
      currentSpace === "my-ide" ||
      windowState.secondaryPane() === "ide" ||
      (currentSpace === "ticket" && windowState.ticketArtifactMode() === "ide");
    // Sidequest UX rule: whenever IDE is open, opening Preview always opens IDE | Preview split-screen.
    if (ideCurrentlyOpen && !beside) {
      if (currentSpace === "ticket") {
        const branchPreview = runtimeNavigation.ticketPreviewTarget(
          presentation.selectedChange()?.id,
        );
        windowState.setSecondaryPane(null);
        windowState.setPanesSwapped(false);
        windowState.setTicketChatOpen(false);
        windowState.setTicketArtifactMode("split-ide-preview");
        await runtimeNavigation.openPreviewTarget(branchPreview ?? target, { activate: false });
        return;
      }
      if (currentSpace === "my-ide") {
        windowState.setSecondaryPane(null);
        windowState.setPanesSwapped(false);
        windowState.setRuntimeSplit("ide-preview");
        await runtimeNavigation.openPreviewTarget(target, { activate: false });
        return;
      }
      // IDE was open as secondaryPane beside another space: keep IDE on the left and Preview on the right.
      windowState.setSecondaryPane(null);
      windowState.setPanesSwapped(false);
      windowState.setRuntimeSplit("ide-preview");
      await runtimeNavigation.openPreviewTarget(target);
      return;
    }
    if (beside && currentSpace !== "live-app") {
      if (currentSpace === "ticket") {
        const branchPreview = runtimeNavigation.ticketPreviewTarget(
          presentation.selectedChange()?.id,
        );
        await runtimeNavigation.openPreviewTarget(branchPreview ?? target, { activate: false });
      } else {
        await runtimeNavigation.openPreviewTarget(target, { activate: false });
      }
      if (
        currentSpace === "ticket" &&
        (windowState.ticketArtifactMode() === "preview" ||
          windowState.ticketArtifactMode() === "split-ide-preview")
      ) {
        windowState.setTicketArtifactMode("document");
      }
      windowState.setRuntimeSplit("none");
      windowState.setTicketChatOpen(false);
      windowState.setSecondaryPane("preview");
      return;
    }
    windowState.setSecondaryPane(null);
    windowState.setRuntimeSplit("none");
    windowState.setPanesSwapped(false);
    await runtimeNavigation.openPreviewTarget(target);
  }

  async function toggleRuntimeSplit() {
    if (windowState.runtimeSplit() === "ide-preview") {
      windowState.setRuntimeSplit("none");
      return;
    }
    const space = windowState.desktopSpace();
    if (space === "my-ide") {
      const preview = mainPreviewTarget();
      if (!preview) return;
      windowState.setSecondaryPane(null);
      windowState.setRuntimeSplit("ide-preview");
      await runtimeNavigation.openPreviewTarget(preview, { activate: false });
    } else if (space === "live-app") {
      const ide = personalIDETarget();
      if (!ide) return;
      windowState.setSecondaryPane(null);
      windowState.setRuntimeSplit("ide-preview");
      await runtimeNavigation.openIDETarget(ide, { activate: false });
    }
  }

  function openTicketDocument() {
    windowState.setTicketArtifactMode("document");
    windowState.setTicketChatOpen(false);
    windowState.setSecondaryPane(null);
    windowState.setRuntimeSplit("none");
    windowState.setPanesSwapped(false);
    if (windowState.narrowViewport()) windowState.setNarrowSplitPane("primary");
  }

  function closeTicketArtifact() {
    windowState.setTicketArtifactMode("none");
    windowState.setTicketChatOpen(false);
    windowState.setSecondaryPane(null);
    windowState.setRuntimeSplit("none");
    windowState.setPanesSwapped(false);
    if (windowState.narrowViewport()) windowState.setNarrowSplitPane("primary");
  }

  async function openTicketPreview(beside = false) {
    const change = presentation.selectedChange();
    let target = runtimeNavigation.ticketPreviewTarget(change?.id);
    if (!target && change?.state === "active" && dependencies.canDevelopProject()) {
      const attempt = await serverCall(startTicketWorkspace({ data: [change.id] }));
      await reads.refreshServerState();
      target = runtimeNavigation.ticketPreviewTarget(change.id) ?? {
        id: `ticket:${change.id}:app`,
        label: t("desktop.preview"),
        detail: t("workspace.runtimeStartingShort"),
        attemptId: attempt.id,
        changeId: change.id,
        appChannel: "app",
      };
    }
    if (!target) return;
    const ideCurrentlyOpen =
      windowState.ticketArtifactMode() === "ide" || windowState.secondaryPane() === "ide";
    if (ideCurrentlyOpen && !beside) {
      windowState.setSecondaryPane(null);
      windowState.setRuntimeSplit("none");
      windowState.setPanesSwapped(false);
      windowState.setTicketChatOpen(false);
      windowState.setTicketArtifactMode("split-ide-preview");
      if (windowState.narrowViewport()) windowState.setNarrowSplitPane("secondary");
      await runtimeNavigation.openPreviewTarget(target, { activate: false });
      return;
    }
    if (beside && windowState.desktopSpace() === "ticket") {
      if (
        windowState.ticketArtifactMode() === "preview" ||
        windowState.ticketArtifactMode() === "split-ide-preview"
      ) {
        windowState.setTicketArtifactMode("document");
      }
      windowState.setRuntimeSplit("none");
      windowState.setTicketChatOpen(false);
      windowState.setSecondaryPane("preview");
      await runtimeNavigation.openPreviewTarget(target, { activate: false });
      return;
    }
    windowState.setSecondaryPane(null);
    windowState.setRuntimeSplit("none");
    windowState.setPanesSwapped(false);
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
      if (
        windowState.ticketArtifactMode() === "ide" ||
        windowState.ticketArtifactMode() === "split-ide-preview"
      ) {
        windowState.setTicketArtifactMode("document");
      }
      windowState.setRuntimeSplit("none");
      windowState.setTicketChatOpen(false);
      windowState.setSecondaryPane("ide");
      await runtimeNavigation.openIDETarget(target, { activate: false });
      return;
    }
    windowState.setSecondaryPane(null);
    windowState.setRuntimeSplit("none");
    windowState.setPanesSwapped(false);
    windowState.setTicketArtifactMode("ide");
    windowState.setTicketChatOpen(false);
    if (windowState.narrowViewport()) windowState.setNarrowSplitPane("primary");
    await runtimeNavigation.openIDETarget(target, { activate: false });
  }

  async function openTicketSplit() {
    const changeID = presentation.selectedChange()?.id;
    const ideTarget = agentState.ideTargets().find((candidate) => candidate.changeId === changeID);
    const previewTarget = runtimeNavigation.ticketPreviewTarget(changeID);
    if (!ideTarget || !previewTarget) return;
    windowState.setSecondaryPane(null);
    windowState.setTicketArtifactMode("split-ide-preview");
    if (windowState.narrowViewport()) windowState.setNarrowSplitPane("primary");
    await Promise.all([
      runtimeNavigation.openIDETarget(ideTarget, { activate: false }),
      runtimeNavigation.openPreviewTarget(previewTarget, { activate: false }),
    ]);
  }

  async function openTicketThread(ticketID: string) {
    const projectID = dependencies.selectedProjectID();
    if (!projectID || !ticketID) return;
    dependencies.setChatThreadTicketID(ticketID);
    conversationSelection.setSelections((previous) => ({
      ...previous,
      [`${projectID}:${ticketID}`]: previous[`${projectID}:${ticketID}`] ?? "original",
    }));
    const space = windowState.desktopSpace();
    if (space === "ticket") {
      if (windowState.ticketArtifactMode() === "split-ide-preview") {
        windowState.setTicketArtifactMode("document");
      }
      windowState.setTicketChatOpen(true);
    }
    windowState.setRuntimeSplit("none");
    windowState.setSecondaryPane("chat");
    if (windowState.narrowViewport()) windowState.setNarrowSplitPane("primary");
    await new Promise<void>((resolve) => onSettled(resolve));
    if (
      dependencies.selectedProjectID() !== projectID ||
      dependencies.assistantTicketID() !== ticketID
    )
      return;
    const current = conversationState.current();
    if (!current || current.projectId !== projectID || current.ticketId !== ticketID) {
      await reads.refreshConversation(projectID, ticketID);
    }
    focusChatComposer();
  }

  async function returnToOrchestrator() {
    const projectID = dependencies.selectedProjectID();
    if (!projectID) return;
    dependencies.setChatThreadTicketID(undefined);
    conversationSelection.setSelections((previous) => ({
      ...previous,
      [`${projectID}:none`]: "original",
    }));
    await new Promise<void>((resolve) => onSettled(resolve));
    if (dependencies.selectedProjectID() !== projectID || dependencies.assistantTicketID()) return;
    const current = conversationState.current();
    if (!current || current.projectId !== projectID || current.ticketId) {
      await reads.refreshConversation(projectID, undefined);
    }
    focusChatComposer();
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
    const threadTicketID = dependencies.assistantTicketID();
    conversationSelection.setSelections((previous) => ({
      ...previous,
      [`${projectID}:${threadTicketID ?? "none"}`]:
        previous[`${projectID}:${threadTicketID ?? "none"}`] ?? "original",
    }));

    const full = Boolean(options?.full);
    const toggle = Boolean(options?.toggle);
    const explicitCompanion = options?.companion;
    const space = windowState.desktopSpace();

    if (explicitCompanion !== undefined && !full) {
      if (explicitCompanion === null || explicitCompanion === "chat") {
        windowState.setSecondaryPane(null);
        windowState.setTicketChatOpen(false);
        windowState.setRuntimeSplit("none");
        workspaceActions.openChat(projectID);
        focusChatComposer();
        return;
      }
      if (explicitCompanion === "board") {
        workspaceActions.openBoard();
        windowState.setRuntimeSplit("none");
        windowState.setTicketChatOpen(false);
        windowState.setSecondaryPane("chat");
        focusChatComposer();
        return;
      }
      if (explicitCompanion === "ide") {
        const ideTarget = personalIDETarget();
        if (ideTarget) await runtimeNavigation.openIDETarget(ideTarget);
        windowState.setRuntimeSplit("none");
        windowState.setTicketChatOpen(false);
        windowState.setSecondaryPane("chat");
        focusChatComposer();
        return;
      }
      if (explicitCompanion === "preview") {
        const previewTarget = mainPreviewTarget();
        if (previewTarget) await runtimeNavigation.openPreviewTarget(previewTarget);
        windowState.setRuntimeSplit("none");
        windowState.setTicketChatOpen(false);
        windowState.setSecondaryPane("chat");
        focusChatComposer();
        return;
      }
      if (explicitCompanion === "document") {
        if (space === "ticket") {
          windowState.setTicketArtifactMode("document");
          windowState.setTicketChatOpen(true);
        }
        windowState.setRuntimeSplit("none");
        windowState.setSecondaryPane("chat");
        focusChatComposer();
        return;
      }
    }

    if (full) {
      windowState.setSecondaryPane(null);
      windowState.setTicketChatOpen(false);
      windowState.setRuntimeSplit("none");
      windowState.setPanesSwapped(false);
      workspaceActions.openChat(projectID);
      await new Promise<void>((resolve) => onSettled(resolve));
      if (dependencies.selectedProjectID() !== projectID) return;
      const current = conversationState.current();
      const expectedTicket = dependencies.assistantTicketID();
      if (
        !current ||
        current.projectId !== projectID ||
        (current.ticketId ?? undefined) !== expectedTicket
      ) {
        await reads.refreshConversation(projectID, expectedTicket);
      }
      focusChatComposer();
      return;
    }

    // If currently in expanded full-width chat, dock back cleanly onto Home (or close if toggling)
    if (space === "chat") {
      windowState.setRuntimeSplit("none");
      windowState.setPanesSwapped(false);
      windowState.setTicketChatOpen(false);
      workspaceActions.openBoard();
      windowState.setSecondaryPane(toggle ? null : "chat");
      if (!toggle) focusChatComposer();
      return;
    }

    // On a Ticket, toggle/open the unified Left Chat Side Panel without changing the active thread
    if (space === "ticket") {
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
      return;
    }

    // On Board, Wiki, IDE, Preview, Settings, Trash, etc.: toggle/open Side Panel WITHOUT closing window
    if (beside !== false) {
      if (toggle && windowState.secondaryPane() === "chat") {
        windowState.setSecondaryPane(null);
        windowState.setTicketChatOpen(false);
        return;
      }
      windowState.setRuntimeSplit("none");
      windowState.setSecondaryPane("chat");
      windowState.setTicketChatOpen(true);
      if (windowState.narrowViewport()) windowState.setNarrowSplitPane("primary");
      await new Promise<void>((resolve) => onSettled(resolve));
      if (dependencies.selectedProjectID() !== projectID) return;
      const current = conversationState.current();
      const expectedTicket = dependencies.assistantTicketID();
      if (
        !current ||
        current.projectId !== projectID ||
        (current.ticketId ?? undefined) !== expectedTicket
      ) {
        await reads.refreshConversation(projectID, expectedTicket);
      }
      focusChatComposer();
      return;
    }
  }

  function openProjectChat(projectID: string, contextID: string) {
    if (dependencies.selectedProjectID() !== projectID) {
      workspaceActions.selectProject(projectID, false, false);
    }
    dependencies.setChatThreadTicketID(undefined);
    conversationSelection.setSelections((previous) => ({
      ...previous,
      [`${projectID}:none`]: contextID,
    }));
    windowState.setSecondaryPane(null);
    windowState.setPanesSwapped(false);
    workspaceActions.openChat(projectID);
    onSettled(() => {
      if (dependencies.selectedProjectID() === projectID) {
        void reads.refreshConversation(projectID, undefined);
      }
    });
  }

  return {
    mainPreviewTarget,
    openHome,
    openPersonalIDE,
    openLiveApp,
    toggleRuntimeSplit,
    openTicketDocument,
    closeTicketArtifact,
    openTicketPreview,
    openTicketIDE,
    openTicketSplit,
    openOrchestrator,
    openTicketThread,
    returnToOrchestrator,
    openNewChat: () => openOrchestrator(false, { full: true }),
    openProjectChat,
  };
}
