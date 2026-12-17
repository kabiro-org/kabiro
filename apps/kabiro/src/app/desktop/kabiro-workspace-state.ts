import type { Accessor, Setter, SourceAccessor } from "solid-js";
import { createSignal, createStore, flush, onCleanup, onSettled, untrack } from "solid-js";
import type { EpicProposal, NonTicketConversationSpace } from "#domain/conversation";
import type { createConversationSelection } from "../../agents/orchestrator/selection";
import type {
  Change,
  PersonalTicketDraft,
  RequirementProposal,
  RequirementRevision,
  TechnicalDesignRevision,
  Ticket,
  TicketDocumentRevision,
  TicketDraft,
} from "../../coding/change/contracts";
import type { DeliveryView } from "../../coding/delivery/contracts";
import type { AppPreview, RuntimeAttempt } from "../../coding/runtime/contracts";
import type { ActivityNavigationRequest } from "../../coding/workspace/ide-messages";
import type { createWorkspaceState } from "../../coding/workspace/state";
import { createInboxClient, revealInboxSource } from "../../planning/inbox/client";
import {
  type InboxItem,
  type InboxQueue,
  initialInboxPosition,
  nextInboxQueueItem,
} from "../../planning/inbox/contracts";
import { createKnowledgeState } from "../../planning/knowledge/state";
import type { ProjectSummary } from "../../planning/projects/contracts";
import type { createProjectPlanning } from "../../planning/projects/planning";
import type { Session } from "../../platform/access/contracts";
import { takeSettingsReturn } from "../../platform/access/settings-return";
import type { createProjectSetupInteraction } from "../../platform/setup/panel";
import { plainErrorMessage } from "../../shared/command-error";
import type { WorkspaceTab } from "../../shared/workspace-tabs";
import type { Bootstrap } from "../bootstrap/contracts";
import { t } from "../i18n/client";
import { createDesktopNavigation, unavailableLink } from "../navigation/desktop";
import type { KabiroDestination, KabiroLocation } from "../navigation/location";
import type { KabiroNavigation } from "../navigation/router";
import type { LiveQuery } from "../realtime/reads";
import type { createAssistantPresentation } from "./assistant-presentation";
import type { createBoardProjection } from "./board-projection";
import type { createConversationState } from "./conversation-state";
import type { ChatTarget } from "./desktop-space-state";
import type { createKabiroStudioState } from "./kabiro";
import type { createKabiroAgentState, ImplementationPreparation } from "./kabiro-agent-state";
import {
  type createKabiroWindowState,
  createKabiroWorkspaceActions,
  type DesktopLifecycleGuard,
} from "./kabiro-window-state";
import type { PendingInterviewAnswerState } from "./kabiro-workspace-commands";
import { createDesktopReads, type createPrimaryDesktopQueries } from "./reads";

export type KabiroDesktopProps = Pick<Bootstrap, "modelRelayConfigured" | "forgeOrigins"> & {
  session: Session;
};
export type DesktopProject = ProjectSummary;
export interface TicketDetail {
  ticket: Ticket;
  revisions: RequirementRevision[];
  documentRevisions: TicketDocumentRevision[];
  proposal?: RequirementProposal | null;
  origin: { id: string; title: string } | null;
  followUps: Array<{ id: string; title: string }>;
  technicalDesigns?: TechnicalDesignRevision[] | undefined;
  technicalDesignPresent?: boolean | undefined;
  technicalPlanningPending?: boolean | undefined;
}
export type ReadTicketDetail = (
  ticketID?: string,
  followInFlight?: boolean,
) => Promise<TicketDetail | undefined>;
export type DesktopMutation = <T>(
  operation: () => Promise<T>,
  contextIsCurrent?: () => boolean,
  key?: string,
) => Promise<{ ok: true; value: Awaited<T> } | { ok: false; value?: never }>;

export interface DesktopWorkspaceStore {
  selectedProjectID: string | undefined;
  selectedTicketID: string | undefined;
  chatTarget: ChatTarget;
  chatHistory: ChatTarget[];
  crossProjectReturn:
    | { readonly projectID: string; readonly projectName: string; readonly target: ChatTarget }
    | undefined;
  epicProposals: Record<string, EpicProposal>;
  ideNavigation: ActivityNavigationRequest | undefined;
  pendingInterviewAnswer: PendingInterviewAnswerState | undefined;
  syncError: string;
  projectSearchQuery: string;
  boardHistoryOpen: boolean;
  correctionTarget: string | undefined;
  implementationPreparation: ImplementationPreparation | undefined;
}

