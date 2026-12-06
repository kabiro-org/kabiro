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
import type { UserProfileSnapshot } from "../access/profile-settings";
import type { WriterView } from "../agent/contracts";
import type { Change, PersonalTicketDraft, Ticket, TicketDraft } from "../change/contracts";
import type { DeliveryView } from "../delivery/contracts";
import { t } from "../i18n/client";
import type { ActivityNavigationRequest } from "../ide-messages";
import type { InboxItem } from "../inbox/contracts";
import type { createKnowledgeState } from "../knowledge/state";
import type { KabiroNavigation } from "../navigation/router";
import type { PersistedReceipt } from "../preferences/contracts";
import type { createConversationSelection } from "../project-agent/selection";
import type { createProjectPlanning } from "../projects/planning";
import { ticketReference } from "../projects/ticket-content";
import type { AppPreview, RuntimeAttempt } from "../runtime/contracts";
import type { createProjectSetupInteraction } from "../setup/panel";
import type { createWorkspaceState } from "../workspace/state";
import type { createAssistantPresentation } from "./assistant-presentation";
import type { createBoardProjection } from "./board-projection";
import type { createCodingCommands } from "./coding-commands";
import type { DesktopMutation, KabiroDesktopProps, TicketDetail } from "./contracts";
import type { createConversationCommands } from "./conversation-commands";
import type { createConversationState } from "./conversation-state";
import { createDesktopSpaceActions } from "./desktop-space-actions";
import { resolveSplitLayout, type SplitPaneSlot } from "./desktop-space-state";
import type { createKabiroAgentState } from "./kabiro-agent-state";
import type { createKabiroInboxState } from "./kabiro-inbox-state";
import type { createKabiroUrlSync } from "./kabiro-url-sync";
import { commitZeroMutation, type createKabiroWindowState } from "./kabiro-window-state";
import type { createKabiroWorkspaceActions } from "./kabiro-workspace-actions";
import type { createProjectCommands } from "./project-commands";
import type { createDesktopReads } from "./reads";
import type { createRuntimeNavigation } from "./runtime-navigation";
import type { createTicketCommands } from "./ticket-commands";
import type { OpenTicketPill } from "./top-dock";

