import type { Setter, SourceAccessor } from "solid-js";
import { createSignal, flush, onCleanup, untrack } from "solid-js";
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
import type { KabiroLocation } from "../navigation/location";
import type { KabiroNavigation } from "../navigation/router";
import type { PlanningClient } from "../realtime/planning-state";
import { createChangeEffect, type LiveQuery } from "../realtime/reads";
import type { createAssistantPresentation } from "./assistant-presentation";
import type { createBoardProjection } from "./board-projection";
import type { createConversationState } from "./conversation-state";
import type { ChatTarget } from "./desktop-space-state";
import type { createKabiroStudioState } from "./kabiro";
import type { createKabiroAgentState, ImplementationPreparation } from "./kabiro-agent-state";
import type { createKabiroWindowState, DesktopLifecycleGuard } from "./kabiro-window-state";
import { createKabiroWorkspaceActions } from "./kabiro-window-state";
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
export type ReadTicketDetail = (ticketID?: string) => Promise<TicketDetail | undefined>;
export type DesktopMutation = <T>(
  operation: () => Promise<T>,
  contextIsCurrent?: () => boolean,
  key?: string,
) => Promise<{ ok: true; value: Awaited<T> } | { ok: false; value?: never }>;

export interface CrossProjectChatReturn {
  readonly projectID: string;
  readonly projectName: string;
  readonly target: ChatTarget;
}

export function createKabiroWorkspaceSignals(
  initialLocation: KabiroLocation | undefined,
  queries?: {
    lifecycleQuery: ReturnType<typeof createPrimaryDesktopQueries>["lifecycleQuery"];
    ticketDetailQuery: ReturnType<typeof createPrimaryDesktopQueries>["ticketDetailQuery"];
  },
) {
  const initialProjectID =
    initialLocation && "projectID" in initialLocation ? initialLocation.projectID : undefined;
  const initialTicketID = initialLocation?.view === "ticket" ? initialLocation.ticketID : undefined;

  const [selectedProjectID, setSelectedProjectID] = createSignal<string | undefined>(
    initialProjectID,
  );
  const [selectedTicketID, setSelectedTicketID] = createSignal<string | undefined>(initialTicketID);
  const [chatTarget, setChatTarget] = createSignal<ChatTarget>({ kind: "orchestrator" });
  const [chatHistory, setChatHistory] = createSignal<ChatTarget[]>([]);
  const [crossProjectReturn, setCrossProjectReturn] = createSignal<CrossProjectChatReturn>();
  const [epicProposals, setEpicProposals] = createSignal<Record<string, EpicProposal>>({});
  const [ideNavigation, setIDENavigation] = createSignal<ActivityNavigationRequest>();
  const [pendingInterviewAnswer, setPendingInterviewAnswer] =
    createSignal<PendingInterviewAnswerState>();
  const [syncError, setSyncError] = createSignal("");
  const [projectSearchQuery, setProjectSearchQuery] = createSignal("");
  const [boardHistoryOpen, setBoardHistoryOpen] = createSignal(false);
  const [correctionTarget, setCorrectionTarget] = createSignal<string>();
  const [implementationPreparation, setImplementationPreparation] =
    createSignal<ImplementationPreparation>();

  let lifecycleQ = queries?.lifecycleQuery;
  let ticketDetailQ = queries?.ticketDetailQuery;
  let readDelivery: () => DeliveryView | undefined = () => undefined;
  let writeDelivery: (next: DeliveryView | undefined) => void = () => {};

  return {
    bindPrimaryQueries(next: {
      lifecycleQuery: ReturnType<typeof createPrimaryDesktopQueries>["lifecycleQuery"];
      ticketDetailQuery: ReturnType<typeof createPrimaryDesktopQueries>["ticketDetailQuery"];
    }) {
      lifecycleQ = next.lifecycleQuery;
      ticketDetailQ = next.ticketDetailQuery;
    },
    bindDelivery(
      read: () => DeliveryView | undefined,
      write: (next: DeliveryView | undefined) => void,
    ) {
      readDelivery = read;
      writeDelivery = write;
    },
    selectedProjectID,
    setSelectedProjectID,
    selectedTicketID,
    setSelectedTicketID,
    chatTarget,
    setChatTarget,
    chatHistory,
    setChatHistory,
    crossProjectReturn,
    setCrossProjectReturn,
    epicProposals,
    setEpicProposals,
    clarificationOrigins: new Set<string>(),
    assistantTicketID: () => {
      const target = chatTarget();
      return target.kind === "ticket" ? target.ticketID : undefined;
    },
    assistantSpace: (): NonTicketConversationSpace => {
      const target = chatTarget();
      return target.kind === "coding" && (target.space === "system" || target.space === "agents")
        ? target.space
        : "project";
    },
    ideNavigation,
    setIDENavigation,
    pendingInterviewAnswer,
    setPendingInterviewAnswer,
    detail: (): TicketDetail | undefined => ticketDetailQ?.data(),
    setDetail: (next: TicketDetail | undefined) => ticketDetailQ?.mutate(next),
    changes: (): Change[] => lifecycleQ?.data()?.changes ?? [],
    attempts: (): RuntimeAttempt[] => lifecycleQ?.data()?.attempts ?? [],
    appPreviews: (): AppPreview[] => lifecycleQ?.data()?.previews ?? [],
    lifecycleProjectID: (): string | undefined =>
      lifecycleQ?.data() ? selectedProjectID() : undefined,
    delivery: (): DeliveryView | undefined => readDelivery(),
    setDelivery: (next: DeliveryView | undefined) => writeDelivery(next),
    syncError,
    setSyncError,
    ticketDrafts: new Map<string, TicketDraft>(),
    personalDrafts: new Map<string, PersonalTicketDraft>(),
    projectSearchQuery,
    setProjectSearchQuery,
    boardHistoryOpen,
    setBoardHistoryOpen,
    correctionTarget,
    setCorrectionTarget,
    implementationPreparation,
    setImplementationPreparation,
  };
}

