import { createStickToBottom } from "@ui-sdk/core";
import { createMemo, createSignal, onCleanup, untrack } from "solid-js";
import { deliveryBlocker } from "#domain/interface";
import type { AgentView } from "../../agents/agent/contracts";
import { createAgentFollower } from "../../agents/agent/follow-agent";
import type { Change } from "../../coding/change/contracts";
import { runtimeStateLabel } from "../../coding/runtime/client";
import type { AppPreview, RuntimeAttempt, RuntimeDockTarget } from "../../coding/runtime/contracts";
import {
  readAttachmentContent,
  restoreAttachmentContent,
} from "../../planning/attachments/composer";
import { readSessionText, removeSessionText, writeSessionText } from "../../planning/local-draft";
import { ticketReference } from "../../planning/projects/contracts";
import { createChangeEffect } from "../../shared/change-effect";
import { type TranslationKey, t } from "../i18n/client";
import { resizeComposer } from "../ui/client";
import { TERMINAL_CHANGE_STATES } from "./desktop-space-state";
import type { DesktopCore } from "./kabiro-workspace-state";

export { resizeComposer };

export function composerKeyDown(event: KeyboardEvent) {
  if (
    event.defaultPrevented ||
    event.key !== "Enter" ||
    event.shiftKey ||
    event.isComposing ||
    event.keyCode === 229
  )
    return;
  event.preventDefault();
  const el = event.currentTarget as HTMLTextAreaElement;
  const submitter = el.form?.querySelector<HTMLButtonElement>('button[type="submit"]');
  if (!el.disabled && el.value.trim() && submitter && !submitter.disabled)
    el.form?.requestSubmit(submitter);
}

export function followConversation(
  element: HTMLDivElement,
  options?: { onAtBottomChange?: ((atBottom: boolean) => void) | undefined },
) {
  const stick = createStickToBottom({
    threshold: 24,
    initial: true,
    ...(options?.onAtBottomChange
      ? { onChange: (s) => options.onAtBottomChange?.(s.following || s.atBottom) }
      : {}),
  });
  const dispose = stick.connect(element);
  stick.scrollToBottom({ behavior: "instant" });
  return {
    scrollToBottom(behavior: ScrollBehavior = "smooth") {
      options?.onAtBottomChange?.(true);
      stick.scrollToBottom({ behavior });
    },
    dispose,
  };
}

export type AgentSnapshot = { changeID: string; view: AgentView };

export function createAgentReadFence() {
  let [revision, read] = [0, 0];
  return {
    beginRead: () => ({ revision, read: ++read }),
    current: (token: { revision: number; read: number }) =>
      token.revision === revision && token.read === read,
    commandPublished: () => void revision++,
  };
}

const STATUS_KEYS: Record<AgentView["state"], TranslationKey> = {
  idle: "desktop.stageReadyForBuild",
  starting: "desktop.agentStatusStarting",
  working: "desktop.agentStatusWorking",
  waiting: "desktop.agentStatusWaiting",
  stopped: "common.stopped",
  failed: "common.chatActivityFailed",
  committed: "desktop.agentStatusCommitted",
};
const EMPTY_KEYS: Record<AgentView["state"], TranslationKey> = {
  idle: "desktop.agentEmptyIdle",
  starting: "desktop.agentEmptyStarting",
  working: "desktop.agentEmptyWorking",
  waiting: "desktop.agentEmptyWaiting",
  failed: "desktop.agentEmptyFailed",
  stopped: "desktop.agentEmptyStopped",
  committed: "desktop.agentEmptyCommitted",
};
const REVIEW_STATUS_KEYS: Partial<Record<AgentView["state"], TranslationKey>> = {
  working: "desktop.agentStatusReviewing",
  starting: "desktop.agentStatusPreparingReview",
  committed: "desktop.agentStatusReviewFinished",
};

export const buildAgentStatus = (view: AgentView) =>
  view.state === "stopped"
    ? t("common.stopped")
    : view.state === "working" && !view.runtimeConnected
      ? t("desktop.agentStatusReconnecting")
      : t(
          (view.turn?.purpose === "review" && REVIEW_STATUS_KEYS[view.state]) ||
            STATUS_KEYS[view.state],
        );

export const buildAgentNeedsStart = (view: AgentView) =>
  view.state === "idle" ||
  (view.state === "failed" && !(view.turn?.state === "failed" && view.sessionAvailable)) ||
  (view.state === "stopped" && !view.sessionAvailable);