export interface InterviewReplyTarget {
  readonly entryID: string;
  readonly question: InterviewQuestion;
  readonly selectedOptionIds: string[];
  readonly label: string;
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
  conversationSelection: ReturnType<typeof createConversationSelection>;
  conversationState: ReturnType<typeof createConversationState>;
  projectSetup: ReturnType<typeof createProjectSetupInteraction> | undefined;
  selectedProjectID: SourceAccessor<string | undefined>;
  selectedTicketID: SourceAccessor<string | undefined>;
  assistantTicketID: () => string | undefined;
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
  setChatThreadTicketID: Setter<string | undefined>;
  assistantContextLoading: () => boolean;
  assistantPending: () => boolean;
  epicProposals: SourceAccessor<Record<string, EpicProposal>>;
  detail: Accessor<TicketDetail | undefined>;
  delivery: Accessor<DeliveryView | undefined>;
  changes: Accessor<Change[]>;
  attempts: Accessor<RuntimeAttempt[]>;
  appPreviews: Accessor<AppPreview[]>;
  modelRelayConfigured: SourceAccessor<boolean>;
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

export function createKabiroViewModels(dependencies: KabiroViewModelsDependencies) {
  const {
    bootstrap,
    navigation,
    zero,
    planning,
    workspaces,
    board,
    windowState,
    agentState,
    presentation,
    workspaceActions,
    knowledge,
    reads,
    inboxState,
    urlSync,
    projectCommands,
    ticketCommands,
    codingCommands,
    conversationCommands,
    runtimeNavigation,
    conversationSelection,
    conversationState,
    projectSetup,
  } = dependencies;

  const knowledgePageList = () => knowledge.pages.data() ?? [];
  const selectedKnowledgePage = () => knowledge.page.data();
  const {
    mainPreviewTarget,
    openHome,
    openPersonalIDE,
    openLiveApp,
    closeTicketArtifact,
    openTicketPreview,
    openTicketIDE,
    openOrchestrator,
    openTicketThread,
    returnToOrchestrator,
  } = createDesktopSpaceActions({
    selectedProjectID: dependencies.selectedProjectID,
    assistantTicketID: dependencies.assistantTicketID,
    setChatThreadTicketID: dependencies.setChatThreadTicketID,
    canDevelopProject: dependencies.canDevelopProject,
    windowState,
    agentState,
    presentation,
    workspaceActions,
    runtimeNavigation,
    conversationSelection,
    conversationState,
    reads,
  });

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
    const openTab = () =>
      workspaceActions.openWorkspaceTab({
        id: `agents:${projectID}`,
        view: "agents",
        label: t("desktop.agents"),
      });
    if (beside && companion !== undefined) {
      openTab();
      windowState.setRuntimeSplit("none");
      windowState.setTicketChatOpen(false);
      windowState.setSecondaryPane(companion === "document" ? null : companion);
      return;
    }
    if (beside && windowState.desktopSpace() !== "agents") {
      const currentSpace = windowState.desktopSpace();
      const keepChat = currentSpace === "chat" || windowState.secondaryPane() === "chat";
      const keepIDE = currentSpace === "my-ide" || windowState.secondaryPane() === "ide";
      const keepPreview = currentSpace === "live-app" || windowState.secondaryPane() === "preview";
      openTab();
      if (keepChat) windowState.setSecondaryPane("chat");
      else if (keepIDE) windowState.setSecondaryPane("ide");
      else if (keepPreview) windowState.setSecondaryPane("preview");
      else windowState.setSecondaryPane("board");
      return;
    }
    windowState.setSecondaryPane(null);
    windowState.setRuntimeSplit("none");
    windowState.setPanesSwapped(false);
    windowState.setTicketChatOpen(false);
    openTab();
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
    const openTab = () =>
      workspaceActions.openWorkspaceTab({
        id: `system:${projectID}`,
        view: "system",
        label: t("desktop.system"),
      });
    if (beside && companion !== undefined) {
      openTab();
      windowState.setRuntimeSplit("none");
      windowState.setTicketChatOpen(false);
      windowState.setSecondaryPane(companion === "document" ? null : companion);
      return;
    }
    if (beside && windowState.desktopSpace() !== "system") {
      const currentSpace = windowState.desktopSpace();
      const keepChat = currentSpace === "chat" || windowState.secondaryPane() === "chat";
      const keepIDE = currentSpace === "my-ide" || windowState.secondaryPane() === "ide";
      const keepPreview = currentSpace === "live-app" || windowState.secondaryPane() === "preview";
      openTab();
      if (keepChat) windowState.setSecondaryPane("chat");
      else if (keepIDE) windowState.setSecondaryPane("ide");
      else if (keepPreview) windowState.setSecondaryPane("preview");
      else windowState.setSecondaryPane("board");
      return;
    }
    windowState.setSecondaryPane(null);
    windowState.setRuntimeSplit("none");
    windowState.setPanesSwapped(false);
    windowState.setTicketChatOpen(false);
    openTab();
  }

  async function openWikiSpace(beside = false, companion?: SplitPaneSlot | null) {
    if (beside && companion !== undefined) {
      await knowledge.open();
      windowState.setRuntimeSplit("none");
      windowState.setTicketChatOpen(false);
      windowState.setSecondaryPane(companion === "document" ? null : companion);
      return;
    }
    if (beside && windowState.desktopSpace() !== "wiki") {
      const currentSpace = windowState.desktopSpace();
      const keepChat = currentSpace === "chat" || windowState.secondaryPane() === "chat";
      const keepIDE = currentSpace === "my-ide" || windowState.secondaryPane() === "ide";
      const keepPreview = currentSpace === "live-app" || windowState.secondaryPane() === "preview";
      await knowledge.open();
      if (keepChat) windowState.setSecondaryPane("chat");
      else if (keepIDE) windowState.setSecondaryPane("ide");
      else if (keepPreview) windowState.setSecondaryPane("preview");
      else windowState.setSecondaryPane("board");
      return;
    }
    windowState.setSecondaryPane(null);
    windowState.setRuntimeSplit("none");
    windowState.setPanesSwapped(false);
    await knowledge.open();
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
    dependencies.setChatThreadTicketID(undefined);
    dependencies.setAssistantSpace?.(input.focus.studio === "agents" ? "agents" : "system");
    dependencies.setActiveStudioFocus?.(input.focus);
    await openOrchestrator(true);
    await new Promise<void>((resolve) => onSettled(resolve));

    // When Developer is in System/Agents Studio, dispatch directly to Personal OpenCode (queues seamlessly if still pre-warming)!
    if (dependencies.canDevelopProject()) {
      if (input.autoSend && input.message?.trim()) {
        dependencies.setStudioQueuedPrompt?.({
          text: input.message.trim(),
          mode: input.mode ?? "build",
          focus: input.focus,
        });
        return;
      }
      const textarea = windowState.refs.agentPanelElement?.querySelector<HTMLTextAreaElement>(
        'textarea[name="message"]:not(:disabled)',
      );
      if (textarea) {
        if (input.message?.trim() && !textarea.value.trim()) {
          textarea.value = input.message.trim();
          textarea.dispatchEvent(new Event("input", { bubbles: true }));
        }
        textarea.focus({ preventScroll: true });
      }
      return;
    }

    if (input.autoSend && input.message?.trim() && dependencies.modelRelayConfigured()) {
      await conversationCommands.sendProjectMessage(
        input.message.trim(),
        undefined,
        undefined,
        input.focus,
      );
      dependencies.setActiveStudioFocus?.(undefined);
      return;
    }
    const textarea = windowState.refs.agentPanelElement?.querySelector<HTMLTextAreaElement>(
      'textarea[name="message"]:not(:disabled)',
    );
    if (textarea) {
      if (input.message?.trim() && !textarea.value.trim()) {
        textarea.value = input.message.trim();
        textarea.dispatchEvent(new Event("input", { bubbles: true }));
      }
      textarea.focus({ preventScroll: true });
    }
  }

