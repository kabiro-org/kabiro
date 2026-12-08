import type { Accessor, Setter, SourceAccessor } from "solid-js";
import { createMemo, createSignal, onSettled } from "solid-js";
import type {
  InterviewQuestion,
  NonTicketConversationSpace,
  StudioFocus,
} from "#domain/conversation/conversation";
import type { EpicProposal } from "#domain/conversation/epic-proposal";
import type { KabiroZeroContext, KabiroZeroSchema } from "#zero-schema";
import type { useZero } from "#zero-solid";
import type { UserProfileSnapshot } from "../../platform/access/profile-settings";
import type { WriterView } from "../../agents/agent/contracts";
import type { Change, PersonalTicketDraft, TicketDraft } from "../../coding/change/contracts";
import type { DeliveryView } from "../../coding/delivery/contracts";
import { t } from "../i18n/client";
import type { ActivityNavigationRequest } from "../../coding/workspace/ide-messages";
import type { InboxItem } from "../../planning/inbox/contracts";
import type { createKnowledgeState } from "../../planning/knowledge/state";
import type { KabiroNavigation } from "../navigation/router";
import type { PersistedReceipt } from "../preferences/contracts";
import type { createConversationSelection } from "../../agents/project-agent/selection";
import type { createProjectPlanning } from "../../planning/projects/planning";
import { ticketReference } from "../../planning/projects/ticket-content";
import type { AppPreview, RuntimeAttempt } from "../../coding/runtime/contracts";
import type { createProjectSetupInteraction } from "../../platform/setup/panel";
import type { createWorkspaceState } from "../../coding/workspace/state";
import type { createAssistantPresentation } from "./assistant-presentation";
import type { createBoardProjection } from "./board-projection";
import type { createCodingCommands } from "./coding-commands";
import type { DesktopMutation, KabiroDesktopProps, TicketDetail } from "./contracts";
import type { createConversationCommands } from "./conversation-commands";
import type { createConversationState } from "./conversation-state";
import type { createDesktopSpaceActions } from "./desktop-space-actions";
import { resolveSplitLayout, type SplitPaneSlot } from "./desktop-space-state";
import {
  buildAssistantPanelModel,
  buildDocumentWindowModel,
  buildProjectBoardModel,
  buildTopDockModel,
} from "./desktop-view-model-builders";
import type { createKabiroAgentState } from "./kabiro-agent-state";
import type { createKabiroInboxState } from "./kabiro-inbox-state";
import type { createKabiroUrlSync } from "./kabiro-url-sync";
import type { createKabiroWindowState } from "./kabiro-window-state";
import type { createKabiroWorkspaceActions } from "./kabiro-workspace-actions";
import {
  type ComposerRequestController,
  resolveBesideCompanion,
} from "./kabiro-workspace-commands";
import type { createProjectCommands } from "./project-commands";
import type { createDesktopReads } from "./reads";
import type { createRuntimeNavigation } from "./runtime-navigation";
import type { createTicketCommands } from "./ticket-commands";
import type { OpenTicketPill } from "./top-dock";

export type { ComposerRequest } from "./kabiro-workspace-commands";

export interface InterviewReplyTarget {
  readonly entryID: string;
  readonly question: InterviewQuestion;
  readonly selectedOptionIds: string[];
  readonly label: string;
}

interface StudioViewModelDependencies {
  assistantSpace?: Accessor<NonTicketConversationSpace>;
  setAssistantSpace?: Setter<NonTicketConversationSpace>;
  activeStudioFocus?: Accessor<StudioFocus | undefined>;
  setActiveStudioFocus?: Setter<StudioFocus | undefined>;
  studioWorkspaceID?: Accessor<string | undefined>;
  studioQueuedPrompt?: Accessor<
    { text: string; mode: "build" | "plan"; focus?: StudioFocus | undefined } | undefined
  >;
  setStudioQueuedPrompt?: Setter<
    { text: string; mode: "build" | "plan"; focus?: StudioFocus | undefined } | undefined
  >;
}

interface DesktopRuntimeSignals {
  epicProposals: SourceAccessor<Record<string, EpicProposal>>;
  detail: Accessor<TicketDetail | undefined>;
  delivery: Accessor<DeliveryView | undefined>;
  changes: Accessor<Change[]>;
  attempts: Accessor<RuntimeAttempt[]>;
  appPreviews: Accessor<AppPreview[]>;
  modelRelayConfigured: SourceAccessor<boolean>;
}

