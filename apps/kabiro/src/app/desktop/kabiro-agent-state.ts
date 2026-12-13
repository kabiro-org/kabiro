import type { Accessor } from "solid-js";
import { createEffect, createSignal, onCleanup, untrack } from "solid-js";
import type { InterviewAnswer } from "#domain/conversation";
import { deliveryBlocker } from "#domain/interface";
import type { CodingReasoning } from "#domain/models";
import type { AgentView } from "../../agents/agent/contracts";
import { createAgentFollower } from "../../agents/agent/follow-agent";
import type { ConversationView } from "../../agents/orchestrator/contracts";
import type { Change } from "../../coding/change/contracts";
import { runtimeStateLabel } from "../../coding/runtime/client";
import type { AppPreview, RuntimeAttempt, RuntimeDockTarget } from "../../coding/runtime/contracts";
import {
  readAttachmentContent,
  restoreAttachmentContent,
} from "../../planning/attachments/composer";
import { ticketReference } from "../../planning/projects/contracts";
import { t } from "../i18n/client";
import { createChangeEffect } from "../realtime/reads";
import { type followConversation, resizeComposer } from "./assistant-interaction";

type PendingCommand = {
  readonly scope: string;
  readonly input: string;
  readonly commandId: string;
  readonly draft?: string;
};

export function createAgentCommandIds() {
  const pending: PendingCommand[] = [];
  return {
    forInput(scope: string, input: string, draft?: string) {
      const previous = pending.find(
        (command) => command.scope === scope && command.input === input,
      );
      if (previous) return previous.commandId;
      const command: PendingCommand = {
        scope,
        input,
        commandId: crypto.randomUUID(),
        ...(draft === undefined ? {} : { draft }),
      };
      pending.push(command);
      if (pending.length > 50) pending.shift();
      return command.commandId;
    },
    latest(scope: string) {
      return pending.findLast((command) => command.scope === scope);
    },
    forget(scope: string, ...commandIds: string[]) {
      const acknowledged = new Set(commandIds);
      let removed = false;
      for (let index = pending.length - 1; index >= 0; index--) {
        const entry = pending[index];
        if (entry && entry.scope === scope && acknowledged.has(entry.commandId)) {
          pending.splice(index, 1);
          removed = true;
        }
      }
      return removed;
    },
  };
}

export type AgentSnapshot = { changeID: string; view: AgentView };

export function createAgentReadFence() {
  let revision = 0;
  let read = 0;
  return {
    beginRead: () => ({ revision, read: ++read }),
    current: (token: { revision: number; read: number }) =>
      token.revision === revision && token.read === read,
    commandPublished: () => {
      revision++;
    },
  };
}

function agentStatusLabel(state: AgentView["state"]): string {
  switch (state) {
    case "idle":
      return t("desktop.stageReadyForBuild");
    case "starting":
      return t("desktop.agentStatusStarting");
    case "working":
      return t("desktop.agentStatusWorking");
    case "waiting":
      return t("desktop.agentStatusWaiting");
    case "stopped":
      return t("common.stopped");
    case "failed":
      return t("common.chatActivityFailed");
    case "committed":
      return t("desktop.agentStatusCommitted");
  }
}

export function buildAgentStatus(view: AgentView) {
  if (view.stopPending) return t("desktop.agentStatusStopUnconfirmed");
  if (view.state === "stopped") return t("common.stopped");
  if (view.state === "working" && !view.runtimeConnected)
    return t("desktop.agentStatusReconnecting");
  if (view.turn?.purpose === "review") {
    if (view.state === "working") return t("desktop.agentStatusReviewing");
    if (view.state === "starting") return t("desktop.agentStatusPreparingReview");
    if (view.state === "committed") return t("desktop.agentStatusReviewFinished");
  }
  return agentStatusLabel(view.state);
}