  async function askFromHome(message: string) {
    const projectID = dependencies.selectedProjectID();
    if (!projectID || !message.trim()) return;
    dependencies.setChatThreadTicketID(undefined);
    await openOrchestrator(true);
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

  const documentWindowModel = {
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
    runtimeSplit: windowState.runtimeSplit,
    setRuntimeSplit: windowState.setRuntimeSplit,
    ticketArtifactMode: windowState.ticketArtifactMode,
    setTicketArtifactMode: windowState.setTicketArtifactMode,
    ticketChatOpen: windowState.ticketChatOpen,
    setTicketChatOpen: windowState.setTicketChatOpen,
    secondaryPane: windowState.secondaryPane,
    setSecondaryPane: windowState.setSecondaryPane,
    panesSwapped: windowState.panesSwapped,
    setPanesSwapped: windowState.setPanesSwapped,
    swapPanes: windowState.swapPanes,
    narrowSplitPane: windowState.narrowSplitPane,
    setNarrowSplitPane: windowState.setNarrowSplitPane,
    openBoard: openHome,
    openOrchestrator: (
      beside = true,
      options?: { toggle?: boolean; full?: boolean; companion?: SplitPaneSlot | null },
    ) => openOrchestrator(beside, options),
    openAgentsSpace: (
      beside = false,
      companion?: SplitPaneSlot | null,
      target?: { kind: "agent" | "workflow"; id: string },
    ) => openAgentsSpace(beside, companion, target),
    agentsInitialTarget,
    openSystemSpace: (
      beside = false,
      companion?: SplitPaneSlot | null,
      initialTab?: "topology" | "releases" | "signals" | "targets",
    ) => openSystemSpace(beside, companion, initialTab),
    systemInitialTab,
    planAgentWithOrchestrator: (input: { title?: string | undefined; prompt: string }) =>
      planAgentInTicketThread(input),
    openStudioOrchestrator,
    setActiveStudioFocus: (focus: StudioFocus | undefined) =>
      dependencies.setActiveStudioFocus?.(focus),
    openWikiSpace: (beside = false, companion?: SplitPaneSlot | null) =>
      openWikiSpace(beside, companion),
    openIDESpace: (beside = false, companion?: SplitPaneSlot | null) =>
      openPersonalIDE(beside, companion),
    openPreviewSpace: (beside = false, companion?: SplitPaneSlot | null) =>
      openLiveApp(beside, companion),
    openSettings: workspaceActions.openSettings,
    openTicketBeside,
    closeTicketArtifact,
    openTicketPreview,
    openTicketIDE,
    previewTargets: agentState.previewTargets,
    workspaceVisible: windowState.workspaceVisible,
    workspaceTabs: workspaces.tabs,
    activeWorkspaceTab: windowState.activeWorkspaceTab,
    shareableURL: urlSync.shareableURL,
    closeWorkspaceTab: workspaceActions.closeWorkspaceTab,
    inbox: inboxState.inbox,
    startInboxItem: inboxState.startInboxItem,
    epicProposals: dependencies.epicProposals,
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
    detail: dependencies.detail,
    inboxFeedbackID: inboxState.inboxFeedbackID,
    ticketDrafts: dependencies.ticketDrafts,
    confirmRequirements: ticketCommands.confirmRequirements,
    ticketClarificationAction: presentation.ticketClarificationAction,
    selectedChange: presentation.selectedChange,
    delivery: dependencies.delivery,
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
    modelRelayConfigured: dependencies.modelRelayConfigured,
    agent: agentState.agent,
    resumeCoding: codingCommands.resumeCoding,
    stopAgent: codingCommands.stopAgent,
    ideTargets: agentState.ideTargets,
    openIDETarget: runtimeNavigation.openIDETarget,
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
    knowledgePageList,
    selectedKnowledgePage,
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
    zero,
    commitZeroMutation,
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
    attempts: dependencies.attempts,
    appPreviews: dependencies.appPreviews,
    changes: dependencies.changes,
    deliveryBlockFor: agentState.deliveryBlockFor,
    projectMenuOpen: windowState.projectMenuOpen,
    ideNavigation: dependencies.ideNavigation,
    setIDENavigation: dependencies.setIDENavigation,
    setError: dependencies.setError,
    openDevelopmentPreview: runtimeNavigation.openDevelopmentPreview,
  };

  const assistantPanelModel = {
    agentOpen: windowState.agentOpen,
    get agentPanelElement() {
      return windowState.refs.agentPanelElement;
    },
    set agentPanelElement(value) {
      windowState.refs.agentPanelElement = value;
    },
    nextInboxItem: inboxState.nextInboxItem,
    preparingImplementation: presentation.preparingImplementation,
    detail: dependencies.detail,
    collapseTicketChat: () => {
      if (windowState.narrowViewport()) windowState.setNarrowSplitPane("primary");
      else {
        windowState.setTicketChatOpen(false);
        if (windowState.secondaryPane() === "chat") windowState.setSecondaryPane(null);
      }
    },
    openTicketThread: (ticketID: string) => void openTicketThread(ticketID),
    returnToOrchestrator: () => void returnToOrchestrator(),
    needsYouItems,
    changes: dependencies.changes,
    threadChange: presentation.threadChange,
    completedReceipts: dependencies.completedReceipts,
    recordCompletedReceipt: dependencies.recordCompletedReceipt,
    openInboxItem: openInboxFromHome,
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
    epicProposals: dependencies.epicProposals,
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
    modelRelayConfigured: dependencies.modelRelayConfigured,
    blockersFor: board.blockersFor,
    selectedTicketID: dependencies.selectedTicketID,
    sendConversationMessage: conversationCommands.sendConversationMessage,
    sendProjectMessage: (text: string, studioFocus?: StudioFocus) =>
      conversationCommands.sendProjectMessage(text, undefined, undefined, studioFocus),
    assistantSpace: () => dependencies.assistantSpace?.() ?? "project",
    switchAssistantSpace: (nextSpace: NonTicketConversationSpace) => {
      dependencies.setChatThreadTicketID(undefined);
      dependencies.setAssistantSpace?.(nextSpace);
      if (nextSpace === "project") dependencies.setActiveStudioFocus?.(undefined);
      const projectID = dependencies.selectedProjectID();
      if (projectID) void reads.refreshConversation(projectID, undefined).catch(() => undefined);
    },
    activeStudioFocus: () => dependencies.activeStudioFocus?.(),
    clearStudioFocus: () => dependencies.setActiveStudioFocus?.(undefined),
    studioWorkspaceID: () => dependencies.studioWorkspaceID?.(),
    studioQueuedPrompt: () => dependencies.studioQueuedPrompt?.(),
    consumeStudioQueuedPrompt: () => dependencies.setStudioQueuedPrompt?.(undefined),
    openBoard: workspaceActions.openBoard,
    conversationPlaceholder: presentation.conversationPlaceholder,
  };

  const projectBoardModel = {
    workspaceVisible: windowState.workspaceVisible,
    selectedProject: board.selectedProject,
    selectedProjectID: dependencies.selectedProjectID,
    projectsLoading: () => {
      const destination = navigation?.location();
      return (
        planning.projects.completeness() !== "complete" ||
        urlSync.desktopNavigation.pending() ||
        Boolean(destination && "projectID" in destination && destination.projectID)
      );
    },
    setProjectMenuOpen: windowState.setProjectMenuOpen,
    historyTickets: board.historyTickets,
    boardHasMore: board.boardHasMore,
    ticketLimit: planning.ticketLimit,
    boardHistoryOpen: dependencies.boardHistoryOpen,
    setBoardHistoryOpen: dependencies.setBoardHistoryOpen,
    history: planning.history,
    historyLimit: planning.historyLimit,
    boardPageLoading: board.boardPageLoading,
    setHistoryLimit: planning.setHistoryLimit,
    setTicketLimit: planning.setTicketLimit,
    boardPageLabel: board.boardPageLabel,
    boardStatus: board.boardStatus,
    selectTicket: workspaceActions.selectTicket,
    openTicketBeside,
    openTicketThread: (ticketID: string) => void openTicketThread(ticketID),
    changes: dependencies.changes,
    trashTicket: async (ticket: Ticket) => {
      await ticketCommands.ticketTrashCommand(ticket.id, "trash");
    },
    needsYouItems,
    openInboxItem: openInboxFromHome,
    askFromHome,
    chatOpen,
    openOrchestrator: () => void openOrchestrator(true),
    pending: dependencies.pending,
    openTicketDraft: projectCommands.openTicketDraft,
    openWorkspaceTab: workspaceActions.openWorkspaceTab,
    activeMenu: windowState.activeMenu,
    setActiveMenu: windowState.setActiveMenu,
    canManageProject: dependencies.canManageProject,
    backgroundSaves: windowState.backgroundSaves,
    backgroundChoices: windowState.backgroundChoices,
    backgroundPickerExpanded: windowState.backgroundPickerExpanded,
    desktopBackgroundKey: windowState.desktopBackgroundKey,
    chooseDesktopBackground: windowState.chooseDesktopBackground,
    setBackgroundPickerExpanded: windowState.setBackgroundPickerExpanded,
    scopedTickets: board.scopedTickets,
    epicList: board.epicList,
    lane: board.lane,
    selectedTicketID: dependencies.selectedTicketID,
    blockersFor: board.blockersFor,
    selectedEpicID: planning.selectedEpicID,
    setSelectedEpicID: planning.setSelectedEpicID,
    saveEpic: projectCommands.saveEpic,
    tickets: planning.tickets,
  };

  const topDockModel = {
    bootstrap,
    userProfile: dependencies.userProfile,
    space: windowState.desktopSpace,
    activeSlots,
    orchestratorActive: chatOpen,
    needsYouCount: () => needsYouItems().length,
    runningBuildCount,
    settingsAlertCount,
    selectedProject: board.selectedProject,
    selectedProjectID: dependencies.selectedProjectID,
    projects: () => planning.projects.data() ?? [],
    filteredProjects: board.filteredProjects,
    projectSearchQuery: dependencies.projectSearchQuery,
    setProjectSearchQuery: dependencies.setProjectSearchQuery,
    setPreloadProjectID: planning.setPreloadProjectID,
    selectProject: workspaceActions.selectProject,
    openCreateProject: () => {
      dependencies.setError("");
      void projectSetup?.open();
    },
    canCreateProject: () => Boolean(bootstrap.session.systemManager && projectSetup),
    canDevelopProject: dependencies.canDevelopProject,
    hasLiveApp: () => Boolean(mainPreviewTarget()),
    activeMenu: windowState.activeMenu,
    toggleMenu: windowState.toggleMenu,
    closeMenus: windowState.closeMenus,
    openTicketPills,
    openHome,
    openOrchestrator: (beside = true) => void openOrchestrator(beside, { toggle: true }),
    openAgents: (beside = false) => openAgentsSpace(beside),
    openSystem: (beside = false) => openSystemSpace(beside),
    openWiki: (beside = false) => void openWikiSpace(beside),
    openIDE: (beside = false) => void openPersonalIDE(beside),
    openPreview: (beside = false) => void openLiveApp(beside),
    openTicketPill: (ticketID: string, beside = false) => {
      if (beside) openTicketBeside(ticketID);
      else workspaceActions.selectTicket(ticketID, false, true, true, "document");
    },
    closeTicketPill: (ticketID: string) => {
      const tab = workspaces.tabs().find((t) => t.view === "ticket" && t.ticketID === ticketID);
      if (tab) workspaceActions.closeWorkspaceTab(tab.id);
    },
    openSettings: workspaceActions.openSettings,
    canManageProject: dependencies.canManageProject,
    backgroundSaves: windowState.backgroundSaves,
    desktopBackgroundKey: windowState.desktopBackgroundKey,
    chooseDesktopBackground: windowState.chooseDesktopBackground,
    setError: dependencies.setError,
  };

  return {
    documentWindowModel,
    assistantPanelModel,
    projectBoardModel,
    topDockModel,
  };
}

export type KabiroViewModels = ReturnType<typeof createKabiroViewModels>;
export type DocumentWindowModel = KabiroViewModels["documentWindowModel"];
export type AssistantPanelModel = KabiroViewModels["assistantPanelModel"];
export type ProjectBoardModel = KabiroViewModels["projectBoardModel"];
export type TopDockModel = KabiroViewModels["topDockModel"];
