import { flush, lazy, untrack } from "solid-js";
import type { AgentMessage } from "../../agents/agent/contracts";
import { retryableMainPreview } from "../../coding/runtime/client";
import type { RuntimeDockTarget } from "../../coding/runtime/contracts";
import {
  ensureChangeSource,
  ensurePersonalSource,
  ensureStaging,
  ensureWorkspaceSource,
  startTicketWorkspace,
} from "../../platform/server-functions/coding";
import { plainErrorMessage } from "../../shared/command-error";
import type { WorkspaceTab } from "../../shared/workspace-tabs";
import { ensureI18nNamespaces, t } from "../i18n/client";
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

// One loader per developer-only chunk, shared by the lazy components and idle prefetch.
export const loadRuntimeWorkspace = async () =>
  (
    await Promise.all([
      ensureI18nNamespaces("workspace"),
      import("../../coding/runtime/runtime-workspace"),
    ])
  )[1];
export const loadDeveloperIDEWorkspace = async () =>
  (
    await Promise.all([
      ensureI18nNamespaces("workspace"),
      import("../../coding/workspace/developer-ide-workspace"),
    ])
  )[1];

export const LazyRuntimeWorkspaceTabs = lazy(async () => ({
  default: (await loadRuntimeWorkspace()).RuntimeWorkspaceTabs,
}));
export const LazyDeveloperIDEWorkspace = lazy(async () => ({
  default: (await loadDeveloperIDEWorkspace()).DeveloperIDEWorkspace,
}));
export function prefetchDeveloperWorkspaceChunks() {
  void loadRuntimeWorkspace().catch(() => undefined);
  void loadDeveloperIDEWorkspace().catch(() => undefined);
}

interface DesktopSpaceActionDependencies {
  core: DesktopCore;
  agentState: ReturnType<typeof createKabiroAgentState>;
  presentation: ReturnType<typeof createAssistantPresentation>;
  workspaceActions: ReturnType<typeof createKabiroWorkspaceActions>;
  reads: ReturnType<typeof createDesktopReads>;
  requestComposerFocus: () => void;
}