export interface KabiroViewModelsDependencies {
  bootstrap: KabiroDesktopProps;
  userProfile?: Accessor<UserProfileSnapshot>;
  onProfileSaved?: (profile: UserProfileSnapshot) => void;
  completedReceipts?: Accessor<readonly PersistedReceipt[]>;
  recordCompletedReceipt?: (receipt: {
    id: string;
    ticketId?: string | null | undefined;
    ref?: string | null | undefined;
    label: string;
  }) => void;
  navigation: KabiroNavigation | undefined;
  zero: ReturnType<typeof useZero<KabiroZeroSchema, undefined, KabiroZeroContext>>;
  planning: ReturnType<typeof createProjectPlanning>;
  workspaces: ReturnType<typeof createWorkspaceState>;
  board: ReturnType<typeof createBoardProjection>;
  windowState: ReturnType<typeof createKabiroWindowState>;
  agentState: ReturnType<typeof createKabiroAgentState>;
  presentation: ReturnType<typeof createAssistantPresentation>;
  workspaceActions: ReturnType<typeof createKabiroWorkspaceActions>;
  knowledge: ReturnType<typeof createKnowledgeState>;
  reads: ReturnType<typeof createDesktopReads>;
  inboxState: ReturnType<typeof createKabiroInboxState>;
  urlSync: ReturnType<typeof createKabiroUrlSync>;
  projectCommands: ReturnType<typeof createProjectCommands>;
  ticketCommands: ReturnType<typeof createTicketCommands>;
  codingCommands: ReturnType<typeof createCodingCommands>;
  conversationCommands: ReturnType<typeof createConversationCommands>;
  runtimeNavigation: ReturnType<typeof createRuntimeNavigation>;
  spaceActions: ReturnType<typeof createDesktopSpaceActions>;
  openWikiSpace: (beside?: boolean, companion?: SplitPaneSlot | null) => Promise<void>;
  composerRequests: ComposerRequestController;
  conversationSelection: ReturnType<typeof createConversationSelection>;
  conversationState: ReturnType<typeof createConversationState>;
  projectSetup: ReturnType<typeof createProjectSetupInteraction> | undefined;
  selectedProjectID: SourceAccessor<string | undefined>;
  selectedTicketID: SourceAccessor<string | undefined>;
  assistantTicketID: () => string | undefined;
  studio?: StudioViewModelDependencies;
  setChatThreadTicketID: Setter<string | undefined>;
  assistantContextLoading: () => boolean;
  assistantPending: () => boolean;
  runtimeState: DesktopRuntimeSignals;
  refreshModelAvailability: () => Promise<void>;
  browserRepository: () => string | undefined;
  canDevelopProject: () => boolean;
  canManageProject: () => boolean;
  canManageSettingsProject: (projectID: string | undefined) => boolean;
  pending: () => boolean;
  mutate: DesktopMutation;
  setError: Setter<string>;
  personalDrafts: Map<string, PersonalTicketDraft>;
  ticketDrafts: Map<string, TicketDraft>;
  trashTickets: ReturnType<typeof createProjectPlanning>["tickets"];
  projectSearchQuery: SourceAccessor<string>;
  setProjectSearchQuery: Setter<string>;
  boardHistoryOpen: SourceAccessor<boolean>;
  setBoardHistoryOpen: Setter<boolean>;
  ideNavigation: SourceAccessor<ActivityNavigationRequest | undefined>;
  setIDENavigation: Setter<ActivityNavigationRequest | undefined>;
  setCodingWriter: Setter<{ changeID: string; view: WriterView | undefined } | undefined>;
}

export interface SharedDesktopViewContext {
  readonly needsYouItems: Accessor<InboxItem[]>;
  readonly runningBuildCount: Accessor<number>;
  readonly chatOpen: Accessor<boolean>;
  readonly settingsAlertCount: Accessor<number>;
  readonly activeSlots: Accessor<SplitPaneSlot[]>;
  readonly openTicketPills: Accessor<OpenTicketPill[]>;
  readonly agentsInitialTarget: Accessor<
    { kind: "agent" | "workflow"; id: string; nonce?: number } | undefined
  >;
  readonly systemInitialTab: Accessor<"topology" | "releases" | "signals" | "targets" | undefined>;
  readonly openAgentsSpace: (
    beside?: boolean,
    companion?: SplitPaneSlot | null,
    target?: { kind: "agent" | "workflow"; id: string },
  ) => void;
  readonly openSystemSpace: (
    beside?: boolean,
    companion?: SplitPaneSlot | null,
    initialTab?: "topology" | "releases" | "signals" | "targets",
  ) => void;
  readonly openTicketBeside: (ticketID: string, companion?: SplitPaneSlot | null) => void;
  readonly planAgentInTicketThread: (input: {
    title?: string | undefined;
    prompt: string;
  }) => Promise<void>;
  readonly openStudioOrchestrator: (input: {
    focus: StudioFocus;
    message?: string | undefined;
    mode?: "build" | "plan" | undefined;
    autoSend?: boolean | undefined;
  }) => Promise<void>;
  readonly askFromHome: (message: string) => Promise<void>;
  readonly openInboxFromHome: (item: InboxItem, beside?: boolean) => Promise<void>;
}

export function isRunningProjectChange(change: Change, projectID: string | undefined): boolean {
  if (!projectID || change.projectId !== projectID) return false;
  return (
    change.buildTurnState === "running" ||
    change.buildTurnState === "queued" ||
    change.state === "working" ||
    change.state === "verifying" ||
    change.state === "delivering"
  );
}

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
    return dependencies.runtimeState
      .changes()
      .filter((change) => isRunningProjectChange(change, projectID)).length;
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

    if (input.autoSend && trimmed && dependencies.runtimeState.modelRelayConfigured()) {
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
export type TopDockModel = KabiroViewModels["topDockModel"];