export function buildAgentHint(view: AgentView) {
  if (view.stopPending) return t("desktop.agentHintStopPending");
  if (view.turn?.purpose === "review") {
    if (view.state === "working")
      return view.runtimeConnected
        ? t("desktop.agentHintReviewWorking")
        : t("desktop.agentHintReviewReconnecting");
    if (view.state === "committed") return t("desktop.agentHintReviewFinished");
    if (view.state === "failed" && view.turn.state !== "uncertain")
      return t("desktop.agentHintReviewFailed");
  }
  if (view.state === "working")
    return view.runtimeConnected
      ? t("desktop.agentHintWorking")
      : t("desktop.agentHintWorkingReconnecting");
  if (view.state === "stopped" && !view.sessionAvailable)
    return t("desktop.agentHintStoppedBeforeStart");
  if (view.state === "stopped") return t("desktop.agentHintStoppedResumable");
  if (view.state === "committed") return t("desktop.agentHintCommitted");
  if (view.state === "failed" && !buildAgentNeedsStart(view))
    return t("desktop.agentHintFailedContinuable");
  return agentStatusLabel(view.state);
}

export function buildAgentNeedsStart(view: AgentView) {
  const retainedFailure =
    view.state === "failed" &&
    view.turn?.state === "failed" &&
    view.sessionAvailable &&
    !view.stopPending;
  return (
    view.state === "idle" ||
    (view.state === "failed" && !retainedFailure) ||
    (view.state === "stopped" && !view.sessionAvailable)
  );
}

export function buildAgentEmptyMessage(view: AgentView) {
  if (view.stopPending) return t("desktop.agentEmptyStopPending");
  if (view.turn?.purpose === "review") return t("desktop.agentEmptyReview");
  switch (view.state) {
    case "idle":
      return t("desktop.agentEmptyIdle");
    case "starting":
      return t("desktop.agentEmptyStarting");
    case "working":
      return t("desktop.agentEmptyWorking");
    case "waiting":
      return t("desktop.agentEmptyWaiting");
    case "failed":
      return t("desktop.agentEmptyFailed");
    case "stopped":
      return t("desktop.agentEmptyStopped");
    case "committed":
      return t("desktop.agentEmptyCommitted");
  }
}

export function buildAgentActivityStopped(view: AgentView) {
  return view.state === "stopped" && view.runtimeState === "stopped" && !view.stopPending;
}

const TODO_TOOL_NAMES = new Set(["todowrite", "todo_write", "update_plan"]);

function isTodoActivityName(name: string | undefined): boolean {
  if (!name) return false;
  const normalized = name.trim().toLowerCase();
  return (
    TODO_TOOL_NAMES.has(normalized) ||
    normalized.endsWith("_todowrite") ||
    normalized.endsWith("_todo_write") ||
    normalized.endsWith("_update_plan")
  );
}

export function latestAgentToolActivity(messages: AgentView["messages"]): string | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role !== "tool" || isTodoActivityName(message.activity?.name)) continue;
    const text = message.text.trim();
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
  return {
    changeID,
    view: {
      ...view,
      messagesAvailable:
        !historyRequested && previous?.changeID === changeID
          ? previous.view.messagesAvailable
          : view.messagesAvailable,
      messages:
        (!historyRequested || !view.messagesAvailable) && previous?.changeID === changeID
          ? previous.view.messages
          : view.messages,
      ...(!historyRequested && previous?.changeID === changeID && previous.view.admittedMessages
        ? { admittedMessages: previous.view.admittedMessages }
        : {}),
    },
  };
}