export function createKabiroProjectPermissions(
  systemManager: () => boolean,
  memberships: ReturnType<typeof createProjectPlanning>["memberships"],
  selectedProjectID: SourceAccessor<string | undefined>,
) {
  const has = (
    projectID: string | undefined,
    predicate: (member: { projectId: string; role: string; manageProject: boolean }) => boolean,
  ) =>
    systemManager() ||
    Boolean(
      projectID && memberships.data()?.some((m) => m.projectId === projectID && predicate(m)),
    );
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
  readonly planningStore: PlanningClient;
  readonly planning: ReturnType<typeof createProjectPlanning>;
  readonly workspaces: ReturnType<typeof createWorkspaceState>;
  readonly signals: ReturnType<typeof createKabiroWorkspaceSignals>;
  readonly lifecycleQuery: ReturnType<typeof createPrimaryDesktopQueries>["lifecycleQuery"];
  readonly ticketDetailQuery: LiveQuery<TicketDetail, { projectId: string; ticketId: string }>;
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

  // Inbox state
  const inbox = createInboxClient();
  const [inboxPosition, setInboxPosition] = createSignal(initialInboxPosition());
  const [inboxRestoreKey, setInboxRestoreKey] = createSignal(0);
  const [inboxQueue, setInboxQueue] = createSignal<InboxQueue>();
  const [inboxSourceOpening, setInboxSourceOpening] = createSignal(false);
  const [inboxFeedbackID, setInboxFeedbackID] = createSignal<string>();
  let inboxNavigation: AbortController | undefined;
  onCleanup(() => inboxNavigation?.abort());

  function clearInboxNavigation(resetQueue = true) {
    inboxNavigation?.abort();
    if (resetQueue) {
      setInboxQueue(undefined);
      setInboxSourceOpening(false);
    }
  }

  // Forward-declared publishers resolved immediately once desktopNavigation is constructed below.
  let restoredLocation = false;
  let desktopNavigation: ReturnType<typeof createDesktopNavigation>;
  const publishLocation = (
    destination: Exclude<KabiroLocation, { view: "unavailable" }>,
    replace = false,
  ) => {
    restoredLocation = true;
    desktopNavigation.publish(destination, replace);
  };
  const workspaceLocation = (
    tab?: WorkspaceTab,
  ): Exclude<KabiroLocation, { view: "unavailable" }> => {
    const projectID = signals.selectedProjectID();
    if (tab?.view === "inbox") return { view: "inbox" };
    if (tab?.view === "settings")
      return {
        view: "settings",
        ...(tab.settingsProject ? { projectID: tab.settingsProject.id } : {}),
      };
    if (projectID && tab?.view === "ticket" && tab.ticketID)
      return { view: "ticket", projectID, ticketID: tab.ticketID };
    if (projectID && tab?.view === "agents") return { view: "agents", projectID };
    if (projectID && tab?.view === "system") return { view: "system", projectID };
    if (projectID && tab?.view === "knowledge") {
      const pageID = knowledge.selectedPageID();
      return { view: "knowledge", projectID, ...(pageID ? { pageID } : {}) };
    }
    return projectID ? { view: "project", projectID } : { view: "home" };
  };
  const publishWorkspaceLocation = (tab?: WorkspaceTab) => publishLocation(workspaceLocation(tab));

  const knowledge = createKnowledgeState({
    projectID: signals.selectedProjectID,
    canDevelop: core.permissions.canDevelopProject,
    tabs: () => {
      const activeTab = windowState.activeWorkspaceTab();
      return activeTab && windowState.hasPane("document") ? [activeTab] : [];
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
    bindDelivery: signals.bindDelivery,
  });

  const workspaceActions = createKabiroWorkspaceActions({
    core,
    agentState,
    resetKnowledge: knowledge.reset,
    clearInboxNavigation,
    setInboxFeedbackID,
    refreshTicketDetail: reads.refreshTicketDetail,
    refreshConversation: reads.refreshConversation,
    publishWorkspaceLocation,
    publishLocation,
  });

  function returnToInbox(publish = true) {
    clearInboxNavigation(true);
    setInboxRestoreKey((key) => key + 1);
    if (windowState.narrowViewport()) windowState.closeChat();
    workspaceActions.openWorkspaceTab(
      { id: "inbox", view: "inbox", label: t("common.inbox") },
      publish,
    );
  }

  function routeInboxTarget(item: InboxItem, conversationTarget: boolean) {
    if (item.target === "inputs") {
      workspaceActions.openWorkspaceTab({
        id: `inbox-inputs:${item.projectId}:${item.targetId}`,
        view: "settings",
        label: t("desktop.inputs"),
        settingsProject: { id: item.projectId, name: item.projectName },
        settingsSelection: { scope: "project", category: "monitoring" },
      });
    } else if (item.ticketId && !conversationTarget) {
      workspaceActions.selectTicket(item.ticketId, true, true, true);
    } else if (!item.ticketId) {
      workspaceActions.openBoard();
      windowState.dockChat();
    }
    if (!conversationTarget) return;
    signals.setChatTarget(
      item.ticketId ? { kind: "ticket", ticketID: item.ticketId } : { kind: "orchestrator" },
    );
    conversationSelection.setSelections((prev) => ({
      ...prev,
      [`${item.projectId}:${item.ticketId ?? "none"}`]: item.contextId ?? "original",
    }));
    windowState.dockChat();
  }

  async function revealOpenedInboxItem(
    item: InboxItem,
    conversationTarget: boolean,
    signal: AbortSignal,
  ) {
    routeInboxTarget(item, conversationTarget);
    flush();
    if (signal.aborted || signals.selectedProjectID() !== item.projectId) return;
    if (conversationTarget)
      await reads.refreshConversation(item.projectId, item.ticketId ?? undefined);
    else if (item.target === "review") setInboxFeedbackID(item.targetId ?? undefined);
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
    const conversationTarget = item.target === "conversation" || item.target === "coding";
    if (windowState.narrowViewport() && !conversationTarget) windowState.closeChat();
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
      await revealOpenedInboxItem(item, conversationTarget, nav.signal);
    } catch (cause) {
      if (!nav.signal.aborted) {
        setError(
          cause instanceof Error
            ? plainErrorMessage(cause.message)
            : t("desktop.errInboxSourceCouldNotOpen"),
        );
      }
    }
  }

  async function startInboxItem(item: InboxItem, ids?: readonly string[]) {
    if (inboxSourceOpening()) return;
    const previous = inboxQueue();
    const queue: InboxQueue = {
      ids: ids ?? previous?.ids ?? [item.id],
      current: item,
      section: ids ? inboxPosition().section : (previous?.section ?? inboxPosition().section),
      project: ids ? inboxPosition().project : (previous?.project ?? inboxPosition().project),
    };
    setInboxQueue(queue);
    setInboxSourceOpening(true);
    setInboxPosition((pos) => ({ ...pos, selectedId: item.id, index: queue.ids.indexOf(item.id) }));
    try {
      await openInboxItem(item);
    } finally {
      if (inboxQueue() === queue) setInboxSourceOpening(false);
    }
  }

  const inboxState = {
    inbox,
    inboxPosition,
    setInboxPosition,
    inboxRestoreKey,
    inboxFeedbackID,
    setInboxFeedbackID,
    clearNavigation: clearInboxNavigation,
    returnToInbox,
    nextInboxItem: () => {
      const queue = inboxQueue();
      return queue ? nextInboxQueueItem(queue, inbox.view()?.items ?? []) : undefined;
    },
    startInboxItem,
  };

  // URL sync + project list authority reconciliation
  const securityReturn = takeSettingsReturn(userID);
  let securityReturnRestored = false;

  createChangeEffect(
    () => ({
      projectKey:
        planning.projects
          .data()
          ?.map((p) => `${p.id}:${p.name}`)
          .join("\n") ?? "",
      loading: planning.projects.loading(),
      selected: untrack(signals.selectedProjectID),
      home: untrack(() => !navigation || navigation.location().view === "home"),
      kabiroTabs: untrack(() => Boolean(workspaces.states()["kabiro"]?.tabs.length)),
      manager: systemManager,
    }),
    ({ loading, selected, home, kabiroTabs, manager }) => {
      const list = untrack(planning.projects.data);
      if (!loading && selected && !list?.some((p) => p.id === selected)) {
        conversationState.invalidate();
        signals.setSelectedProjectID(undefined);
        signals.setSelectedTicketID(undefined);
        signals.setSyncError("");
        conversationState.replace(undefined);
        agentState.resetAgentView();
        const view = windowState.workspaceView();
        if (view !== "settings" && view !== "inbox") windowState.setWorkspaceVisible(false);
      }
      if (list && securityReturn && !securityReturnRestored) {
        securityReturnRestored = true;
        const project =
          securityReturn.project && list.find((item) => item.id === securityReturn.project?.id);
        if (
          (!securityReturn.project || project) &&
          (securityReturn.scope !== "system" || manager)
        ) {
          signals.setSelectedProjectID(project?.id);
          workspaceActions.openWorkspaceTab({
            id: `settings:${project?.id ?? "kabiro"}`,
            view: "settings",
            label: t("common.settings"),
            ...(project ? { settingsProject: { id: project.id, name: project.name } } : {}),
            settingsSelection: { scope: securityReturn.scope, category: securityReturn.category },
          });
          return;
        }
      }
      if (home && !selected && !kabiroTabs && list?.[0]) signals.setSelectedProjectID(list[0].id);
    },
  );

  const showNavFailureToast = (message: string) =>
    navToasts?.onFailure?.(message, () => desktopNavigation.retry());

  async function applyTicketDestination(
    destination: Extract<KabiroLocation, { view: "ticket" }>,
    current: () => boolean,
  ) {
    if (
      signals.selectedTicketID() === destination.ticketID &&
      signals.detail()?.ticket.id === destination.ticketID &&
      windowState.workspaceView() === "ticket"
    ) {
      windowState.setWorkspaceVisible(true);
      return;
    }
    workspaceActions.selectTicket(destination.ticketID, false, false, false);
    flush();
    if (!current()) return;
    const existingDetail = signals.detail();
    const detailPromise =
      existingDetail?.ticket.id === destination.ticketID &&
      existingDetail.ticket.projectId === destination.projectID
        ? Promise.resolve(existingDetail)
        : reads.refreshTicketDetail(destination.ticketID).catch((cause) => {
            if (current()) workspaceActions.discardUnavailableTicket(destination.ticketID);
            throw cause;
          });
    const [loaded] = await Promise.all([
      detailPromise,
      reads.refreshConversation(destination.projectID, destination.ticketID),
    ]);
    if (!current()) return;
    if (!loaded) {
      workspaceActions.discardUnavailableTicket(destination.ticketID);
      throw new Error(unavailableLink);
    }
    workspaces.update({
      id: `ticket:${destination.ticketID}`,
      view: "ticket",
      label: loaded.ticket.title,
      ticketID: destination.ticketID,
    });
  }

  async function applyDestinationView(
    destination: Exclude<KabiroLocation, { view: "unavailable" }>,
    current: () => boolean,
  ) {
    switch (destination.view) {
      case "ticket":
        return applyTicketDestination(destination, current);
      case "agents":
        return workspaceActions.openWorkspaceTab(
          { id: `agents:${destination.projectID}`, view: "agents", label: t("desktop.agents") },
          false,
        );
      case "system":
        return workspaceActions.openWorkspaceTab(
          { id: `system:${destination.projectID}`, view: "system", label: t("common.system") },
          false,
        );
      case "knowledge":
        knowledge.select(destination.pageID);
        await knowledge.open(false);
        return;
      case "settings": {
        const project = destination.projectID
          ? planning.projects.data()?.find((c) => c.id === destination.projectID)
          : undefined;
        workspaceActions.openWorkspaceTab(
          {
            id: `settings:${destination.projectID ?? "kabiro"}`,
            view: "settings",
            label: t("common.settings"),
            ...(project ? { settingsProject: { id: project.id, name: project.name } } : {}),
          },
          false,
        );
        return;
      }
      case "inbox":
        return returnToInbox(false);
      default:
        windowState.setWorkspaceVisible(false);
    }
  }

  desktopNavigation = createDesktopNavigation({
    navigation,
    ready: () => {
      if (securityReturn && !securityReturnRestored) return false;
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
    async apply(destination, current) {
      if (destination.view === "unavailable") throw new Error(unavailableLink);
      const initialRestoration = !restoredLocation;
      if (restoredLocation || !["home", "project"].includes(destination.view))
        projectSetup?.show(false);
      restoredLocation = true;
      if ("projectID" in destination && destination.projectID) {
        if (!planning.projects.data()?.some((p) => p.id === destination.projectID))
          throw new Error(unavailableLink);
        if (signals.selectedProjectID() !== destination.projectID) {
          if (initialRestoration) signals.setSelectedProjectID(destination.projectID);
          else workspaceActions.selectProject(destination.projectID, false, false);
          flush();
          if (!current()) return;
        }
      }
      await applyDestinationView(destination, current);
    },
  });

  const publishKnowledgeIfActive = async (run: () => Promise<boolean>) => {
    const projectID = signals.selectedProjectID();
    if (
      (await run()) &&
      projectID &&
      signals.selectedProjectID() === projectID &&
      windowState.workspaceView() === "knowledge"
    )
      publishLocation({ view: "knowledge", projectID });
  };

  const urlSync = {
    desktopNavigation,
    publishLocation,
    publishWorkspaceLocation,
    selectKnowledgePage(pageID: string) {
      const projectID = signals.selectedProjectID();
      if (!projectID) return;
      knowledge.select(pageID);
      publishLocation({ view: "knowledge", projectID, pageID });
    },
    archiveKnowledgePage: () => publishKnowledgeIfActive(() => knowledge.archive()),
    openDocument: (path: string) => publishKnowledgeIfActive(() => knowledge.openDocument(path)),
    missingWikiLink: () => {
      const dest = navigation?.location();
      return Boolean(
        dest?.view === "knowledge" &&
          dest.pageID &&
          knowledge.selectedPageID() === dest.pageID &&
          !knowledge.page.loading() &&
          !knowledge.page.data(),
      );
    },
    showNavFailureToast,
  };

  return { workspaceActions, knowledge, reads, inboxState, urlSync };
}

export type DesktopControllers = ReturnType<typeof createKabiroWorkspaceControllers>;