export function buildAgentHint(view: AgentView) {
  if (view.turn?.purpose === "review") {
    if (view.state === "working")
      return t(
        view.runtimeConnected
          ? "desktop.agentHintReviewWorking"
          : "desktop.agentHintReviewReconnecting",
      );
    if (view.state === "committed") return t("desktop.agentHintReviewFinished");
    if (view.state === "failed") return t("desktop.agentHintReviewFailed");
  }
  if (view.state === "working")
    return t(
      view.runtimeConnected ? "desktop.agentHintWorking" : "desktop.agentHintWorkingReconnecting",
    );
  if (view.state === "stopped")
    return t(
      view.sessionAvailable
        ? "desktop.agentHintStoppedResumable"
        : "desktop.agentHintStoppedBeforeStart",
    );
  if (view.state === "committed") return t("desktop.agentHintCommitted");
  return t(
    view.state === "failed" && !buildAgentNeedsStart(view)
      ? "desktop.agentHintFailedContinuable"
      : STATUS_KEYS[view.state],
  );
}

export const buildAgentEmptyMessage = (view: AgentView) =>
  t(view.turn?.purpose === "review" ? "desktop.agentEmptyReview" : EMPTY_KEYS[view.state]);

export const buildAgentActivityStopped = (view: AgentView) =>
  view.state === "stopped" && view.runtimeState === "stopped";

const TODO_TOOL_RE = /(?:^|_)(?:todowrite|todo_write|update_plan)$/;

export function latestAgentToolActivity(messages: AgentView["messages"]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (msg?.role !== "tool" || TODO_TOOL_RE.test(msg.activity?.name?.trim().toLowerCase() ?? ""))
      continue;
    const text = msg.text.trim();
    if (text) return text;
  }
  return undefined;
}

export function retainAgentActivity(
  previous: AgentSnapshot | undefined,
  changeID: string,
  view: AgentView,
  historyRequested = true,
): AgentSnapshot {
  const sameChange = previous?.changeID === changeID;
  return {
    changeID,
    view: {
      ...view,
      messagesAvailable:
        !historyRequested && sameChange ? previous.view.messagesAvailable : view.messagesAvailable,
      messages:
        (!historyRequested || !view.messagesAvailable) && sameChange
          ? previous.view.messages
          : view.messages,
      ...(!historyRequested && sameChange && previous.view.admittedMessages
        ? { admittedMessages: previous.view.admittedMessages }
        : {}),
    },
  };
}

const idleAgentView: AgentView = {
  state: "idle",
  messages: [],
  messagesAvailable: true,
  sessionAvailable: false,
  runtimeConnected: false,
};

export type TypedRuntimeTarget = RuntimeDockTarget & {
  readonly kind: "personal" | "change" | "staging" | "development";
  readonly tabID: string;
  readonly envTitle: string;
  readonly channelLabel?: string | undefined;
};

export const defaultPersonalTarget = (
  projectId: string,
  mainLabel = false,
): TypedRuntimeTarget => ({
  kind: "personal",
  id: `personal:${projectId}`,
  tabID: `ide:personal:${projectId}`,
  label: t(mainLabel ? "desktop.myWorkspaceMain" : "desktop.myWorkspaceLower"),
  envTitle: t("desktop.myWorkspace"),
  detail: t("desktop.startsOrResumesCompute"),
  projectId,
});

export const defaultStagingTarget = (
  projectId: string,
  staging?: RuntimeAttempt,
  mainLabel = false,
): TypedRuntimeTarget => ({
  kind: "staging",
  id: `staging:${projectId}`,
  tabID: `preview:staging:${projectId}`,
  label: t(mainLabel ? "desktop.liveAppMain" : "desktop.staging"),
  envTitle: t("desktop.liveApp"),
  detail: staging ? runtimeStateLabel(staging.state) : t("desktop.opensWhenSelected"),
  ...(staging ? { attemptId: staging.id } : { projectId }),
});

