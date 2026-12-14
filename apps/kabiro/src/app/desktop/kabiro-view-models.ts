import type { Accessor, SourceAccessor } from "solid-js";
import { createContext, createMemo, createSignal, flush, useContext } from "solid-js";
import type { InterviewQuestion, StudioFocus } from "#domain/conversation";
import type { Change, Ticket } from "../../coding/change/contracts";
import type { RuntimeAttempt } from "../../coding/runtime/contracts";
import { deriveWorkspaceID } from "../../coding/workspace/client";
import type { InboxItem } from "../../planning/inbox/contracts";
import { ticketReference } from "../../planning/projects/contracts";
import type { createProjectPlanning } from "../../planning/projects/planning";
import type { UserProfileSnapshot } from "../../platform/access/profile-settings";
import type { WorkspaceTab } from "../../shared/workspace-tabs";
import { t } from "../i18n/client";
import type { createAssistantPresentation } from "./assistant-presentation";
import type { DesktopSpaceKind, SplitPaneSlot } from "./desktop-space-state";
import type { createKabiroAgentState } from "./kabiro-agent-state";
import type { DesktopCommands } from "./kabiro-workspace-commands";
import type { DesktopControllers, DesktopCore, KabiroDesktopProps } from "./kabiro-workspace-state";
import type { OpenTicketPill } from "./top-dock";

export type { ComposerRequest } from "./kabiro-workspace-commands";

export interface InterviewReplyTarget {
  readonly entryID: string;
  readonly question: InterviewQuestion;
  readonly selectedOptionIds: string[];
  readonly label: string;
}

export interface DesktopContextDependencies {
  readonly bootstrap: KabiroDesktopProps;
  readonly userProfile: Accessor<UserProfileSnapshot>;
  readonly onProfileSaved: (profile: UserProfileSnapshot) => void;
  readonly trashTickets: ReturnType<typeof createProjectPlanning>["tickets"];
  readonly modelRelayConfigured: SourceAccessor<boolean>;
  readonly refreshModelAvailability: () => Promise<void>;
  readonly browserRepository: () => string | undefined;
  readonly core: DesktopCore;
  readonly agentState: ReturnType<typeof createKabiroAgentState>;
  readonly presentation: ReturnType<typeof createAssistantPresentation>;
  readonly controllers: DesktopControllers;
  readonly commands: DesktopCommands;
}

const TERMINAL_CHANGE_STATES = new Set(["cancelled", "cancelling", "delivering", "delivered"]);

export async function resolveLocalConnectContext(input: {
  projectID: string | undefined;
  userID: string;
  canDevelop: boolean;
  ticket?: Pick<Ticket, "id" | "title"> | undefined;
  change?: Pick<Change, "id" | "state"> | undefined;
  attempts: readonly Pick<RuntimeAttempt, "changeId" | "workspaceId">[];
}) {
  const hasLiveChange = Boolean(
    input.change && input.canDevelop && !TERMINAL_CHANGE_STATES.has(input.change.state),
  );
  const attemptWorkspaceID = input.change
    ? input.attempts.find((attempt) => attempt.changeId === input.change?.id)?.workspaceId
    : undefined;
  const workspaceID =
    hasLiveChange && input.change
      ? (attemptWorkspaceID ?? (await deriveWorkspaceID("ticket", input.change.id)))
      : input.canDevelop && input.projectID
        ? await deriveWorkspaceID("personal", `${input.projectID}:${input.userID}`)
        : undefined;
  return {
    projectID: input.projectID,
    ticketID: input.ticket?.id,
    ticketTitle: input.ticket?.title,
    changeID: hasLiveChange ? input.change?.id : undefined,
    workspaceID,
  };
}

export const isRunningProjectChange = (change: Change, projectID: string | undefined): boolean =>
  Boolean(
    projectID &&
      change.projectId === projectID &&
      (change.buildTurnState === "running" ||
        change.buildTurnState === "queued" ||
        change.state === "working" ||
        change.state === "verifying" ||
        change.state === "delivering"),
  );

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
  const allowedIDs = new Set([
    ...params.tabs.filter((tab) => tab.view === "ticket-draft").map((tab) => tab.id),
    ...params.tabs
      .filter((tab) => tab.view === "ticket" && Boolean(tab.ticketID))
      .slice(-3)
      .map((tab) => tab.id),
  ]);
  return params.tabs
    .filter((tab) => allowedIDs.has(tab.id))
    .map(
      (tab): OpenTicketPill =>
        tab.view === "ticket-draft"
          ? {
              id: tab.id,
              kind: "draft",
              ticketID: tab.id,
              ref: t("common.draft"),
              title: tab.label || t("common.newTicket"),
              active: tab.id === activeDraftTabID,
            }
          : {
              id: tab.id,
              kind: "ticket",
              ticketID: tab.ticketID ?? "",
              ref: ticketReference(tab.ticketID ?? ""),
              title: tab.label,
              active: (tab.ticketID ?? "") === activeTicketID,
            },
    );
}

