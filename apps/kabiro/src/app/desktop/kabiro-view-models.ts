import type { Accessor, ParentProps, Setter, SourceAccessor } from "solid-js";
import { createContext, createMemo, createSignal, onSettled, useContext } from "solid-js";
import type { EpicProposal, InterviewQuestion, StudioFocus } from "#domain/conversation";
import type { WriterView } from "../../agents/agent/contracts";
import type { createConversationSelection } from "../../agents/orchestrator/selection";
import type { Change, PersonalTicketDraft, TicketDraft } from "../../coding/change/contracts";
import type { DeliveryView } from "../../coding/delivery/contracts";
import type { AppPreview, RuntimeAttempt } from "../../coding/runtime/contracts";
import type { ActivityNavigationRequest } from "../../coding/workspace/ide-messages";
import type { createWorkspaceState } from "../../coding/workspace/state";
import type { InboxItem } from "../../planning/inbox/contracts";
import type { createKnowledgeState } from "../../planning/knowledge/state";
import { ticketReference } from "../../planning/projects/contracts";
import type { createProjectPlanning } from "../../planning/projects/planning";
import type { UserProfileSnapshot } from "../../platform/access/profile-settings";
import type { createProjectSetupInteraction } from "../../platform/setup/panel";
import type { WorkspaceTab } from "../../shared/workspace-tabs";
import { t } from "../i18n/client";
import type { KabiroNavigation } from "../navigation/router";
import type { PersistedReceipt } from "../preferences/contracts";
import type { PlanningClient } from "../realtime/planning-state";
import type { createAssistantPresentation } from "./assistant-presentation";
import type { createBoardProjection } from "./board-projection";
import type { DesktopMutation, KabiroDesktopProps, TicketDetail } from "./contracts";
import type { createConversationCommands } from "./conversation-commands";
import type { createConversationState } from "./conversation-state";
import type { createDesktopSpaceActions } from "./desktop-space-actions";
import {
  type ChatTarget,
  type DesktopSpaceKind,
  resolveSplitLayout,
  type SplitPaneSlot,
} from "./desktop-space-state";
import type { createKabiroAgentState } from "./kabiro-agent-state";
import { buildProjectBoardModel, buildTopDockModel } from "./kabiro-dock-models";
import type { createKabiroUrlSync } from "./kabiro-url-sync";
import { type createKabiroWindowState, resolveBesideCompanion } from "./kabiro-window-state";
import type { createKabiroWorkspaceActions } from "./kabiro-workspace-actions";
import type {
  ComposerRequestController,
  createCodingCommands,
  createProjectCommands,
} from "./kabiro-workspace-commands";
import type { createKabiroInboxState } from "./kabiro-workspace-state";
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
  planningStore: PlanningClient;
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
  chatTarget: Accessor<ChatTarget>;
  studio?: StudioViewModelDependencies;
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
  readonly openDraftBeside: (tabID: string, companion?: SplitPaneSlot | null) => void;
  readonly planAgentInTicketThread: (input: {
    title?: string | undefined;
    prompt: string;
  }) => Promise<void>;
  readonly openStudioOrchestrator: (input: {
    focus: StudioFocus;
    message?: string | undefined;
    mode?: "build" | "plan" | undefined;
    autoSend?: boolean | undefined;
    background?: boolean | undefined;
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

export function selectOpenTicketPills(params: {
  tabs: readonly WorkspaceTab[];
  desktopSpace: DesktopSpaceKind;
  activeTab: WorkspaceTab | undefined;
  selectedTicketID: string | undefined;
}): OpenTicketPill[] {
  const activeTicketID =
    params.desktopSpace === "ticket"
      ? (params.activeTab?.ticketID ?? params.selectedTicketID)
      : undefined;
  const activeDraftTabID =
    params.desktopSpace === "ticket-draft" ? params.activeTab?.id : undefined;
  const draftTabs = params.tabs.filter((tab) => tab.view === "ticket-draft");
  const recentTicketTabs = params.tabs
    .filter((tab): tab is WorkspaceTab & { ticketID: string } =>
      Boolean(tab.view === "ticket" && tab.ticketID),
    )
    .slice(-3);
  const allowedIDs = new Set([
    ...draftTabs.map((tab) => tab.id),
    ...recentTicketTabs.map((tab) => tab.id),
  ]);
  return params.tabs
    .filter((tab) => allowedIDs.has(tab.id))
    .map((tab): OpenTicketPill => {
      if (tab.view === "ticket-draft") {
        return {
          id: tab.id,
          kind: "draft",
          ticketID: tab.id,
          ref: t("desktop.draftPillBadge"),
          title: tab.label || t("desktop.newTicket"),
          active: tab.id === activeDraftTabID,
        };
      }
      const ticketID = tab.ticketID ?? "";
      return {
        id: tab.id,
        kind: "ticket",
        ticketID,
        ref: ticketReference(ticketID),
        title: tab.label,
        active: ticketID === activeTicketID,
      };
    });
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

  const chatOpen = windowState.agentOpen;

  const settingsAlertCount = createMemo(() => {
    const items = inboxState.inbox.view()?.items ?? [];
    return items.filter(
      (item) => item.target === "inputs" && (item.needsAction || (item.unread && !item.archived)),
    ).length;
  });

  const activeSlots = createMemo<SplitPaneSlot[]>(() => {
    const layout = resolveSplitLayout({
      space: windowState.desktopSpace(),
      chatDock: windowState.chatDock(),
      runtimeSplit: windowState.runtimeSplit(),
      ticketArtifactMode: windowState.ticketArtifactMode(),
      secondaryPane: windowState.secondaryPane(),
      panesSwapped: windowState.panesSwapped(),
    });
    return [layout.primary, layout.secondary].filter((slot): slot is SplitPaneSlot =>
      Boolean(slot),
    );
  });

  const openTicketPills = createMemo<OpenTicketPill[]>(() =>
    selectOpenTicketPills({
      tabs: workspaces.tabs(),
      desktopSpace: windowState.desktopSpace(),
      activeTab: windowState.activeWorkspaceTab(),
      selectedTicketID: dependencies.selectedTicketID(),
    }),
  );

  function openDocumentSpace(
    space: "agents" | "system",
    beside: boolean,
    companion: SplitPaneSlot | null | undefined,
    openTab: () => void,
  ) {
    if (beside && companion !== undefined) {
      openTab();
      windowState.applySplitCompanion(companion, "document");
      return;
    }
    if (beside && windowState.desktopSpace() !== space) {
      const nextCompanion = resolveBesideCompanion(windowState);
      openTab();
      windowState.applySplitCompanion(nextCompanion, "document");
      return;
    }
    windowState.clearStageSplit();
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
    const nextCompanion = companion !== undefined ? companion : resolveBesideCompanion(windowState);
    workspaceActions.selectTicket(ticketID, false, true, true);
    windowState.applySplitCompanion(nextCompanion, "document");
  }

  function openDraftBeside(tabID: string, companion?: SplitPaneSlot | null) {
    const draftTab = workspaces
      .tabs()
      .find((tab) => tab.view === "ticket-draft" && tab.id === tabID);
    if (!draftTab) return;
    const nextCompanion = companion !== undefined ? companion : resolveBesideCompanion(windowState);
    workspaceActions.activateWorkspaceTab(draftTab);
    windowState.applySplitCompanion(nextCompanion, "document");
  }

  async function planAgentInTicketThread(input: { title?: string | undefined; prompt: string }) {
    const ticketID = await projectCommands.createAgentPlanningTicket(input);
    if (!ticketID) return;
    workspaceActions.selectTicket(ticketID, false, true, true);
    windowState.setSecondaryPane(null);
    windowState.setRuntimeSplit("none");
    windowState.setChatDock("docked");
    await new Promise<void>((resolve) => onSettled(resolve));
    await conversationCommands.beginRequirementsInterview("requirements-interview");
  }

  async function openStudioOrchestrator(input: {
    focus: StudioFocus;
    message?: string | undefined;
    mode?: "build" | "plan" | undefined;
    autoSend?: boolean | undefined;
    background?: boolean | undefined;
  }) {
    const projectID = dependencies.selectedProjectID();
    if (!projectID) return;
    const trimmed = input.message?.trim();
    dependencies.studio?.setActiveStudioFocus?.(input.focus);
    await spaceActions.selectChatTarget(
      { kind: "coding", space: input.focus.studio === "agents" ? "agents" : "system" },
      { openDock: !input.background },
    );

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
    await spaceActions.selectChatTarget({ kind: "orchestrator" }, { openDock: true });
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
      windowState.setChatDock("docked");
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
    openDraftBeside,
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

const DesktopWorkspaceContext = createContext<KabiroViewModels | null>(null, {
  name: "DesktopWorkspace",
});

export function DesktopWorkspaceProvider(props: ParentProps<{ value: KabiroViewModels }>) {
  return DesktopWorkspaceContext({
    get value() {
      return props.value;
    },
    get children() {
      return props.children;
    },
  });
}

export function useDesktopWorkspace(): KabiroViewModels {
  const workspace = useContext(DesktopWorkspaceContext);
  if (!workspace) {
    throw new Error("useDesktopWorkspace must be used within a DesktopWorkspaceProvider");
  }
  return workspace;
}

function buildDocumentWindowModel(
  dependencies: KabiroViewModelsDependencies,
  shared: SharedDesktopViewContext,
) {
  const {
    bootstrap,
    planningStore,
    planning,
    workspaces,
    board,
    windowState,
    agentState,
    presentation,
    workspaceActions,
    knowledge,
    inboxState,
    urlSync,
    projectCommands,
    ticketCommands,
    codingCommands,
    conversationCommands,
    runtimeNavigation,
    spaceActions,
  } = dependencies;

  return {
    get workspaceElement() {
      return windowState.refs.workspaceElement;
    },
    set workspaceElement(value) {
      windowState.refs.workspaceElement = value;
    },
    workspaceView: windowState.workspaceView,
    desktopSpace: windowState.desktopSpace,
    narrowViewport: windowState.narrowViewport,
    selectedProject: board.selectedProject,
    chatDock: windowState.chatDock,
    setChatDock: windowState.setChatDock,
    runtimeSplit: windowState.runtimeSplit,
    setRuntimeSplit: windowState.setRuntimeSplit,
    ticketArtifactMode: windowState.ticketArtifactMode,
    setTicketArtifactMode: windowState.setTicketArtifactMode,
    secondaryPane: windowState.secondaryPane,
    setSecondaryPane: windowState.setSecondaryPane,
    panesSwapped: windowState.panesSwapped,
    setPanesSwapped: windowState.setPanesSwapped,
    swapPanes: windowState.swapPanes,
    narrowSplitPane: windowState.narrowSplitPane,
    setNarrowSplitPane: windowState.setNarrowSplitPane,
    openBoard: spaceActions.openHome,
    openOrchestrator: (
      beside = true,
      options?: { toggle?: boolean; full?: boolean; companion?: SplitPaneSlot | null },
    ) => spaceActions.openOrchestrator(beside, options),
    openAgentsSpace: (
      beside = false,
      companion?: SplitPaneSlot | null,
      target?: { kind: "agent" | "workflow"; id: string },
    ) => shared.openAgentsSpace(beside, companion, target),
    agentsInitialTarget: shared.agentsInitialTarget,
    openSystemSpace: (
      beside = false,
      companion?: SplitPaneSlot | null,
      initialTab?: "topology" | "releases" | "signals" | "targets",
    ) => shared.openSystemSpace(beside, companion, initialTab),
    systemInitialTab: shared.systemInitialTab,
    planAgentWithOrchestrator: (input: { title?: string | undefined; prompt: string }) =>
      shared.planAgentInTicketThread(input),
    openStudioOrchestrator: shared.openStudioOrchestrator,
    setActiveStudioFocus: (focus: StudioFocus | undefined) =>
      dependencies.studio?.setActiveStudioFocus?.(focus),
    openWikiSpace: (beside = false, companion?: SplitPaneSlot | null) =>
      dependencies.openWikiSpace(beside, companion),
    openIDESpace: (beside = false, companion?: SplitPaneSlot | null) =>
      spaceActions.openPersonalIDE(beside, companion),
    openPreviewSpace: (beside = false, companion?: SplitPaneSlot | null) =>
      spaceActions.openLiveApp(beside, companion),
    openSettings: workspaceActions.openSettings,
    openTicketBeside: shared.openTicketBeside,
    openDraftBeside: shared.openDraftBeside,
    openTicketPreview: spaceActions.openTicketPreview,
    openTicketIDE: spaceActions.openTicketIDE,
    previewTargets: agentState.previewTargets,
    workspaceVisible: windowState.workspaceVisible,
    workspaceTabs: workspaces.tabs,
    activeWorkspaceTab: windowState.activeWorkspaceTab,
    shareableURL: urlSync.shareableURL,
    closeWorkspaceTab: workspaceActions.closeWorkspaceTab,
    inbox: inboxState.inbox,
    startInboxItem: inboxState.startInboxItem,
    epicProposals: dependencies.runtimeState.epicProposals,
    bootstrap,
    userProfile: dependencies.userProfile,
    onProfileSaved: dependencies.onProfileSaved,
    pending: dependencies.pending,
    confirmEpicWork: ticketCommands.confirmEpicWork,
    personalDrafts: dependencies.personalDrafts,
    openTicketDraft: projectCommands.openTicketDraft,
    scopedTickets: board.scopedTickets,
    selectedProjectID: dependencies.selectedProjectID,
    publishTicketDraft: projectCommands.publishTicketDraft,
    updateWorkspaceTab: workspaces.update,
    detail: dependencies.runtimeState.detail,
    inboxFeedbackID: inboxState.inboxFeedbackID,
    ticketDrafts: dependencies.ticketDrafts,
    confirmRequirements: ticketCommands.confirmRequirements,
    ticketClarificationAction: presentation.ticketClarificationAction,
    selectedChange: presentation.selectedChange,
    delivery: dependencies.runtimeState.delivery,
    latestRevision: presentation.latestRevision,
    latestRequirement: presentation.latestRequirement,
    agentTurnBusy: presentation.agentTurnBusy,
    epicList: board.epicList,
    prerequisitesFor: board.prerequisitesFor,
    dependencyCandidates: board.dependencyCandidates,
    selectTicket: workspaceActions.selectTicket,
    editDependency: projectCommands.editDependency,
    assignTicketEpic: projectCommands.assignTicketEpic,
    beginRequirementsInterview: conversationCommands.beginRequirementsInterview,
    saveTechnicalDesign: ticketCommands.saveTechnicalDesign,
    assistantPending: dependencies.assistantPending,
    assistantTicketID: dependencies.assistantTicketID,
    saveTicketDocument: ticketCommands.saveTicketDocument,
    createFollowUp: ticketCommands.createFollowUp,
    setSelectedEpicID: planning.setSelectedEpicID,
    ticketTrashCommand: ticketCommands.ticketTrashCommand,
    implementTicket: ticketCommands.implementTicket,
    preparingImplementation: presentation.preparingImplementation,
    openCodingOptions: ticketCommands.openCodingOptions,
    modelRelayConfigured: dependencies.runtimeState.modelRelayConfigured,
    agent: agentState.agent,
    stopAgent: codingCommands.stopAgent,
    ideTargets: agentState.ideTargets,
    openIDETarget: runtimeNavigation.openIDETarget,
    openIDEFile: runtimeNavigation.openIDEFile,
    ticketPreviewTarget: runtimeNavigation.ticketPreviewTarget,
    openPreviewTarget: runtimeNavigation.openPreviewTarget,
    retryMainPreview: runtimeNavigation.retryMainPreview,
    approveDelivery: ticketCommands.approveDelivery,
    retryReview: ticketCommands.retryReview,
    retryPromotion: ticketCommands.retryPromotion,
    resumeChecks: ticketCommands.resumeChecks,
    canDevelopProject: dependencies.canDevelopProject,
    browserRepository: dependencies.browserRepository,
    knowledgeDrafts: knowledge.drafts,
    knowledgeLoading: knowledge.loading,
    knowledgePageList: () => knowledge.pages.data() ?? [],
    selectedKnowledgePage: () => knowledge.page.data(),
    repositoryDocuments: knowledge.documents,
    loadRepositoryDocuments: knowledge.loadDocuments,
    openRepositoryDocument: knowledge.document,
    knowledgeGeneration: knowledge.generation,
    knowledgeHistory: knowledge.history,
    knowledgeSearch: knowledge.results,
    knowledgeSearchQuery: knowledge.query,
    selectKnowledgePage: urlSync.selectKnowledgePage,
    openDocument: urlSync.openDocument,
    mutate: dependencies.mutate,
    generateKnowledge: knowledge.generate,
    searchProjectKnowledge: knowledge.search,
    editKnowledgePage: knowledge.save,
    loadKnowledgeHistory: knowledge.loadHistory,
    archiveKnowledgePage: urlSync.archiveKnowledgePage,
    planningStore,
    inboxPosition: inboxState.inboxPosition,
    inboxRestoreKey: inboxState.inboxRestoreKey,
    setInboxPosition: inboxState.setInboxPosition,
    trashTickets: dependencies.trashTickets,
    trashLimit: planning.trashLimit,
    setTrashLimit: planning.setTrashLimit,
    canManageSettingsProject: dependencies.canManageSettingsProject,
    refreshModelAvailability: dependencies.refreshModelAvailability,
    selectProject: workspaceActions.selectProject,
    memberships: planning.memberships,
    attempts: dependencies.runtimeState.attempts,
    appPreviews: dependencies.runtimeState.appPreviews,
    changes: dependencies.runtimeState.changes,
    deliveryBlockFor: agentState.deliveryBlockFor,
    projectMenuOpen: windowState.projectMenuOpen,
    ideNavigation: dependencies.ideNavigation,
    setIDENavigation: dependencies.setIDENavigation,
    setError: dependencies.setError,
    openDevelopmentPreview: runtimeNavigation.openDevelopmentPreview,
    hasBackgroundStudioWork: () =>
      Boolean(
        dependencies.studio?.studioQueuedPrompt?.() || dependencies.studio?.activeStudioFocus?.(),
      ),
    personalWorkspaceID: () => {
      const projectID = dependencies.selectedProjectID();
      if (!projectID || !dependencies.canDevelopProject()) return undefined;
      const ideTab = dependencies.workspaces
        .tabs()
        .find((tab) => tab.view === "ide" && !tab.changeID && Boolean(tab.workspaceID));
      return ideTab?.workspaceID ?? dependencies.studio?.studioWorkspaceID?.();
    },
  };
}

function buildAssistantPanelModel(
  dependencies: KabiroViewModelsDependencies,
  shared: SharedDesktopViewContext,
) {
  const {
    bootstrap,
    planning,
    board,
    windowState,
    agentState,
    presentation,
    workspaceActions,
    knowledge,
    inboxState,
    urlSync,
    projectCommands,
    codingCommands,
    conversationCommands,
    runtimeNavigation,
    conversationSelection,
    conversationState,
    spaceActions,
    composerRequests,
  } = dependencies;

  const personalWorkspaceID = createMemo(() => {
    const projectID = dependencies.selectedProjectID();
    if (!projectID || !dependencies.canDevelopProject()) return undefined;
    const ideTab = dependencies.workspaces
      .tabs()
      .find((tab) => tab.view === "ide" && !tab.changeID && Boolean(tab.workspaceID));
    return ideTab?.workspaceID ?? dependencies.studio?.studioWorkspaceID?.();
  });

  const hasActiveIDE = createMemo(() => {
    const projectID = dependencies.selectedProjectID();
    if (!projectID || !dependencies.canDevelopProject()) return false;
    return (
      windowState.desktopSpace() === "my-ide" ||
      windowState.secondaryPane() === "ide" ||
      dependencies.workspaces
        .tabs()
        .some((tab) => tab.view === "ide" && !tab.changeID && Boolean(tab.workspaceID))
    );
  });

  return {
    agentOpen: windowState.agentOpen,
    chatDock: windowState.chatDock,
    chatTarget: dependencies.chatTarget,
    selectChatTarget: (next: ChatTarget) => void spaceActions.selectChatTarget(next),
    composerRequest: composerRequests.composerRequest,
    requestComposer: composerRequests.requestComposer,
    consumeComposerRequest: composerRequests.consumeComposerRequest,
    nextInboxItem: inboxState.nextInboxItem,
    preparingImplementation: presentation.preparingImplementation,
    detail: dependencies.runtimeState.detail,
    collapseChat: () => {
      if (windowState.narrowViewport()) windowState.setNarrowSplitPane("primary");
      else windowState.setChatDock("closed");
    },
    openTicketThread: (ticketID: string) => void spaceActions.openTicketThread(ticketID),
    goBackChat: () => void spaceActions.goBackChat(),
    chatBackTarget: spaceActions.chatBackTarget,
    personalWorkspaceID,
    hasActiveIDE,
    desktopSpace: windowState.desktopSpace,
    activeWorkspaceTab: windowState.activeWorkspaceTab,
    personalDrafts: dependencies.personalDrafts,
    needsYouItems: shared.needsYouItems,
    changes: dependencies.runtimeState.changes,
    threadChange: presentation.threadChange,
    completedReceipts: dependencies.completedReceipts,
    recordCompletedReceipt: dependencies.recordCompletedReceipt,
    openInboxItem: shared.openInboxFromHome,
    archiveInboxItem: async (item: InboxItem) => {
      await inboxState.inbox.mark(item, "archive");
    },
    openSettings: workspaceActions.openSettings,
    conversationScope: conversationSelection.scope,
    assistantTicketID: dependencies.assistantTicketID,
    ticketList: board.ticketList,
    selectedProject: board.selectedProject,
    conversation: conversationState.current,
    canDevelopProject: dependencies.canDevelopProject,
    conversationMode: presentation.conversationMode,
    assistantPending: dependencies.assistantPending,
    assistantContextLoading: dependencies.assistantContextLoading,
    codingWriterBlocked: presentation.codingWriterBlocked,
    agentViewLoaded: presentation.agentViewLoaded,
    agentCanRun: presentation.agentCanRun,
    agentTurnBusy: presentation.agentTurnBusy,
    agent: agentState.agent,
    agentNeedsResolution: presentation.agentNeedsResolution,
    setConversationSelections: conversationSelection.setSelections,
    pending: dependencies.pending,
    checkStopStatus: codingCommands.checkStopStatus,
    get conversationScroll() {
      return agentState.conversationScroll;
    },
    set conversationScroll(value) {
      agentState.conversationScroll = value;
    },
    visibleConversation: presentation.visibleConversation,
    openChatActivity: runtimeNavigation.openChatActivity,
    answeredQuestionIDs: presentation.answeredQuestionIDs,
    answerSummary: presentation.answerSummary,
    latestRevision: presentation.latestRevision,
    workspaceView: windowState.workspaceView,
    restoredInterviewAnswer: agentState.restoredInterviewAnswer,
    bootstrap,
    pendingInterview: presentation.pendingInterview,
    currentInterviewQuestion: presentation.currentInterviewQuestion,
    setAgentOpen: windowState.setAgentOpen,
    answerInterview: conversationCommands.answerInterview,
    submitInterviewAnswer: conversationCommands.submitInterviewAnswer,
    epicProposals: dependencies.runtimeState.epicProposals,
    openWorkspaceTab: workspaceActions.openWorkspaceTab,
    selectTicket: workspaceActions.selectTicket,
    setError: dependencies.setError,
    openTicketDraft: projectCommands.openTicketDraft,
    setSelectedEpicID: planning.setSelectedEpicID,
    browserRepository: dependencies.browserRepository,
    selectKnowledgePage: urlSync.selectKnowledgePage,
    openKnowledge: knowledge.open,
    streamedAnswer: conversationState.provisional,
    liveProgress: conversationState.liveProgress,
    provisionalUserMessages: conversationState.provisionalUserMessages,
    stopProjectTurn: conversationCommands.stopProjectTurn,
    setCodingWriter: dependencies.setCodingWriter,
    historicalCoding: presentation.historicalCoding,
    retainedCodingDraft: presentation.retainedCodingDraft,
    assistantKey: conversationSelection.key,
    selectedProjectID: dependencies.selectedProjectID,
    stopAgent: codingCommands.stopAgent,
    restoredMessageScope: agentState.restoredMessageScope,
    agentCommandScope: agentState.agentCommandScope,
    canPromptBuild: presentation.canPromptBuild,
    startAgent: codingCommands.startAgent,
    promptAgent: codingCommands.promptAgent,
    restoreMessageDraft: agentState.restoreMessageDraft,
    modelRelayConfigured: dependencies.runtimeState.modelRelayConfigured,
    blockersFor: board.blockersFor,
    selectedTicketID: dependencies.selectedTicketID,
    sendConversationMessage: conversationCommands.sendConversationMessage,
    sendProjectMessage: (text: string, studioFocus?: StudioFocus) =>
      conversationCommands.sendProjectMessage(text, undefined, undefined, studioFocus),
    activeStudioFocus: () => dependencies.studio?.activeStudioFocus?.(),
    clearStudioFocus: () => dependencies.studio?.setActiveStudioFocus?.(undefined),
    studioQueuedPrompt: () => dependencies.studio?.studioQueuedPrompt?.(),
    consumeStudioQueuedPrompt: () => dependencies.studio?.setStudioQueuedPrompt?.(undefined),
    openBoard: workspaceActions.openBoard,
    conversationPlaceholder: presentation.conversationPlaceholder,
  };
}