function appPreviewTarget(
  projectId: string,
  preview: AppPreview,
  staging: RuntimeAttempt | undefined,
): TypedRuntimeTarget {
  const staged = !preview.attemptID || preview.attemptID === staging?.id;
  const id = staged
    ? `staging:${projectId}:${preview.channel}`
    : `app:${preview.attemptID}:${preview.channel}`;
  const sep = preview.label.indexOf(" · ");
  const hasPrefix = sep > 0 && preview.label.slice(sep + 3).trim().length > 0;
  return {
    kind: staged ? "staging" : "development",
    id,
    tabID: `preview:${id}`,
    label: preview.label,
    envTitle: hasPrefix ? preview.label.slice(sep + 3).trim() : preview.label,
    ...(hasPrefix ? { channelLabel: preview.label.slice(0, sep).trim() } : {}),
    detail: !preview.attemptID
      ? t("desktop.startsWhenSelected")
      : staged
        ? runtimeStateLabel(staging?.state ?? preview.state)
        : t("common.development"),
    ...(preview.attemptID ? { attemptId: preview.attemptID } : { projectId }),
    appChannel: preview.channel,
  };
}

export function createKabiroAgentState(dependencies: {
  core: DesktopCore;
  sessionUserID: () => string;
  selectedChange: () => Change | undefined;
}) {
  const {
    userID,
    store,
    setStore,
    assistantTicketID,
    changes,
    attempts,
    appPreviews,
    lifecycleProjectID,
    clarificationOrigins,
    board,
    windowState,
    conversationSelection,
    permissions,
    ticketDetailQuery,
  } = dependencies.core;
  const [agent, setAgent] = createSignal<AgentView>({ ...idleAgentView });
  const [observedAgentChangeID, setObservedAgentChangeID] = createSignal<string>();
  const [agentActivityRevision, setAgentActivityRevision] = createSignal(0);
  const agentReadFence = createAgentReadFence();
  const agentFollower = createAgentFollower();
  let lastAgentSnapshot: AgentSnapshot | undefined;

  const drafts = new Map<string, string>();
  const draftKey = (scope: string) => `chat-draft:${userID}:${scope}`;
  const readMessageDraft = (scope: string) =>
    drafts.get(scope) ?? readSessionText(draftKey(scope)) ?? "";
  const writeMessageDraft = (scope: string, content: string) => {
    if (content) {
      drafts.set(scope, content);
      writeSessionText(draftKey(scope), content);
    } else {
      drafts.delete(scope);
      removeSessionText(draftKey(scope));
    }
  };

  function publishAgentView(
    changeID: string,
    view: AgentView,
    read?: ReturnType<typeof agentReadFence.beginRead>,
    historyRequested = true,
  ) {
    if (read && !agentReadFence.current(read)) return;
    if (!read) {
      agentReadFence.commandPublished();
      setAgentActivityRevision((r) => r + 1);
    }
    lastAgentSnapshot = retainAgentActivity(lastAgentSnapshot, changeID, view, historyRequested);
    setAgent(lastAgentSnapshot.view);
    setObservedAgentChangeID(changeID);
    const target = agentFollower.next(changeID, lastAgentSnapshot.view.messages);
    const tab = untrack(windowState.activeWorkspaceTab);
    if (
      target &&
      untrack(permissions.canDevelopProject) &&
      tab?.view === "ide" &&
      tab.changeID === changeID &&
      tab.workspaceID &&
      !untrack(() => store.ideNavigation)
    )
      setStore((s) => {
        s.ideNavigation = {
          id: crypto.randomUUID(),
          workspaceID: tab.workspaceID ?? "",
          path: target.path,
          kind: "follow",
          ...(target.line ? { line: target.line } : {}),
        };
      });
  }

  const ideTargets = createMemo<TypedRuntimeTarget[]>(() => {
    const project = board.selectedProject();
    if (!project || !permissions.canDevelopProject() || lifecycleProjectID() !== project.id)
      return [];
    const userId = dependencies.sessionUserID();
    const byId = board.ticketIndex().byID;
    const ticketTitle = (id: string) => byId.get(id)?.title ?? ticketReference(id);
    const changesByID = new Map(changes().map((c) => [c.id, c]));
    let hasPersonal = false;
    const liveChangeIDs = new Set<string>();
    const targets: TypedRuntimeTarget[] = attempts()
      .filter(
        (a) =>
          a.projectId === project.id &&
          ["personal", "ticket"].includes(a.runtimeKind ?? "") &&
          (a.workspaceKind !== "personal" || a.ownerUserId === userId) &&
          ["starting", "ready"].includes(a.state),
      )
      .map((a): TypedRuntimeTarget => {
        const isPersonal = a.workspaceKind === "personal";
        hasPersonal ||= isPersonal;
        if (a.changeId) liveChangeIDs.add(a.changeId);
        const change = a.changeId ? changesByID.get(a.changeId) : undefined;
        const id = isPersonal ? `personal:${project.id}` : `change:${a.changeId}`;
        const label = isPersonal
          ? t("desktop.myWorkspaceLower")
          : change
            ? ticketTitle(change.ticketId)
            : t("desktop.ticket");
        return {
          kind: isPersonal ? "personal" : "change",
          id,
          tabID: `ide:${id}`,
          label,
          envTitle: label,
          detail: runtimeStateLabel(a.state),
          attemptId: a.id,
          ...(a.changeId ? { changeId: a.changeId } : {}),
        };
      });
    if (!hasPersonal) targets.unshift(defaultPersonalTarget(project.id));
    for (const c of changes()) {
      if (
        c.projectId !== project.id ||
        TERMINAL_CHANGE_STATES.has(c.state) ||
        liveChangeIDs.has(c.id)
      )
        continue;
      const id = `change:${c.id}`;
      const label = ticketTitle(c.ticketId);
      targets.push({
        kind: "change",
        id,
        tabID: `ide:${id}`,
        label,
        envTitle: label,
        detail: t("desktop.openSource"),
        changeId: c.id,
      });
    }
    return targets;
  });

  const previewTargets = createMemo<TypedRuntimeTarget[]>(() => {
    const project = board.selectedProject();
    if (!project || lifecycleProjectID() !== project.id) return [];
    const staging = board.stagingRuntimeFor(project.id);
    const projectPreviews = appPreviews().filter((p) => p.projectID === project.id);
    const hasStaged = projectPreviews.some((p) => !p.attemptID || p.attemptID === staging?.id);
    const targets = [
      ...(hasStaged ? [] : [defaultStagingTarget(project.id, staging)]),
      ...projectPreviews.map((p) => appPreviewTarget(project.id, p, staging)),
    ];
    return targets.length ? targets : [defaultStagingTarget(project.id)];
  });

  createChangeEffect(ticketDetailQuery.data, (detail) => {
    if (!detail) return;
    const key = untrack(conversationSelection.key);
    if (!clarificationOrigins.has(key) || detail.ticket.id !== untrack(assistantTicketID)) return;
    const proposal = detail.proposal?.id;
    if (
      proposal &&
      proposal !== clarificationOrigins.get(key) &&
      untrack(windowState.workspaceView) === "ticket"
    ) {
      windowState.setAgentOpen(false);
      clarificationOrigins.delete(key);
    }
  });

  return {
    agent,
    setAgent,
    observedAgentChangeID,
    agentReadFence,
    agentActivityRevision,
    readMessageDraft,
    writeMessageDraft,
    restoreMessageDraft(
      el: HTMLTextAreaElement,
      scopeAccessor: () => string,
      onValue?: (next: string) => void,
    ) {
      const key = untrack(scopeAccessor);
      const retain = () => writeMessageDraft(key, readAttachmentContent(el));
      const restored = readMessageDraft(key);
      restoreAttachmentContent(el, restored);
      onValue?.(restored);
      resizeComposer(el);
      el.addEventListener("input", retain);
      onCleanup(() => {
        retain();
        el.removeEventListener("input", retain);
      });
    },
    clearMessageDraft: (scope: string) => writeMessageDraft(scope, ""),
    agentCommandScope(
      kind: string,
      identity: string | null | undefined = assistantTicketID(),
      projectID = store.selectedProjectID,
    ) {
      const ctx = conversationSelection.selected();
      return JSON.stringify([
        projectID,
        kind,
        identity ?? null,
        ...(ctx && ctx !== "original" ? [ctx] : []),
      ]);
    },
    publishAgentView,
    resetAgentView() {
      agentReadFence.commandPublished();
      setAgentActivityRevision((r) => r + 1);
      lastAgentSnapshot = undefined;
      setObservedAgentChangeID(undefined);
      setAgent({ ...idleAgentView });
      agentFollower.next(undefined, []);
    },
    deliveryBlockFor(change: Change | undefined) {
      if (!change || !["delivering", "active"].includes(change.state)) return undefined;
      const block = deliveryBlocker(
        change,
        changes().filter((c) => c.projectId === change.projectId),
      );
      return (
        block && {
          reason: block.reason,
          title:
            board.ticketIndex().byID.get(block.ticketId)?.title ?? ticketReference(block.ticketId),
        }
      );
    },
    ideTargets,
    previewTargets,
  };
}