export function createDesktopContext(dependencies: DesktopContextDependencies) {
  const { core, controllers, commands } = dependencies;
  const { workspaces, windowState, signals, permissions, studio, planning, navigation } = core;
  const { workspaceActions, inboxState, urlSync } = controllers;
  const { conversationCommands, spaceActions, composerRequests } = commands;

  const allNeedsYouItems = createMemo<InboxItem[]>(() =>
    (inboxState.inbox.view()?.items ?? []).filter(
      (item) => item.needsAction && item.target !== "inputs",
    ),
  );
  const needsYouItems = createMemo<InboxItem[]>(() => {
    const projectID = signals.selectedProjectID();
    return allNeedsYouItems().filter((item) => !projectID || item.projectId === projectID);
  });
  const otherProjectsNeedsYouItems = createMemo<InboxItem[]>(() => {
    const projectID = signals.selectedProjectID();
    return projectID ? allNeedsYouItems().filter((item) => item.projectId !== projectID) : [];
  });
  const runningBuildCount = createMemo(() => {
    const projectID = signals.selectedProjectID();
    return projectID
      ? signals.changes().filter((change) => isRunningProjectChange(change, projectID)).length
      : 0;
  });
  const settingsAlertCount = createMemo(
    () =>
      (inboxState.inbox.view()?.items ?? []).filter(
        (item) => item.target === "inputs" && (item.needsAction || (item.unread && !item.archived)),
      ).length,
  );
  const activeSlots = createMemo<SplitPaneSlot[]>(() => {
    const cur = windowState.layout();
    return cur.secondary ? [cur.primary, cur.secondary] : [cur.primary];
  });
  const openTicketPills = createMemo<OpenTicketPill[]>(() =>
    selectOpenTicketPills({
      tabs: workspaces.tabs(),
      desktopSpace: windowState.desktopSpace(),
      activeTab: windowState.activeWorkspaceTab(),
      selectedTicketID: signals.selectedTicketID(),
    }),
  );
  const personalWorkspaceID = createMemo(() => {
    if (!signals.selectedProjectID() || !permissions.canDevelopProject()) return undefined;
    const ideTab = workspaces
      .tabs()
      .find((tab) => tab.view === "ide" && !tab.changeID && Boolean(tab.workspaceID));
    return ideTab?.workspaceID ?? studio.studioWorkspaceID();
  });

  const [agentsInitialTarget, setAgentsInitialTarget] = createSignal<
    { kind: "agent" | "workflow"; id: string; nonce?: number } | undefined
  >(undefined);
  const [systemInitialTab, setSystemInitialTab] = createSignal<
    "topology" | "releases" | "signals" | undefined
  >(undefined);

  const openProjectSpace = (
    view: "agents" | "system",
    label: string,
    beside: boolean,
    companion?: SplitPaneSlot | null,
    leftSlot?: SplitPaneSlot,
  ) => {
    const projectID = signals.selectedProjectID();
    if (!projectID) return;
    windowState.openDocumentPane(
      () => workspaceActions.openWorkspaceTab({ id: `${view}:${projectID}`, view, label }),
      { beside, space: view, companion, leftSlot },
    );
  };

  function openTicketBeside(
    ticketID: string,
    companion?: SplitPaneSlot | null,
    leftSlot?: SplitPaneSlot,
  ) {
    windowState.openDocumentPane(() => workspaceActions.selectTicket(ticketID, false, true, true), {
      beside: true,
      companion,
      leftSlot,
    });
  }

  function openDraftBeside(
    tabID: string,
    companion?: SplitPaneSlot | null,
    leftSlot?: SplitPaneSlot,
  ) {
    const draftTab = workspaces.tabs().find((t) => t.view === "ticket-draft" && t.id === tabID);
    if (!draftTab) return;
    windowState.openDocumentPane(() => workspaceActions.activateWorkspaceTab(draftTab), {
      beside: true,
      companion,
      leftSlot,
    });
  }

  async function openInboxEntry(item: InboxItem, items: readonly InboxItem[], beside: boolean) {
    await inboxState.startInboxItem(
      item,
      items.map((entry) => entry.id),
    );
    if (beside && item.ticketId) windowState.openBeside("chat", "document");
  }

  return {
    ...dependencies,
    derived: {
      allNeedsYouItems,
      needsYouItems,
      otherProjectsNeedsYouItems,
      runningBuildCount,
      settingsAlertCount,
      activeSlots,
      openTicketPills,
      personalWorkspaceID,
      projectsLoading: () => {
        const dest = navigation?.location();
        return (
          planning.projects.loading() ||
          urlSync.desktopNavigation.pending() ||
          Boolean(dest && "projectID" in dest && dest.projectID)
        );
      },
      hasBackgroundStudioWork: () =>
        Boolean(studio.studioQueuedPrompt() || studio.activeStudioFocus()),
      agentsInitialTarget,
      systemInitialTab,
      openAgentsSpace(
        beside = false,
        companion?: SplitPaneSlot | null,
        target?: { kind: "agent" | "workflow"; id: string },
        leftSlot?: SplitPaneSlot,
      ) {
        if (target) setAgentsInitialTarget({ ...target, nonce: Date.now() });
        openProjectSpace("agents", t("desktop.agents"), beside, companion, leftSlot);
      },
      openSystemSpace(
        beside = false,
        companion?: SplitPaneSlot | null,
        initialTab?: "topology" | "releases" | "signals",
        leftSlot?: SplitPaneSlot,
      ) {
        if (initialTab) setSystemInitialTab(initialTab);
        openProjectSpace("system", t("common.system"), beside, companion, leftSlot);
      },
      openTicketBeside,
      openDraftBeside,
      openTicketPill(ticketID: string, beside = false) {
        const draftTab = workspaces
          .tabs()
          .find((tab) => tab.view === "ticket-draft" && tab.id === ticketID);
        if (draftTab) {
          windowState.openDocumentPane(() => workspaceActions.activateWorkspaceTab(draftTab), {
            beside,
          });
        } else if (beside) {
          openTicketBeside(ticketID);
        } else {
          workspaceActions.selectTicket(ticketID, false, true, true);
        }
      },
      closeTicketPill(ticketID: string) {
        const tab = workspaces
          .tabs()
          .find(
            (c) =>
              (c.view === "ticket" && c.ticketID === ticketID) ||
              (c.view === "ticket-draft" && c.id === ticketID),
          );
        if (tab) workspaceActions.closeWorkspaceTab(tab.id);
      },
      async openStudioOrchestrator(input: {
        focus: StudioFocus;
        message?: string | undefined;
        mode?: "build" | "plan" | undefined;
        autoSend?: boolean | undefined;
        background?: boolean | undefined;
      }) {
        if (!signals.selectedProjectID()) return;
        const trimmed = input.message?.trim();
        studio.setActiveStudioFocus(input.focus);
        if (permissions.canDevelopProject()) {
          await spaceActions.selectChatTarget(
            { kind: "coding", space: input.focus.studio === "agents" ? "agents" : "system" },
            { openDock: !input.background },
          );
          if (input.autoSend && trimmed) {
            studio.setStudioQueuedPrompt({
              text: trimmed,
              mode: input.mode ?? "build",
              focus: input.focus,
            });
            return;
          }
          composerRequests.requestComposer({ ...(trimmed ? { text: trimmed } : {}), focus: true });
          return;
        }
        await spaceActions.selectChatTarget({ kind: "orchestrator" }, { openDock: true });
        flush();
        if (input.autoSend && trimmed && dependencies.modelRelayConfigured()) {
          await conversationCommands.sendProjectMessage(trimmed, undefined, undefined, input.focus);
          studio.setActiveStudioFocus(undefined);
          return;
        }
        composerRequests.requestComposer({ ...(trimmed ? { text: trimmed } : {}), focus: true });
      },
      async askFromHome(message: string) {
        if (!signals.selectedProjectID() || !message.trim()) return;
        await spaceActions.selectChatTarget({ kind: "orchestrator" }, { openDock: true });
        flush();
        await conversationCommands.sendProjectMessage(message.trim());
      },
      openInboxFromHome: (item: InboxItem, beside = false) =>
        openInboxEntry(item, needsYouItems(), beside),
      async openCrossProjectInboxItem(item: InboxItem, beside = false) {
        const currentProjectID = signals.selectedProjectID();
        if (currentProjectID && item.projectId !== currentProjectID) {
          signals.setCrossProjectReturn({
            projectID: currentProjectID,
            projectName: core.board.selectedProject()?.name ?? t("common.project"),
            target: signals.chatTarget(),
          });
        }
        await openInboxEntry(item, allNeedsYouItems(), beside);
      },
      collapseChat() {
        if (windowState.narrowViewport()) windowState.setNarrowSplitPane("primary");
        else windowState.closeChat();
      },
    },
  };
}

export type DesktopContext = ReturnType<typeof createDesktopContext>;
export const DesktopWorkspaceContext = createContext<DesktopContext>();
export const useDesktopWorkspace = (): DesktopContext => useContext(DesktopWorkspaceContext);
