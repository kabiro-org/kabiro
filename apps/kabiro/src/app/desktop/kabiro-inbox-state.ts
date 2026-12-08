import type { Accessor, Setter, SourceAccessor } from "solid-js";
import { createSignal, onCleanup, onSettled } from "solid-js";
import { plainErrorMessage } from "../../shared/command-error";
import { t } from "../i18n/client";
import { createInboxClient, revealInboxSource } from "../../planning/inbox/client";
import type { InboxItem } from "../../planning/inbox/contracts";
import {
  type InboxQueue,
  initialInboxPosition,
  nextInboxQueueItem,
} from "../../planning/inbox/navigation";
import type { WorkspaceTab } from "../../shared/workspace-tabs";
import type { SplitPaneSlot } from "./desktop-space-state";

export interface KabiroInboxStateDependencies {
  selectedProjectID: SourceAccessor<string | undefined>;
  narrowViewport: Accessor<boolean>;
  setAgentOpen: (value: boolean | ((previous: boolean) => boolean)) => boolean;
  setSecondaryPane: Setter<SplitPaneSlot | null>;
  setChatThreadTicketID: Setter<string | undefined>;
  setConversationSelections: Setter<Record<string, string>>;
  setWorkspaceFocusTarget: Setter<string | undefined>;
  setError: Setter<string>;
  openWorkspaceTab: (tab: WorkspaceTab, publish?: boolean) => void;
  selectProject: (projectID: string, fromInbox?: boolean, publish?: boolean) => void;
  selectTicket: (
    ticketID: string,
    fromInbox?: boolean,
    read?: boolean,
    publish?: boolean,
    initialArtifactMode?: "none" | "document",
  ) => void;
  refreshConversation: (projectID?: string, ticketID?: string) => Promise<unknown>;
  refreshTicketDetail: (ticketID?: string) => Promise<unknown>;
}