export const createDesktopWorkspaceStore = (initialLocation: KabiroLocation | undefined) =>
  createStore<DesktopWorkspaceStore>({
    selectedProjectID:
      initialLocation && "projectID" in initialLocation ? initialLocation.projectID : undefined,
    selectedTicketID: initialLocation?.view === "ticket" ? initialLocation.ticketID : undefined,
    chatTarget: { kind: "orchestrator" },
    chatHistory: [],
    crossProjectReturn: undefined,
    epicProposals: {},
    ideNavigation: undefined,
    pendingInterviewAnswer: undefined,
    syncError: "",
    projectSearchQuery: "",
    boardHistoryOpen: false,
    correctionTarget: undefined,
    implementationPreparation: undefined,
  });

type PrimaryDesktopQueries = ReturnType<typeof createPrimaryDesktopQueries>;

export function createKabiroWorkspaceSignals(
  [state, setState]: ReturnType<typeof createDesktopWorkspaceStore>,
  queries: PrimaryDesktopQueries,
  hooks?: {
    onProjectChange?: (projectID: string | undefined) => void;
    onChatTargetChange?: () => void;
  },
) {
  const write =
    <K extends keyof DesktopWorkspaceStore>(
      key: K,
      onChange?: (next: DesktopWorkspaceStore[K]) => void,
    ) =>
    (
      next:
        | DesktopWorkspaceStore[K]
        | ((prev: DesktopWorkspaceStore[K]) => DesktopWorkspaceStore[K]),
    ) => {
      const prev = untrack(() => state[key]);
      const value =
        typeof next === "function"
          ? (next as (prev: DesktopWorkspaceStore[K]) => DesktopWorkspaceStore[K])(prev)
          : next;
      setState((s) => {
        s[key] = value;
      });
      if (!Object.is(prev, value)) onChange?.(value);
      return value;
    };

  return {
    state,
    setState,
    selectedProjectID: () => state.selectedProjectID,
    setSelectedProjectID: write("selectedProjectID", hooks?.onProjectChange),
    selectedTicketID: () => state.selectedTicketID,
    setSelectedTicketID: write("selectedTicketID"),
    chatTarget: () => state.chatTarget,
    setChatTarget: write("chatTarget", hooks?.onChatTargetChange),
    chatHistory: () => state.chatHistory,
    setChatHistory: write("chatHistory"),
    crossProjectReturn: () => state.crossProjectReturn,
    setCrossProjectReturn: write("crossProjectReturn"),
    epicProposals: () => state.epicProposals,
    setEpicProposals: write("epicProposals"),
    clarificationOrigins: new Map<string, string | undefined>(),
    assistantTicketID: () =>
      state.chatTarget.kind === "ticket" ? state.chatTarget.ticketID : undefined,
    assistantSpace: (): NonTicketConversationSpace =>
      state.chatTarget.kind === "coding" &&
      (state.chatTarget.space === "system" || state.chatTarget.space === "agents")
        ? state.chatTarget.space
        : "project",
    ideNavigation: () => state.ideNavigation,
    setIDENavigation: write("ideNavigation"),
    pendingInterviewAnswer: () => state.pendingInterviewAnswer,
    setPendingInterviewAnswer: write("pendingInterviewAnswer"),
    detail: (): TicketDetail | undefined => queries.ticketDetailQuery.data(),
    setDetail: (next: TicketDetail | undefined) => queries.ticketDetailQuery.mutate(next),
    changes: (): Change[] => queries.lifecycleQuery.data()?.changes ?? [],
    attempts: (): RuntimeAttempt[] => queries.lifecycleQuery.data()?.attempts ?? [],
    appPreviews: (): AppPreview[] => queries.lifecycleQuery.data()?.previews ?? [],
    lifecycleProjectID: (): string | undefined =>
      queries.lifecycleQuery.data() ? state.selectedProjectID : undefined,
    delivery: (): DeliveryView | undefined => queries.deliveryQuery.data(),
    setDelivery: (next: DeliveryView | undefined) => queries.deliveryQuery.mutate(next),
    syncError: () => state.syncError,
    setSyncError: write("syncError"),
    ticketDrafts: new Map<string, TicketDraft>(),
    personalDrafts: new Map<string, PersonalTicketDraft>(),
    projectSearchQuery: () => state.projectSearchQuery,
    setProjectSearchQuery: write("projectSearchQuery"),
    boardHistoryOpen: () => state.boardHistoryOpen,
    setBoardHistoryOpen: write("boardHistoryOpen"),
    correctionTarget: () => state.correctionTarget,
    setCorrectionTarget: write("correctionTarget"),
    implementationPreparation: () => state.implementationPreparation,
    setImplementationPreparation: write("implementationPreparation"),
  };
}