export function createRuntimeNavigation(
  dependencies: Omit<DesktopSpaceActionDependencies, "requestComposerFocus">,
) {
  const { signals, workspaces, windowState, permissions, mutate } = dependencies.core;
  const { agentState, presentation, workspaceActions, reads } = dependencies;
  const preparingPreviews = new Set<string>();

  async function openIDETarget(target: RuntimeDockTarget, options?: { activate?: boolean }) {
    const projectID = signals.selectedProjectID();
    if (!permissions.canDevelopProject() || !projectID) return;
    const tabID = `ide:${target.id}`;
    const change = target.changeId
      ? signals.changes().find((c) => c.id === target.changeId)
      : undefined;
    const previous = workspaces.tabs().find((tab) => tab.id === tabID);
    const workspaceID = previous?.workspaceID ?? target.workspaceId;
    const baseTab = {
      id: tabID,
      view: "ide" as const,
      label: t("desktop.ideTabLabel", { label: target.label }),
      ...(target.attemptId ? { attemptID: target.attemptId } : {}),
      ...(target.changeId ? { changeID: target.changeId } : {}),
      ...(change ? { ticketID: change.ticketId } : {}),
    };
    const opening: WorkspaceTab = { ...baseTab, ...(workspaceID ? { workspaceID } : {}) };
    if (options?.activate === false) workspaceActions.upsertBackgroundTab(opening);
    else workspaceActions.openWorkspaceTab(opening);
    await mutate(
      async () => {
        const source = await (target.workspaceId
          ? ensureWorkspaceSource({ data: [target.workspaceId] })
          : target.changeId
            ? ensureChangeSource({ data: [target.changeId] })
            : ensurePersonalSource({ data: [projectID] })
        ).catch((cause: unknown) => {
          workspaces.update(
            {
              ...opening,
              preparationFailure:
                cause instanceof Error
                  ? plainErrorMessage(cause.message)
                  : t("desktop.errWorkspaceFilesFailed"),
            },
            projectID,
          );
          throw cause;
        });
        workspaces.update({ ...baseTab, workspaceID: source.workspaceID }, projectID);
        if (source.workspaceID !== workspaceID) await reads.refreshServerState();
      },
      () => signals.selectedProjectID() === projectID,
      `runtime:${tabID}`,
    );
  }

  async function openIDEFile(filePath: string, line?: number) {
    const projectID = signals.selectedProjectID();
    const target =
      agentState.ideTargets().find((entry) => !entry.changeId) ?? agentState.ideTargets()[0];
    if (!permissions.canDevelopProject() || !projectID || !target) return;
    await openIDETarget(target);
    const tab = workspaces.tabs().find((c) => c.id === `ide:${target.id}`);
    const normalizedPath = filePath.replace(/^\/+/, "").trim();
    if (signals.selectedProjectID() !== projectID || !tab?.workspaceID || !normalizedPath) return;
    signals.setIDENavigation({
      id: crypto.randomUUID(),
      workspaceID: tab.workspaceID,
      path: normalizedPath,
      kind: "file",
      ...(line && line > 0 ? { line } : {}),
    });
  }

  async function openChatActivity(message: AgentMessage, kind: "file" | "diff") {
    const navigation = message.activity?.navigation;
    const projectID = signals.selectedProjectID();
    const changeID = presentation.selectedChange()?.id;
    const target = agentState.ideTargets().find((c) => c.changeId === changeID);
    if (!navigation || !projectID || !changeID || !target || !permissions.canDevelopProject())
      return;
    if (windowState.activeWorkspaceTab()?.view === "ticket") {
      if (windowState.agentOpen()) windowState.openBeside("chat", "ide");
      else windowState.openSolo("ide");
      if (windowState.narrowViewport()) windowState.setNarrowSplitPane("primary");
      await openIDETarget(target, { activate: false });
    } else {
      await openIDETarget(target);
    }
    const tab = workspaces.tabs().find((c) => c.view === "ide" && c.changeID === changeID);
    if (signals.selectedProjectID() !== projectID || !tab?.workspaceID) return;
    signals.setIDENavigation({
      id: crypto.randomUUID(),
      workspaceID: tab.workspaceID,
      path: navigation.path,
      kind,
      ...(navigation.diff ? { diff: navigation.diff } : {}),
      ...(navigation.truncated ? { truncated: true } : {}),
    });
  }

  async function openPreviewTarget(target: RuntimeDockTarget, options?: { activate?: boolean }) {
    const activate = options?.activate !== false;
    const existing = workspaces
      .tabs()
      .find(
        (tab) =>
          tab.view === "preview" &&
          (tab.id === `preview:${target.id}` ||
            Boolean(
              target.attemptId &&
                tab.attemptID === target.attemptId &&
                tab.appChannel === target.appChannel,
            )),
      );
    const readyOrPreparing =
      existing &&
      (preparingPreviews.has(existing.id) ||
        (target.attemptId
          ? existing.attemptID === target.attemptId
          : Boolean(existing.attemptID) || (!target.projectId && Boolean(existing.appChannel))));
    if (existing && readyOrPreparing) {
      if (activate) workspaceActions.activateWorkspaceTab(existing);
      return;
    }
    const projectID = signals.selectedProjectID();
    const tabID = `preview:${target.id}`;
    const previewTab: WorkspaceTab = {
      id: tabID,
      view: "preview",
      label: t("desktop.previewTabLabel", { label: target.label }),
      ...(target.attemptId ? { attemptID: target.attemptId } : {}),
      ...(target.appChannel ? { appChannel: target.appChannel } : {}),
    };
    if (activate) workspaceActions.openWorkspaceTab(previewTab);
    else workspaceActions.upsertBackgroundTab(previewTab);
    if (target.attemptId || !target.projectId) return;
    const stagingProjectID = target.projectId;
    preparingPreviews.add(tabID);
    try {
      await mutate(
        async () => {
          const attempt = await ensureStaging({ data: [stagingProjectID] });
          workspaces.update({ ...previewTab, attemptID: attempt.id }, projectID);
          await reads.refreshServerState();
        },
        () => signals.selectedProjectID() === projectID,
        `runtime:${tabID}`,
      );
    } finally {
      preparingPreviews.delete(tabID);
    }
  }

  async function retryMainPreview(tab: WorkspaceTab) {
    const projectID = signals.selectedProjectID();
    if (!projectID || preparingPreviews.has(tab.id)) return;
    const original = signals
      .attempts()
      .find((a) => a.id === tab.attemptID && a.projectId === projectID);
    if (tab.view !== "preview" || !retryableMainPreview(original, projectID))
      throw new Error(t("desktop.errMainPreviewNotSettled"));
    preparingPreviews.add(tab.id);
    try {
      const attempt = await ensureStaging({ data: [projectID] });
      workspaces.update({ ...tab, attemptID: attempt.id }, projectID);
      await reads.refreshServerState();
    } finally {
      preparingPreviews.delete(tab.id);
    }
  }

  function ticketPreviewTarget(changeID: string | undefined) {
    if (!changeID) return undefined;
    const owned = new Set(
      signals
        .attempts()
        .filter(
          (a) =>
            a.projectId === signals.selectedProjectID() &&
            a.changeId === changeID &&
            a.state === "ready",
        )
        .map((a) => a.id),
    );
    return agentState
      .previewTargets()
      .find((target) => target.attemptId && owned.has(target.attemptId) && target.appChannel);
  }

  function openDevelopmentPreview(
    attemptID: string,
    process: string,
    label: string,
    options?: { activate?: boolean },
  ): string | undefined {
    const attempt = signals
      .attempts()
      .find(
        (c) =>
          c.id === attemptID &&
          c.projectId === signals.selectedProjectID() &&
          c.state === "ready" &&
          c.workspaceId !== null,
      );
    if (!attempt) return undefined;
    const tab = {
      id: `preview:workspace:${attempt.workspaceId}:${process}`,
      view: "preview" as const,
      label: t("desktop.developmentTabLabel", { label }),
      attemptID,
      appChannel: process,
    };
    if (options?.activate === false) workspaceActions.upsertBackgroundTab(tab);
    else workspaceActions.openWorkspaceTab(tab);
    return tab.id;
  }

  return {
    openIDETarget,
    openIDEFile,
    openChatActivity,
    openPreviewTarget,
    retryMainPreview,
    ticketPreviewTarget,
    openDevelopmentPreview,
  };
}