export function createKabiroInboxState(dependencies: KabiroInboxStateDependencies) {
  const inbox = createInboxClient();
  const [inboxPosition, setInboxPosition] = createSignal(initialInboxPosition());
  const [inboxRestoreKey, setInboxRestoreKey] = createSignal(0);
  const [inboxQueue, setInboxQueue] = createSignal<InboxQueue>();
  const [inboxSourceOpening, setInboxSourceOpening] = createSignal(false);
  const [inboxFeedbackID, setInboxFeedbackID] = createSignal<string>();
  let inboxNavigation: AbortController | undefined;
  onCleanup(() => inboxNavigation?.abort());

  function clearNavigation(resetQueue = true) {
    inboxNavigation?.abort();
    if (resetQueue) {
      setInboxQueue(undefined);
      setInboxSourceOpening(false);
    }
  }

  function returnToInbox(publish = true) {
    clearNavigation(true);
    setInboxRestoreKey((key) => key + 1);
    if (dependencies.narrowViewport()) dependencies.setAgentOpen(false);
    dependencies.openWorkspaceTab(
      { id: "inbox", view: "inbox", label: t("common.inbox") },
      publish,
    );
  }

  const nextInboxItem = () => {
    const queue = inboxQueue();
    return queue ? nextInboxQueueItem(queue, inbox.view()?.items ?? []) : undefined;
  };

  function inboxSourceSelector(item: InboxItem): string {
    if (item.target === "inputs") return `#input-event-${item.targetId}`;
    if (item.target === "coding" && item.targetId)
      return `#coding-message-${CSS.escape(item.targetId)}`;
    if (item.target === "conversation" && item.targetId)
      return `#conversation-entry-${item.targetId}`;
    return ".agent-panel";
  }

  async function ensureInboxProjectSelected(item: InboxItem): Promise<boolean> {
    if (dependencies.selectedProjectID() === item.projectId) return true;
    dependencies.selectProject(item.projectId, true, false);
    const switching = new AbortController();
    inboxNavigation = switching;
    // Solid 2 event handlers read the pre-write snapshot until the switch settles.
    // Otherwise the Ticket tab can be added to the previous Project's workspace.
    await new Promise<void>((resolve) => onSettled(resolve));
    return !switching.signal.aborted && dependencies.selectedProjectID() === item.projectId;
  }

  function openInboxTargetTab(item: InboxItem, conversationTarget: boolean) {
    if (item.target === "inputs") {
      dependencies.openWorkspaceTab({
        id: `inbox-inputs:${item.projectId}:${item.targetId}`,
        view: "settings",
        label: t("desktop.inputs"),
        settingsProject: { id: item.projectId, name: item.projectName },
        settingsSelection: { scope: "project", category: "monitoring" },
      });
    } else if (item.ticketId && !conversationTarget) {
      dependencies.selectTicket(item.ticketId, true, true, true, "document");
    } else if (!item.ticketId) {
      dependencies.openWorkspaceTab(
        { id: `chat:${item.projectId}`, view: "chat", label: t("desktop.chat") },
        true,
      );
    }
  }

  function openInboxConversationPane(item: InboxItem) {
    dependencies.setChatThreadTicketID(item.ticketId ?? undefined);
    dependencies.setConversationSelections((previous) => ({
      ...previous,
      [`${item.projectId}:${item.ticketId ?? "none"}`]: item.contextId ?? "original",
    }));
    dependencies.setSecondaryPane("chat");
    dependencies.setAgentOpen(true);
  }

  async function refreshAndRevealInboxSource(
    item: InboxItem,
    conversationTarget: boolean,
    navigation: AbortController,
  ) {
    if (conversationTarget) openInboxConversationPane(item);
    await new Promise<void>((resolve) => onSettled(resolve));
    if (navigation.signal.aborted || dependencies.selectedProjectID() !== item.projectId) return;
    if (conversationTarget) {
      await dependencies.refreshConversation(item.projectId, item.ticketId ?? undefined);
    } else if (item.target === "review") {
      setInboxFeedbackID(item.targetId ?? undefined);
    }
    if (item.ticketId && item.target !== "inputs") {
      await dependencies.refreshTicketDetail(item.ticketId);
    }
    if (navigation.signal.aborted) return;
    // Inbox navigation owns focus, including sources in the Assistant.
    // A late document mount must not steal it back into the workspace.
    dependencies.setWorkspaceFocusTarget(undefined);
    await new Promise<void>((resolve) => onSettled(resolve));
    if (navigation.signal.aborted) return;
    await revealInboxSource(inboxSourceSelector(item), navigation.signal);
    if (item.unread) await inbox.mark(item, "read");
  }

  async function openInboxItem(item: InboxItem) {
    inboxNavigation?.abort();
    const conversationTarget = item.target === "conversation" || item.target === "coding";
    if (dependencies.narrowViewport() && !conversationTarget) dependencies.setAgentOpen(false);
    if (!(await ensureInboxProjectSelected(item))) return;
    openInboxTargetTab(item, conversationTarget);
    const navigation = new AbortController();
    inboxNavigation = navigation;
    try {
      await refreshAndRevealInboxSource(item, conversationTarget, navigation);
    } catch (cause) {
      if (!navigation.signal.aborted)
        dependencies.setError(
          cause instanceof Error
            ? plainErrorMessage(cause.message)
            : t("desktop.errInboxSourceCouldNotOpen"),
        );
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
    setInboxPosition((position) => ({
      ...position,
      selectedId: item.id,
      index: queue.ids.indexOf(item.id),
    }));
    try {
      await openInboxItem(item);
    } finally {
      if (inboxQueue() === queue) setInboxSourceOpening(false);
    }
  }

  return {
    inbox,
    inboxPosition,
    setInboxPosition,
    inboxRestoreKey,
    inboxFeedbackID,
    setInboxFeedbackID,
    clearNavigation,
    returnToInbox,
    nextInboxItem,
    startInboxItem,
  };
}