export function createKabiroProjectPermissions(
  systemManager: () => boolean,
  memberships: ReturnType<typeof createProjectPlanning>["memberships"],
  selectedProjectID: Accessor<string | undefined>,
) {
  const has = (
    projectID: string | undefined,
    pred: (m: { projectId: string; role: string; manageProject: boolean }) => boolean,
  ) =>
    systemManager() ||
    Boolean(projectID && memberships.data()?.some((m) => m.projectId === projectID && pred(m)));
  return {
    canManageProject: () => has(selectedProjectID(), (m) => m.manageProject),
    canDevelopProject: () => has(selectedProjectID(), (m) => m.role === "developer"),
    canManageSettingsProject: (projectID: string | undefined) =>
      has(projectID, (m) => m.manageProject),
  };
}

export interface DesktopCore {
  readonly userID: string;
  readonly systemManager: boolean;
  readonly navigation: KabiroNavigation | undefined;
  readonly planning: ReturnType<typeof createProjectPlanning>;
  readonly workspaces: ReturnType<typeof createWorkspaceState>;
  readonly signals: ReturnType<typeof createKabiroWorkspaceSignals>;
  readonly lifecycleQuery: PrimaryDesktopQueries["lifecycleQuery"];
  readonly ticketDetailQuery: LiveQuery<TicketDetail, { projectId: string; ticketId: string }>;
  readonly deliveryQuery: PrimaryDesktopQueries["deliveryQuery"];
  readonly permissions: ReturnType<typeof createKabiroProjectPermissions>;
  readonly board: ReturnType<typeof createBoardProjection>;
  readonly windowState: ReturnType<typeof createKabiroWindowState>;
  readonly studio: ReturnType<typeof createKabiroStudioState>;
  readonly conversationSelection: ReturnType<typeof createConversationSelection>;
  readonly conversationState: ReturnType<typeof createConversationState>;
  readonly projectSetup: ReturnType<typeof createProjectSetupInteraction> | undefined;
  readonly setupVisible: () => boolean;
  readonly lifecycle: DesktopLifecycleGuard;
  readonly error: SourceAccessor<string>;
  readonly setError: Setter<string>;
  readonly pending: () => boolean;
  readonly mutate: DesktopMutation;
  readonly assistantContextLoading: () => boolean;
  readonly assistantPending: () => boolean;
}

const inboxSourceSelector = (item: InboxItem): string =>
  item.target === "inputs"
    ? `#input-event-${item.targetId}`
    : item.target === "coding" && item.targetId
      ? `#coding-message-${CSS.escape(item.targetId)}`
      : item.target === "conversation" && item.targetId
        ? `#conversation-entry-${item.targetId}`
        : ".agent-panel";

const URL_BACKED_VIEWS = new Set(["ticket", "agents", "system", "knowledge", "settings", "inbox"]);

