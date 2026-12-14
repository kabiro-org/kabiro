import { createStickToBottom } from "@ui-sdk/core";
import type { Accessor } from "solid-js";
import { createMemo, createSignal, onCleanup, untrack } from "solid-js";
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
import { createChangeEffect } from "../../shared/change-effect";
import { type TranslationKey, t } from "../i18n/client";
import { resizeComposer } from "../ui/client";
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
  const element = event.currentTarget as HTMLTextAreaElement;
  const submitter = element.form?.querySelector<HTMLButtonElement>('button[type="submit"]');
  if (!element.disabled && element.value.trim() && submitter && !submitter.disabled)
    element.form?.requestSubmit(submitter);
}

export function followConversation(
  element: HTMLDivElement,
  options?: { onAtBottomChange?: ((atBottom: boolean) => void) | undefined },
) {
  const stick = createStickToBottom({
    threshold: 24,
    initial: true,
    ...(options?.onAtBottomChange
      ? {
          onChange: (state) => options.onAtBottomChange?.(state.following || state.atBottom),
        }
      : {}),
  });
  const disconnect = stick.connect(element);
  stick.scrollToBottom({ behavior: "instant" });
  return {
    reset() {
      options?.onAtBottomChange?.(true);
      stick.scrollToBottom({ behavior: "instant" });
    },
    scrollToBottom(behavior: ScrollBehavior = "smooth") {
      options?.onAtBottomChange?.(true);
      stick.scrollToBottom({ behavior });
    },
    dispose: disconnect,
  };
}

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
      const previous = pending.find((c) => c.scope === scope && c.input === input);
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
    latest: (scope: string) => pending.findLast((c) => c.scope === scope),
    forget(scope: string, ...commandIds: string[]) {
      const acknowledged = new Set(commandIds);
      let removed = false;
      for (let i = pending.length - 1; i >= 0; i--) {
        const entry = pending[i];
        if (entry && entry.scope === scope && acknowledged.has(entry.commandId)) {
          pending.splice(i, 1);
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

export function buildAgentStatus(view: AgentView) {
  if (view.stopPending) return t("desktop.agentStatusStopUnconfirmed");
  if (view.state === "stopped") return t("common.stopped");
  if (view.state === "working" && !view.runtimeConnected) {
    return t("desktop.agentStatusReconnecting");
  }
  const reviewKey = view.turn?.purpose === "review" ? REVIEW_STATUS_KEYS[view.state] : undefined;
  return t(reviewKey ?? STATUS_KEYS[view.state]);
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

export function buildAgentHint(view: AgentView) {
  if (view.stopPending) return t("desktop.agentHintStopPending");
  if (view.turn?.purpose === "review") {
    if (view.state === "working") {
      return t(
        view.runtimeConnected
          ? "desktop.agentHintReviewWorking"
          : "desktop.agentHintReviewReconnecting",
      );
    }
    if (view.state === "committed") return t("desktop.agentHintReviewFinished");
    if (view.state === "failed") {
      return t("desktop.agentHintReviewFailed");
    }
  }
  if (view.state === "working") {
    return t(
      view.runtimeConnected ? "desktop.agentHintWorking" : "desktop.agentHintWorkingReconnecting",
    );
  }
  if (view.state === "stopped") {
    return t(
      view.sessionAvailable
        ? "desktop.agentHintStoppedResumable"
        : "desktop.agentHintStoppedBeforeStart",
    );
  }
  if (view.state === "committed") return t("desktop.agentHintCommitted");
  if (view.state === "failed" && !buildAgentNeedsStart(view)) {
    return t("desktop.agentHintFailedContinuable");
  }
  return t(STATUS_KEYS[view.state]);
}

export function buildAgentEmptyMessage(view: AgentView) {
  if (view.stopPending) return t("desktop.agentEmptyStopPending");
  if (view.turn?.purpose === "review") return t("desktop.agentEmptyReview");
  return t(EMPTY_KEYS[view.state]);
}

export const buildAgentActivityStopped = (view: AgentView) =>
  view.state === "stopped" && view.runtimeState === "stopped" && !view.stopPending;

const TODO_TOOL_RE = /(?:^|_)(?:todowrite|todo_write|update_plan)$/;

export function latestAgentToolActivity(messages: AgentView["messages"]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (msg?.role !== "tool" || TODO_TOOL_RE.test(msg.activity?.name?.trim().toLowerCase() ?? "")) {
      continue;
    }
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

function createComposerState(input: {
  userID: string;
  commands: ReturnType<typeof createAgentCommandIds>;
  acknowledgements: Accessor<number>;
}) {
  const [restored, setRestored] = createSignal<string>();
  const drafts = new Map<string, string>();
  const draftKey = (scope: string) => `chat-draft:${input.userID}:${scope}`;
  const safeStorage = <T>(fn: () => T, fallback: T): T => {
    try {
      return fn();
    } catch {
      return fallback;
    }
  };

  function acknowledge(scope: string, ...commandIds: string[]) {
    const pending = input.commands.latest(scope);
    if (!pending?.draft || !commandIds.includes(pending.commandId)) return;
    if (drafts.get(scope) === pending.draft) drafts.delete(scope);
    safeStorage(() => {
      if (sessionStorage.getItem(draftKey(scope)) === pending.draft) {
        sessionStorage.removeItem(draftKey(scope));
      }
    }, undefined);
  }

  function bind(element: HTMLTextAreaElement, scope: () => string) {
    let previousScope: string | undefined;
    let restoredCommand: ReturnType<typeof input.commands.latest>;
    const retain = () => {
      const key = previousScope ?? scope();
      const content = readAttachmentContent(element);
      if (content) drafts.set(key, content);
      else drafts.delete(key);
      safeStorage(() => {
        if (content) sessionStorage.setItem(draftKey(key), content);
        else sessionStorage.removeItem(draftKey(key));
      }, undefined);
    };
    const reset = () => queueMicrotask(retain);
    element.addEventListener("input", retain);
    element.form?.addEventListener("reset", reset);
    onCleanup(() => {
      retain();
      element.removeEventListener("input", retain);
      element.form?.removeEventListener("reset", reset);
    });

    createChangeEffect(
      () => [scope(), input.acknowledgements()] as const,
      ([key]) => {
        if (previousScope === key) {
          if (
            restoredCommand &&
            input.commands.latest(key)?.commandId !== restoredCommand.commandId
          ) {
            if (readAttachmentContent(element) === restoredCommand.draft) {
              restoreAttachmentContent(element, "");
              retain();
              resizeComposer(element);
            }
            restoredCommand = undefined;
            setRestored(undefined);
          }
          return;
        }
        if (previousScope) retain();
        previousScope = key;
        restoredCommand = input.commands.latest(key);
        const stored = safeStorage(() => sessionStorage.getItem(draftKey(key)), null);
        restoreAttachmentContent(
          element,
          drafts.get(key) ?? stored ?? restoredCommand?.draft ?? "",
        );
        queueMicrotask(() => resizeComposer(element));
        setRestored(restoredCommand?.draft ? key : undefined);
      },
    );
  }

  return { drafts: drafts as ReadonlyMap<string, string>, restored, bind, acknowledge };
}

export interface ImplementationPreparation {
  projectID: string;
  ticketID: string;
  revisionID: string;
  reasoning: CodingReasoning | undefined;
  failure: string | undefined;
}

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

const defaultStagingTarget = (
  projectId: string,
  staging: RuntimeAttempt | undefined,
): RuntimeDockTarget =>
  staging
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

function appPreviewTarget(
  projectId: string,
  preview: AppPreview,
  staging: RuntimeAttempt | undefined,
): RuntimeDockTarget {
  const staged = !preview.attemptID || preview.attemptID === staging?.id;
  return {
    id: staged
      ? `staging:${projectId}:${preview.channel}`
      : `app:${preview.attemptID}:${preview.channel}`,
    label: preview.label,
    detail: !preview.attemptID
      ? t("desktop.startsWhenSelected")
      : staged
        ? runtimeStateLabel(staging?.state ?? preview.state)
        : t("common.development"),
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
  const composer = createComposerState({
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
    return entry && (revisionID === undefined || entry.revisionID === revisionID)
      ? entry.reasoning
      : undefined;
  }

  function acknowledgeCommand(scope: string, ...commandIds: string[]) {
    composer.acknowledge(scope, ...commandIds);
    if (!agentCommandIds.forget(scope, ...commandIds)) return;
    if (!agentCommandIds.latest(scope)) {
      pendingInterviewAnswers.delete(scope);
      pendingCodingReasonings.delete(scope);
    }
    setCommandAcknowledgements((v) => v + 1);
  }

  const agentFollower = createAgentFollower();
  function followAgentActivity(changeID: string | undefined, messages: AgentView["messages"]) {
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
      setAgentActivityRevision((r) => r + 1);
    }
    if (view.turn) {
      for (const kind of ["change-start", "change-prompt", "retry-review"]) {
        acknowledgeCommand(agentCommandScope(kind, changeID), view.turn.commandId);
      }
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
    followAgentActivity(changeID, lastAgentSnapshot.view.messages);
  }

  function resetAgentView() {
    agentReadFence.commandPublished();
    setAgentActivityRevision((r) => r + 1);
    lastAgentSnapshot = undefined;
    setObservedAgentChangeID(undefined);
    setAgent({ ...idleAgentView });
    agentFollower.next(undefined, []);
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
    if (messages.length) {
      acknowledgeCommand(
        agentCommandScope("project-message", value.ticketId ?? null, value.projectId),
        ...messages,
      );
    }
  }

  const deliveryBlockFor = (change: Change | undefined) => {
    if (!change || !["delivering", "active"].includes(change.state)) return undefined;
    const block = deliveryBlocker(
      change,
      signals.changes().filter((c) => c.projectId === change.projectId),
    );
    if (!block) return undefined;
    const ticket = board.ticketIndex().byID.get(block.ticketId);
    return { reason: block.reason, title: ticket?.title ?? ticketReference(block.ticketId) };
  };

  const ideTargets = createMemo<RuntimeDockTarget[]>(() => {
    const project = board.selectedProject();
    if (!project || !permissions.canDevelopProject() || signals.lifecycleProjectID() !== project.id)
      return [];
    const userId = dependencies.sessionUserID();
    const ticketsByID = board.ticketIndex().byID;
    const ticketTitle = (ticketId: string) =>
      ticketsByID.get(ticketId)?.title ?? ticketReference(ticketId);
    const allChanges = signals.changes();
    const changesByID = new Map<string, Change>();
    for (const change of allChanges) changesByID.set(change.id, change);
    const liveAttempts = signals
      .attempts()
      .filter(
        (a) =>
          a.projectId === project.id &&
          ["personal", "ticket"].includes(a.runtimeKind ?? "") &&
          (a.workspaceKind !== "personal" || a.ownerUserId === userId) &&
          ["starting", "ready"].includes(a.state),
      );
    let hasPersonalAttempt = false;
    const liveChangeIDs = new Set<string>();
    const targets: RuntimeDockTarget[] = liveAttempts.map((a) => {
      if (a.workspaceKind === "personal") hasPersonalAttempt = true;
      if (a.changeId) liveChangeIDs.add(a.changeId);
      const change = a.changeId ? changesByID.get(a.changeId) : undefined;
      return {
        id: a.workspaceKind === "personal" ? `personal:${project.id}` : `change:${a.changeId}`,
        label:
          a.workspaceKind === "personal"
            ? t("desktop.myWorkspaceLower")
            : change
              ? ticketTitle(change.ticketId)
              : t("desktop.ticket"),
        detail: runtimeStateLabel(a.state),
        attemptId: a.id,
        ...(a.changeId ? { changeId: a.changeId } : {}),
      };
    });
    if (!hasPersonalAttempt) {
      targets.unshift({
        id: `personal:${project.id}`,
        label: t("desktop.myWorkspaceLower"),
        detail: t("desktop.startsOrResumesCompute"),
        projectId: project.id,
      });
    }
    for (const change of allChanges) {
      if (
        change.projectId !== project.id ||
        ["cancelled", "cancelling", "delivering", "delivered"].includes(change.state) ||
        liveChangeIDs.has(change.id)
      )
        continue;
      targets.push({
        id: `change:${change.id}`,
        label: ticketTitle(change.ticketId),
        detail: t("desktop.openSource"),
        changeId: change.id,
      });
    }
    return targets;
  });

  const previewTargets = createMemo<RuntimeDockTarget[]>(() => {
    const project = board.selectedProject();
    if (!project || signals.lifecycleProjectID() !== project.id) return [];
    const staging = board.stagingRuntimeFor(project.id);
    const projectPreviews = signals.appPreviews().filter((p) => p.projectID === project.id);
    const hasStagedApps = projectPreviews.some((p) => !p.attemptID || p.attemptID === staging?.id);
    const targets = [
      ...(hasStagedApps ? [] : [defaultStagingTarget(project.id, staging)]),
      ...projectPreviews.map((p) => appPreviewTarget(project.id, p, staging)),
    ];
    return targets.length ? targets : [defaultStagingTarget(project.id, undefined)];
  });

  let conversationScroll: ReturnType<typeof followConversation> | undefined;
  onCleanup(() => conversationScroll?.dispose());

  let observedProposalContext = "";
  let observedProposalID: string | undefined;
  createChangeEffect(
    () => [conversationSelection.key(), signals.detail()?.proposal?.id] as const,
    ([key, proposal]) => {
      if (key !== observedProposalContext) {
        conversationScroll?.reset();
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
    messageDrafts: composer.drafts,
    restoredMessageScope: composer.restored,
    restoreMessageDraft: composer.bind,
    agentCommandScope,
    acknowledgeCommand,
    rememberInterviewAnswer: (scope: string, answer: InterviewAnswer) =>
      void pendingInterviewAnswers.set(scope, answer),
    rememberCodingReasoning,
    readCodingReasoning,
    publishAgentView,
    resetAgentView,
    chosenCodingReasoning: () => {
      commandAcknowledgements();
      const changeID = dependencies.selectedChange()?.id;
      return changeID
        ? readCodingReasoning(agentCommandScope("change-start", changeID))
        : undefined;
    },
    acknowledgeConversation,
    restoredInterviewAnswer: (questionEntryID: string) =>
      pendingInterviewAnswers.get(agentCommandScope("project-answer", questionEntryID)),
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