function createComposerState(input: {
  userID: string;
  commands: ReturnType<typeof createAgentCommandIds>;
  acknowledgements: Accessor<number>;
}) {
  const [restoredMessageScope, setRestoredMessageScope] = createSignal<string>();
  const messageDrafts = new Map<string, string>();
  const draftKey = (scope: string) => `chat-draft:${input.userID}:${scope}`;
  const readStoredDraft = (scope: string) => {
    try {
      return sessionStorage.getItem(draftKey(scope));
    } catch {
      return null;
    }
  };

  function acknowledgeDraft(scope: string, ...commandIds: string[]) {
    const pending = input.commands.latest(scope);
    if (!pending?.draft || !commandIds.includes(pending.commandId)) return;
    if (messageDrafts.get(scope) === pending.draft) messageDrafts.delete(scope);
    const storageKey = draftKey(scope);
    try {
      if (sessionStorage.getItem(storageKey) === pending.draft)
        sessionStorage.removeItem(storageKey);
    } catch {
      /* Ignore storage restrictions when clearing acknowledged drafts. */
    }
  }

  function restoreMessageDraft(element: HTMLTextAreaElement, scope: () => string) {
    let previousScope: string | undefined;
    let restoredCommand: ReturnType<typeof input.commands.latest>;
    const retain = () => {
      const key = previousScope ?? scope();
      const content = readAttachmentContent(element);
      if (content) messageDrafts.set(key, content);
      else messageDrafts.delete(key);
      try {
        const storageKey = draftKey(key);
        if (content) sessionStorage.setItem(storageKey, content);
        else sessionStorage.removeItem(storageKey);
      } catch {
        /* Keep the visible draft when browser storage is unavailable. */
      }
    };
    const reset = () => queueMicrotask(retain);
    element.addEventListener("input", retain);
    element.form?.addEventListener("reset", reset);
    onCleanup(() => {
      retain();
      element.removeEventListener("input", retain);
      element.form?.removeEventListener("reset", reset);
    });

    function clearAcknowledgedRestoredDraft(key: string) {
      if (!restoredCommand || input.commands.latest(key)?.commandId === restoredCommand.commandId) {
        return;
      }
      if (readAttachmentContent(element) === restoredCommand.draft) {
        restoreAttachmentContent(element, "");
        retain();
        resizeComposer(element);
      }
      restoredCommand = undefined;
      setRestoredMessageScope(undefined);
    }

    function syncDraftForScope(key: string) {
      if (previousScope === key) {
        clearAcknowledgedRestoredDraft(key);
        return;
      }
      if (previousScope) retain();
      previousScope = key;
      restoredCommand = input.commands.latest(key);
      restoreAttachmentContent(
        element,
        messageDrafts.get(key) ?? readStoredDraft(key) ?? restoredCommand?.draft ?? "",
      );
      queueMicrotask(() => resizeComposer(element));
      setRestoredMessageScope(restoredCommand?.draft ? key : undefined);
    }

    createChangeEffect(
      () => [scope(), input.acknowledgements()] as const,
      ([key]) => {
        syncDraftForScope(key);
      },
    );
  }

  return {
    drafts: messageDrafts as ReadonlyMap<string, string>,
    restored: restoredMessageScope,
    bind: restoreMessageDraft,
    acknowledge: acknowledgeDraft,
  };
}

export interface ImplementationPreparation {
  projectID: string;
  ticketID: string;
  revisionID: string;
  reasoning: CodingReasoning | undefined;
  failure: string | undefined;
}

import type { DesktopCore } from "./kabiro-workspace-state";

export interface KabiroAgentStateDependencies {
  core: Pick<
    DesktopCore,
    "userID" | "signals" | "board" | "windowState" | "conversationSelection" | "permissions"
  >;
  sessionUserID: () => string;
  selectedChange: () => Change | undefined;
}

const idleAgentView: AgentView = {
  state: "idle",
  messages: [],
  messagesAvailable: true,
  sessionAvailable: false,
  runtimeConnected: false,
  stopPending: false,
  stopId: null,
};

function defaultStagingTarget(
  projectId: string,
  staging: RuntimeAttempt | undefined,
): RuntimeDockTarget {
  return staging
    ? {
        id: `staging:${projectId}`,
        label: t("desktop.staging"),
        detail: runtimeStateLabel(staging.state),
        attemptId: staging.id,
      }
    : {
        id: `staging:${projectId}`,
        label: t("desktop.staging"),
        detail: t("desktop.opensWhenSelected"),
        projectId,
      };
}

function appPreviewTarget(
  projectId: string,
  preview: AppPreview,
  staging: RuntimeAttempt | undefined,
): RuntimeDockTarget {
  const staged = !preview.attemptID || preview.attemptID === staging?.id;
  const detail = !preview.attemptID
    ? t("desktop.startsWhenSelected")
    : staged
      ? runtimeStateLabel(staging?.state ?? preview.state)
      : t("common.development");
  return {
    id: staged
      ? `staging:${projectId}:${preview.channel}`
      : `app:${preview.attemptID}:${preview.channel}`,
    label: preview.label,
    detail,
    ...(preview.attemptID ? { attemptId: preview.attemptID } : { projectId }),
    appChannel: preview.channel,
  };
}