export function createDesktopSpaceActions(
  dependencies: DesktopSpaceActionDependencies & {
    runtimeNavigation: ReturnType<typeof createRuntimeNavigation>;
  },
) {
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
    )
      return;
    dependencies.requestComposerFocus();
  }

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
    ) {
      await reads.refreshConversation(projectID, expectedTicket);
    }
    focusChatComposer();
  }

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
    if (
      !options.beside ||
      (options.companion === undefined && windowState.desktopSpace() === options.ownSpace)
    ) {
      windowState.clearStageSplit();
      await options.openActive();
      return;
    }
    if (options.companion === undefined) {
      await options.openBackground();
      windowState.openBeside(defaultStageSlot(windowState.desktopSpace()), options.kind);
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
    if (beside && windowState.desktopSpace() === "ticket") windowState.openBeside("document", kind);
    else
      windowState.openSolo(kind, {
        narrowPane: windowState.narrowViewport() ? "primary" : undefined,
      });
    await openBackground();
  }

  async function openPersonalIDE(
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
  }

  async function openLiveApp(
    beside = false,
    companion?: SplitPaneSlot | null,
    leftSlot?: SplitPaneSlot,
  ) {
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
  }

  async function openTicketPreview(beside = false, options?: { solo?: boolean }) {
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
      await openBackground();
      return;
    }
    await openTicketRuntimePane("preview", beside, openBackground);
  }

  async function openTicketIDE(beside = false, explicitChangeID?: string) {
    const changeID = explicitChangeID ?? presentation.selectedChange()?.id;
    const target = agentState.ideTargets().find((c) => c.changeId === changeID);
    if (!target) return;
    await openTicketRuntimePane("ide", beside, () =>
      runtimeNavigation.openIDETarget(target, { activate: false }),
    );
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
    openPersonalIDE,
    openLiveApp,
    openTicketPreview,
    openTicketIDE,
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
        await refreshConversationAndFocus(projectID, { mode: "current" });
        return;
      }
      if (options?.companion !== undefined) return openWithCompanion(options.companion);
      if (options?.toggle && windowState.agentOpen()) return windowState.closeChat();
      if (windowState.chatExpanded()) {
        windowState.dockChat();
        focusChatComposer();
        return;
      }
      if (beside === false) return;
      windowState.dockChat();
      await refreshConversationAndFocus(projectID, { mode: "current" });
    },
  };
}