export function createKabiroWorkspaceControllers(
  core: DesktopCore,
  agentState: ReturnType<typeof createKabiroAgentState>,
  presentation: ReturnType<typeof createAssistantPresentation>,
  navToasts?: {
    onPending?: (pending: boolean) => void;
    onFailure?: (message: string, retry: () => void) => void;
  },
) {
  const {
    userID,
    systemManager,
    navigation,
    planning,
    workspaces,
    signals,
    windowState,
    projectSetup,
    conversationSelection,
    conversationState,
    setError,
  } = core;

  const inbox = createInboxClient();
  const [inboxStore, setInboxStore] = createStore<{
    position: ReturnType<typeof initialInboxPosition>;
    restoreKey: number;
    queue: InboxQueue | undefined;
    sourceOpening: boolean;
    feedbackID: string | undefined;
  }>({
    position: initialInboxPosition(),
    restoreKey: 0,
    queue: undefined,
    sourceOpening: false,
    feedbackID: undefined,
  });
  const patchInbox = (patch: Partial<typeof inboxStore>) =>
    setInboxStore((s) => void Object.assign(s, patch));
  let inboxNavigation: AbortController | undefined;
  onCleanup(() => inboxNavigation?.abort());

  const clearInboxNavigation = (resetQueue = true) => {
    inboxNavigation?.abort();
    if (resetQueue) patchInbox({ queue: undefined, sourceOpening: false });
  };

  let restoredLocation = false;
  let desktopNavigation: ReturnType<typeof createDesktopNavigation>;
  const publishLocation = (destination: KabiroDestination, replace = false) => {
    restoredLocation = true;
    desktopNavigation.publish(destination, replace);
  };
  const workspaceLocation = (tab?: WorkspaceTab): KabiroDestination => {
    const pid = signals.selectedProjectID();
    if (tab?.view === "inbox") return { view: "inbox" };
    if (tab?.view === "settings")
      return {
        view: "settings",
        ...(tab.settingsProject ? { projectID: tab.settingsProject.id } : {}),
      };
    if (pid && tab?.view === "ticket" && tab.ticketID)
      return { view: "ticket", projectID: pid, ticketID: tab.ticketID };
    if (pid && (tab?.view === "agents" || tab?.view === "system"))
      return { view: tab.view, projectID: pid };
    if (pid && tab?.view === "knowledge") {
      const pageID = knowledge.selectedPageID();
      return { view: "knowledge", projectID: pid, ...(pageID ? { pageID } : {}) };
    }
    return pid ? { view: "project", projectID: pid } : { view: "home" };
  };
  const publishWorkspaceLocation = (tab?: WorkspaceTab) => publishLocation(workspaceLocation(tab));

  const knowledge = createKnowledgeState({
    userId: () => userID,
    projectID: signals.selectedProjectID,
    canDevelop: core.permissions.canDevelopProject,
    tabs: () => {
      const tab = windowState.activeWorkspaceTab();
      return tab && windowState.hasPane("document") ? [tab] : [];
    },
    openTab: (tab, publish) => workspaceActions.openWorkspaceTab(tab, publish),
    mutate: core.mutate,
    onError: setError,
  });

  const reads = createDesktopReads({
    core,
    agentState,
    presentation,
    refreshKnowledge: knowledge.refresh,
  });
  const workspaceActions = createKabiroWorkspaceActions({
    core,
    agentState,
    resetKnowledge: knowledge.reset,
    clearInboxNavigation,
    setInboxFeedbackID: (feedbackID) => patchInbox({ feedbackID }),
    refreshTicketDetail: reads.refreshTicketDetail,
    refreshConversation: reads.refreshConversation,
    publishWorkspaceLocation,
    publishLocation,
  });

  const returnToInbox = (publish = true) => {
    clearInboxNavigation(true);
    patchInbox({ restoreKey: inboxStore.restoreKey + 1 });
    if (windowState.narrowViewport()) windowState.closeChat();
    workspaceActions.openWorkspaceTab(
      { id: "inbox", view: "inbox", label: t("common.inbox") },
      publish,
    );
  };

  function routeInboxTarget(item: InboxItem, convTarget: boolean) {
    if (item.target === "inputs") {
      workspaceActions.openWorkspaceTab({
        id: `inbox-inputs:${item.projectId}:${item.targetId}`,
        view: "settings",
        label: t("desktop.inputs"),
        settingsProject: { id: item.projectId, name: item.projectName },
        settingsSelection: { scope: "project", category: "monitoring" },
      });
    } else if (item.ticketId && !convTarget)
      workspaceActions.selectTicket(item.ticketId, true, true, true);
    else if (!item.ticketId) {
      workspaceActions.openBoard();
      windowState.dockChat();
    }
    if (!convTarget) return;
    signals.setChatTarget(
      item.ticketId ? { kind: "ticket", ticketID: item.ticketId } : { kind: "orchestrator" },
    );
    conversationSelection.setSelections((prev) => ({
      ...prev,
      [`${item.projectId}:${item.ticketId ?? "none"}`]: item.contextId ?? "original",
    }));
    windowState.dockChat();
  }

  async function revealOpenedInboxItem(item: InboxItem, convTarget: boolean, signal: AbortSignal) {
    routeInboxTarget(item, convTarget);
    flush();
    if (signal.aborted || signals.selectedProjectID() !== item.projectId) return;
    if (convTarget) await reads.refreshConversation(item.projectId, item.ticketId ?? undefined);
    else if (item.target === "review") patchInbox({ feedbackID: item.targetId ?? undefined });
    if (item.ticketId && item.target !== "inputs") await reads.refreshTicketDetail(item.ticketId);
    if (signal.aborted) return;
    windowState.setWorkspaceFocusTarget(undefined);
    flush();
    if (signal.aborted) return;
    await revealInboxSource(inboxSourceSelector(item), signal);
    if (item.unread) await inbox.mark(item, "read");
  }

  async function openInboxItem(item: InboxItem) {
    inboxNavigation?.abort();
    const convTarget = item.target === "conversation" || item.target === "coding";
    if (windowState.narrowViewport() && !convTarget) windowState.closeChat();
    if (signals.selectedProjectID() !== item.projectId) {
      workspaceActions.selectProject(item.projectId, true, false);
      const switching = new AbortController();
      inboxNavigation = switching;
      flush();
      if (switching.signal.aborted || signals.selectedProjectID() !== item.projectId) return;
    }
    const nav = new AbortController();
    inboxNavigation = nav;
    try {
      await revealOpenedInboxItem(item, convTarget, nav.signal);
    } catch (cause) {
      if (!nav.signal.aborted)
        setError(
          cause instanceof Error
            ? plainErrorMessage(cause.message)
            : t("desktop.errInboxSourceCouldNotOpen"),
        );
    }
  }

  async function startInboxItem(item: InboxItem, ids?: readonly string[]) {
    if (inboxStore.sourceOpening) return;
    const prev = inboxStore.queue;
    const queue: InboxQueue = {
      ids: ids ?? prev?.ids ?? [item.id],
      current: item,
      section: ids ? inboxStore.position.section : (prev?.section ?? inboxStore.position.section),
      project: ids ? inboxStore.position.project : (prev?.project ?? inboxStore.position.project),
    };
    patchInbox({
      queue,
      sourceOpening: true,
      position: { ...inboxStore.position, selectedId: item.id, index: queue.ids.indexOf(item.id) },
    });
    try {
      await openInboxItem(item);
    } finally {
      if (inboxStore.queue === queue) patchInbox({ sourceOpening: false });
    }
  }

  const inboxState = {
    inbox,
    inboxPosition: () => inboxStore.position,
    setInboxPosition: (
      next:
        | ReturnType<typeof initialInboxPosition>
        | ((
            prev: ReturnType<typeof initialInboxPosition>,
          ) => ReturnType<typeof initialInboxPosition>),
    ) => patchInbox({ position: typeof next === "function" ? next(inboxStore.position) : next }),
    inboxRestoreKey: () => inboxStore.restoreKey,
    inboxFeedbackID: () => inboxStore.feedbackID,
    setInboxFeedbackID: (feedbackID: string | undefined) => patchInbox({ feedbackID }),
    clearNavigation: clearInboxNavigation,
    returnToInbox,
    nextInboxItem: () =>
      inboxStore.queue
        ? nextInboxQueueItem(inboxStore.queue, inbox.view()?.items ?? [])
        : undefined,
    startInboxItem,
  };

  const securityReturn = takeSettingsReturn(userID);
  const [securityReturnRestored, setSecurityReturnRestored] = createSignal(false);
  let selectionClearedByRemoval = false;
  const tryRestoreSecurityReturn = (list: readonly ProjectSummary[]) => {
    if (!securityReturn || untrack(securityReturnRestored)) return false;
    setSecurityReturnRestored(true);
    const project = securityReturn.project && list.find((c) => c.id === securityReturn.project?.id);
    if (
      (securityReturn.project && !project) ||
      (securityReturn.scope === "system" && !systemManager)
    )
      return false;
    signals.setSelectedProjectID(project?.id);
    workspaceActions.openWorkspaceTab({
      id: `settings:${project?.id ?? "kabiro"}`,
      view: "settings",
      label: t("common.settings"),
      ...(project ? { settingsProject: { id: project.id, name: project.name } } : {}),
      settingsSelection: { scope: securityReturn.scope, category: securityReturn.category },
    });
    return true;
  };
  onSettled(() =>
    planning.projectsQuery.subscribe(
      (snapshot) => {
        const list = snapshot.projects;
        const selected = untrack(signals.selectedProjectID);
        if (selected && !list.some((p) => p.id === selected)) {
          selectionClearedByRemoval = true;
          conversationState.invalidate();
          signals.setSelectedProjectID(undefined);
          signals.setSelectedTicketID(undefined);
          signals.setSyncError("");
          conversationState.replace(undefined);
          agentState.resetAgentView();
          const view = untrack(windowState.workspaceView);
          if (view !== "settings" && view !== "inbox") windowState.setWorkspaceVisible(false);
        } else if (selected) selectionClearedByRemoval = false;
        if (tryRestoreSecurityReturn(list)) return;
        const home = untrack(() => !navigation || navigation.location().view === "home");
        const kabiroTabs = untrack(() => Boolean(workspaces.states()["kabiro"]?.tabs.length));
        if (home && !selected && !selectionClearedByRemoval && !kabiroTabs && list[0])
          signals.setSelectedProjectID(list[0].id);
      },
      { replayStale: true },
    ),
  );

  const showNavFailureToast = (message: string) =>
    navToasts?.onFailure?.(message, () => desktopNavigation.retry());

  async function applyTicketDestination(
    dest: Extract<KabiroLocation, { view: "ticket" }>,
    current: () => boolean,
  ) {
    const alreadyActive =
      signals.selectedTicketID() === dest.ticketID &&
      windowState.workspaceVisible() &&
      windowState.workspaceView() === "ticket";
    if (alreadyActive && signals.detail()?.ticket.id === dest.ticketID) return;
    if (!alreadyActive) workspaceActions.selectTicket(dest.ticketID, false, false, false);
    flush();
    if (!current()) return;
    const existing = signals.detail();
    const detailPromise =
      existing?.ticket.id === dest.ticketID && existing.ticket.projectId === dest.projectID
        ? Promise.resolve(existing)
        : reads.refreshTicketDetail(dest.ticketID, true).catch((cause) => {
            if (current()) workspaceActions.discardUnavailableTicket(dest.ticketID);
            throw cause;
          });
    const [loaded] = await Promise.all([
      detailPromise,
      reads.refreshConversation(dest.projectID, dest.ticketID),
    ]);
    if (!current()) return;
    if (!loaded) {
      workspaceActions.discardUnavailableTicket(dest.ticketID);
      throw new Error(unavailableLink);
    }
    workspaces.update({
      id: `ticket:${dest.ticketID}`,
      view: "ticket",
      label: loaded.ticket.title,
      ticketID: dest.ticketID,
    });
  }

  const isDestinationActive = (tab: WorkspaceTab | undefined, dest: KabiroDestination): boolean => {
    if (!tab) return false;
    if (dest.view === "agents" || dest.view === "system" || dest.view === "inbox")
      return tab.view === dest.view;
    if (dest.view === "settings")
      return tab.view === "settings" && tab.settingsProject?.id === dest.projectID;
    if (dest.view === "knowledge")
      return (
        tab.view === "knowledge" && (!dest.pageID || knowledge.selectedPageID() === dest.pageID)
      );
    return false;
  };

  const openSettingsDestination = (projectID: string | undefined) => {
    const project = projectID
      ? planning.projects.data()?.find((c) => c.id === projectID)
      : undefined;
    workspaceActions.openWorkspaceTab(
      {
        id: `settings:${projectID ?? "kabiro"}`,
        view: "settings",
        label: t("common.settings"),
        ...(project ? { settingsProject: { id: project.id, name: project.name } } : {}),
      },
      false,
    );
  };

  async function applyDestinationView(dest: KabiroDestination, current: () => boolean) {
    const activeTab = windowState.activeWorkspaceTab();
    if (dest.view === "ticket") return applyTicketDestination(dest, current);
    if (isDestinationActive(activeTab, dest)) return;
    if (dest.view === "agents" || dest.view === "system")
      return workspaceActions.openWorkspaceTab(
        {
          id: `${dest.view}:${dest.projectID}`,
          view: dest.view,
          label: t(dest.view === "agents" ? "desktop.agents" : "common.system"),
        },
        false,
      );
    if (dest.view === "knowledge") {
      knowledge.select(dest.pageID);
      knowledge.open(false);
      if (dest.pageID && !untrack(knowledge.page.loading) && !untrack(knowledge.page.data))
        showNavFailureToast(unavailableLink);
      return;
    }
    if (dest.view === "settings") return openSettingsDestination(dest.projectID);
    if (dest.view === "inbox") return returnToInbox(false);
    if (!activeTab || URL_BACKED_VIEWS.has(activeTab.view)) windowState.setWorkspaceVisible(false);
  }

  desktopNavigation = createDesktopNavigation({
    navigation,
    ready: () => {
      if (securityReturn && !securityReturnRestored()) return false;
      if (!planning.projects.loading()) return true;
      const dest = navigation?.location();
      return Boolean(
        dest &&
          "projectID" in dest &&
          dest.projectID &&
          planning.projects.data()?.some((p) => p.id === dest.projectID),
      );
    },
    accessKey: () => {
      const dest = navigation?.location();
      return dest && "projectID" in dest && dest.projectID
        ? String(planning.projects.data()?.some((p) => p.id === dest.projectID))
        : "personal";
    },
    ...(navToasts?.onPending ? { onPendingChange: navToasts.onPending } : {}),
    onFailureChange: showNavFailureToast,
    async apply(dest, current) {
      if (dest.view === "unavailable") throw new Error(unavailableLink);
      const initialRestoration = !restoredLocation;
      if (restoredLocation || !["home", "project"].includes(dest.view)) projectSetup?.show(false);
      restoredLocation = true;
      if ("projectID" in dest && dest.projectID) {
        if (!planning.projects.data()?.some((p) => p.id === dest.projectID))
          throw new Error(unavailableLink);
        if (signals.selectedProjectID() !== dest.projectID) {
          if (initialRestoration) signals.setSelectedProjectID(dest.projectID);
          else workspaceActions.selectProject(dest.projectID, false, false);
          flush();
          if (!current()) return;
        }
      }
      await applyDestinationView(dest, current);
    },
  });

  const publishKnowledgeIfActive = async (run: () => Promise<boolean>) => {
    const pid = signals.selectedProjectID();
    if (
      (await run()) &&
      pid &&
      signals.selectedProjectID() === pid &&
      windowState.workspaceView() === "knowledge"
    )
      publishLocation({ view: "knowledge", projectID: pid });
  };

  onSettled(() => {
    const clearIfIdle = () => {
      if (!untrack(desktopNavigation.failure) && !untrack(() => navigation?.failure()))
        showNavFailureToast("");
    };
    const stopNav = navigation?.onFailureChange?.((f) =>
      f ? showNavFailureToast(f) : clearIfIdle(),
    );
    const stopWiki = knowledge.pageQuery.subscribe(
      (page, scope) => {
        const dest = untrack(() => navigation?.location());
        if (dest?.view === "knowledge" && dest.pageID === scope.pageId)
          if (!page) showNavFailureToast(unavailableLink);
          else clearIfIdle();
      },
      {
        onError: (_cause, scope) => {
          const dest = untrack(() => navigation?.location());
          if (dest?.view === "knowledge" && dest.pageID === scope.pageId)
            showNavFailureToast(unavailableLink);
        },
      },
    );
    return () => {
      stopNav?.();
      stopWiki();
    };
  });

  return {
    workspaceActions,
    knowledge,
    reads,
    inboxState,
    urlSync: {
      desktopNavigation,
      publishLocation,
      publishWorkspaceLocation,
      selectKnowledgePage(pageID: string) {
        const pid = signals.selectedProjectID();
        if (!pid) return;
        publishLocation({ view: "knowledge", projectID: pid, pageID });
        knowledge.select(pageID);
      },
      archiveKnowledgePage: () => publishKnowledgeIfActive(() => knowledge.archive()),
      openDocument: (path: string) => publishKnowledgeIfActive(() => knowledge.openDocument(path)),
    },
  };
}

export type DesktopControllers = ReturnType<typeof createKabiroWorkspaceControllers>;