export function createKabiroAgentState(dependencies: KabiroAgentStateDependencies) {
  const { userID, signals, board, windowState, conversationSelection, permissions } =
    dependencies.core;
  const [agent, setAgent] = createSignal<AgentView>({ ...idleAgentView });
  let lastAgentSnapshot: AgentSnapshot | undefined;
  const [observedAgentChangeID, setObservedAgentChangeID] = createSignal<string>();
  const agentReadFence = createAgentReadFence();
  const [agentActivityRevision, setAgentActivityRevision] = createSignal(0);

  const agentCommandIds = createAgentCommandIds();
  const [commandAcknowledgements, setCommandAcknowledgements] = createSignal(0);
  const pendingInterviewAnswers = new Map<string, InterviewAnswer>();
  const pendingCodingReasonings = new Map<
    string,
    { revisionID?: string | undefined; reasoning: CodingReasoning }
  >();
  const {
    drafts: messageDrafts,
    restored: restoredMessageScope,
    bind: restoreMessageDraft,
    acknowledge: acknowledgeMessageDraft,
  } = createComposerState({
    userID,
    commands: agentCommandIds,
    acknowledgements: commandAcknowledgements,
  });

  function agentCommandScope(
    kind: string,
    identity: string | null | undefined = signals.assistantTicketID(),
    projectID = signals.selectedProjectID(),
  ) {
    const context = conversationSelection.selected();
    return JSON.stringify([
      projectID,
      kind,
      identity ?? null,
      ...(context && context !== "original" ? [context] : []),
    ]);
  }

  function rememberInterviewAnswer(scope: string, answer: InterviewAnswer) {
    pendingInterviewAnswers.set(scope, answer);
  }

  function rememberCodingReasoning(
    scope: string,
    reasoning: CodingReasoning | undefined,
    revisionID?: string,
  ) {
    if (reasoning) pendingCodingReasonings.set(scope, { revisionID, reasoning });
    else pendingCodingReasonings.delete(scope);
  }

  function readCodingReasoning(scope: string, revisionID?: string): CodingReasoning | undefined {
    const entry = pendingCodingReasonings.get(scope);
    if (!entry) return undefined;
    return revisionID === undefined || entry.revisionID === revisionID
      ? entry.reasoning
      : undefined;
  }

  function acknowledgeCommand(scope: string, ...commandIds: string[]) {
    acknowledgeMessageDraft(scope, ...commandIds);
    if (agentCommandIds.forget(scope, ...commandIds)) {
      if (!agentCommandIds.latest(scope)) {
        pendingInterviewAnswers.delete(scope);
        pendingCodingReasonings.delete(scope);
      }
      setCommandAcknowledgements((value) => value + 1);
    }
  }

  function publishAgentView(
    changeID: string,
    view: AgentView,
    read?: ReturnType<typeof agentReadFence.beginRead>,
    historyRequested = true,
  ) {
    if (read && !agentReadFence.current(read)) return;
    if (!read) {
      agentReadFence.commandPublished();
      setAgentActivityRevision((revision) => revision + 1);
    }
    if (view.turn) {
      acknowledgeCommand(agentCommandScope("change-start", changeID), view.turn.commandId);
      acknowledgeCommand(agentCommandScope("change-prompt", changeID), view.turn.commandId);
      acknowledgeCommand(agentCommandScope("retry-review", changeID), view.turn.commandId);
      const prepared = signals.implementationPreparation();
      if (
        prepared &&
        prepared.projectID === signals.selectedProjectID() &&
        prepared.ticketID === signals.selectedTicketID() &&
        prepared.ticketID === signals.assistantTicketID() &&
        prepared.revisionID === signals.detail()?.revisions[0]?.id &&
        dependencies.selectedChange()?.id === changeID &&
        permissions.canDevelopProject() &&
        view.turn.engine === "opencode"
      ) {
        const scope = `implement:${prepared.ticketID}`;
        if (agentCommandIds.latest(scope)?.commandId === view.turn.commandId) {
          acknowledgeCommand(scope, view.turn.commandId);
          signals.setCorrectionTarget(changeID);
          signals.setImplementationPreparation(undefined);
        }
      }
    }
    lastAgentSnapshot = retainAgentActivity(lastAgentSnapshot, changeID, view, historyRequested);
    setAgent(lastAgentSnapshot.view);
    setObservedAgentChangeID(changeID);
  }

  function resetAgentView() {
    agentReadFence.commandPublished();
    setAgentActivityRevision((revision) => revision + 1);
    lastAgentSnapshot = undefined;
    setObservedAgentChangeID(undefined);
    setAgent({ ...idleAgentView });
  }

  function chosenCodingReasoning() {
    commandAcknowledgements();
    const changeID = dependencies.selectedChange()?.id;
    return changeID ? readCodingReasoning(agentCommandScope("change-start", changeID)) : undefined;
  }

  function acknowledgeConversation(value: ConversationView) {
    const messages: string[] = [];
    for (const entry of value.entries) {
      const commandId = entry.payload["commandId"];
      if (typeof commandId !== "string") continue;
      if (entry.kind === "user-message") messages.push(commandId);
      else if (entry.kind === "answer" && entry.inReplyToEntryId) {
        acknowledgeCommand(
          agentCommandScope("project-answer", entry.inReplyToEntryId, value.projectId),
          commandId,
        );
      }
    }
    if (messages.length)
      acknowledgeCommand(
        agentCommandScope("project-message", value.ticketId ?? null, value.projectId),
        ...messages,
      );
  }

  function restoredInterviewAnswer(questionEntryID: string) {
    return pendingInterviewAnswers.get(agentCommandScope("project-answer", questionEntryID));
  }

  // The Project's saved Change list already carries every merge and Promotion, so a queued
  // Delivery names its blocker without another read.
  const deliveryBlockFor = (change: Change | undefined) => {
    if (!change || !["delivering", "active"].includes(change.state)) return undefined;
    const block = deliveryBlocker(
      change,
      signals.changes().filter((candidate) => candidate.projectId === change.projectId),
    );
    if (!block) return undefined;
    const ticket = board.ticketList().find((candidate) => candidate.id === block.ticketId);
    return { reason: block.reason, title: ticket?.title ?? ticketReference(block.ticketId) };
  };

  const ideTargets = (): RuntimeDockTarget[] => {
    const project = board.selectedProject();
    if (!project || !permissions.canDevelopProject() || signals.lifecycleProjectID() !== project.id)
      return [];
    const userId = dependencies.sessionUserID();
    const liveAttempts = signals
      .attempts()
      .filter(
        (attempt) =>
          attempt.projectId === project.id &&
          ["personal", "ticket"].includes(attempt.runtimeKind ?? "") &&
          (attempt.workspaceKind !== "personal" || attempt.ownerUserId === userId) &&
          ["create-intended", "starting", "ready"].includes(attempt.state),
      );
    const targets: RuntimeDockTarget[] = liveAttempts.map((attempt) => {
      const change = attempt.changeId
        ? signals.changes().find((candidate) => candidate.id === attempt.changeId)
        : undefined;
      const ticket = change
        ? board.ticketList().find((candidate) => candidate.id === change.ticketId)
        : undefined;
      return {
        id:
          attempt.workspaceKind === "personal"
            ? `personal:${project.id}`
            : `change:${attempt.changeId}`,
        label:
          attempt.workspaceKind === "personal"
            ? t("desktop.myWorkspaceLower")
            : (ticket?.title ?? (change ? ticketReference(change.ticketId) : t("desktop.ticket"))),
        detail: runtimeStateLabel(attempt.state),
        attemptId: attempt.id,
        ...(attempt.changeId ? { changeId: attempt.changeId } : {}),
      };
    });
    if (!liveAttempts.some((attempt) => attempt.workspaceKind === "personal")) {
      targets.unshift({
        id: `personal:${project.id}`,
        label: t("desktop.myWorkspaceLower"),
        detail: t("desktop.startsOrResumesCompute"),
        projectId: project.id,
      });
    }
    for (const change of signals
      .changes()
      .filter(
        (candidate) =>
          candidate.projectId === project.id &&
          !["cancelled", "cancelling", "delivering", "delivered"].includes(candidate.state) &&
          !liveAttempts.some((attempt) => attempt.changeId === candidate.id),
      )) {
      const ticket = board.ticketList().find((candidate) => candidate.id === change.ticketId);
      targets.push({
        id: `change:${change.id}`,
        label: ticket?.title ?? ticketReference(change.ticketId),
        detail: t("desktop.openSource"),
        changeId: change.id,
      });
    }
    return targets;
  };

  const previewTargets = (): RuntimeDockTarget[] => {
    const project = board.selectedProject();
    if (!project || signals.lifecycleProjectID() !== project.id) return [];
    const staging = board.stagingRuntimeFor(project.id);
    const projectPreviews = signals
      .appPreviews()
      .filter((preview) => preview.projectID === project.id);
    const hasStagedApps = projectPreviews.some(
      (preview) => !preview.attemptID || preview.attemptID === staging?.id,
    );
    const targets: RuntimeDockTarget[] = hasStagedApps
      ? []
      : [defaultStagingTarget(project.id, staging)];
    for (const preview of projectPreviews) {
      targets.push(appPreviewTarget(project.id, preview, staging));
    }
    return targets.length ? targets : [defaultStagingTarget(project.id, undefined)];
  };

  let conversationScroll: ReturnType<typeof followConversation> | undefined;
  onCleanup(() => conversationScroll?.dispose());
  createEffect(conversationSelection.key, () => {
    conversationScroll?.reset();
  });

  // While the IDE of a Ticket's Change is on screen, the editor follows the agent's file edits.
  // The editor decides when to hold back, for example while the person is typing or scrolling.
  const agentFollower = createAgentFollower();
  createChangeEffect(
    () => ({ changeID: observedAgentChangeID(), messages: agent().messages }),
    ({ changeID, messages }) => {
      const target = agentFollower.next(changeID, messages);
      const tab = untrack(windowState.activeWorkspaceTab);
      if (
        !target ||
        !changeID ||
        !untrack(permissions.canDevelopProject) ||
        tab?.view !== "ide" ||
        tab.changeID !== changeID ||
        !tab.workspaceID ||
        untrack(signals.ideNavigation)
      )
        return;
      signals.setIDENavigation({
        id: crypto.randomUUID(),
        workspaceID: tab.workspaceID,
        path: target.path,
        kind: "follow",
        ...(target.line ? { line: target.line } : {}),
      });
    },
  );

  let observedProposalContext = "";
  let observedProposalID: string | undefined;
  createChangeEffect(
    () => ({
      key: conversationSelection.key(),
      proposal: signals.detail()?.proposal?.id,
    }),
    ({ key, proposal }) => {
      if (key !== observedProposalContext) {
        observedProposalContext = key;
        observedProposalID = proposal;
        return;
      }
      if (
        proposal &&
        proposal !== observedProposalID &&
        signals.clarificationOrigins.has(key) &&
        windowState.workspaceView() === "ticket"
      ) {
        windowState.setAgentOpen(false);
        signals.clarificationOrigins.delete(key);
      }
      observedProposalID = proposal;
    },
  );

  return {
    agent,
    setAgent,
    observedAgentChangeID,
    agentReadFence,
    agentActivityRevision,
    agentCommandIds,
    messageDrafts,
    restoredMessageScope,
    restoreMessageDraft,
    agentCommandScope,
    acknowledgeCommand,
    rememberInterviewAnswer,
    rememberCodingReasoning,
    readCodingReasoning,
    publishAgentView,
    resetAgentView,
    chosenCodingReasoning,
    acknowledgeConversation,
    restoredInterviewAnswer,
    deliveryBlockFor,
    ideTargets,
    previewTargets,
    get conversationScroll() {
      return conversationScroll;
    },
    set conversationScroll(value: ReturnType<typeof followConversation> | undefined) {
      conversationScroll = value;
    },
  };
}
