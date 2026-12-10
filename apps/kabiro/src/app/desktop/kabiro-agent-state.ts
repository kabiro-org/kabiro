import type { Accessor, Setter, SourceAccessor } from "solid-js";
import { createEffect, createSignal, onCleanup, untrack } from "solid-js";
import { z } from "zod";
import { interviewAnswerInput } from "#domain/conversation";
import { deliveryBlocker } from "#domain/interface";
import { type CodingReasoning, codingReasoningInput } from "#domain/models";
import type { AgentView } from "../../agents/agent/contracts";
import { createAgentFollower } from "../../agents/agent/follow-agent";
import type { ConversationView } from "../../agents/orchestrator/contracts";
import type { Change, Ticket } from "../../coding/change/contracts";
import { runtimeStateLabel } from "../../coding/runtime/client";
import type { AppPreview, RuntimeAttempt, RuntimeDockTarget } from "../../coding/runtime/contracts";
import type { ActivityNavigationRequest } from "../../coding/workspace/ide-messages";
import {
  readAttachmentContent,
  restoreAttachmentContent,
} from "../../planning/attachments/composer";
import { ticketReference } from "../../planning/projects/contracts";
import { plainErrorMessage } from "../../shared/command-error";
import type { WorkspaceTab, WorkspaceView } from "../../shared/workspace-tabs";
import { t } from "../i18n/client";
import { createChangeEffect } from "../realtime/reads";
import { type followConversation, resizeComposer } from "./assistant-interaction";
import type { DesktopProject, TicketDetail } from "./contracts";

const pendingCommandSchema = z.object({
  scope: z.string().min(1).max(500),
  input: z.string().max(80_000),
  commandId: z.uuid(),
  draft: z.string().max(12_000).optional(),
});
const journalSchema = z.array(pendingCommandSchema).max(50);

type RecoveryStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;
type PendingCommand = z.infer<typeof pendingCommandSchema>;

export function createAgentCommandIds(options: { userId: string; storage: RecoveryStorage }) {
  const key = `kabiro:agent-commands:${encodeURIComponent(options.userId)}`;
  function read(): PendingCommand[] {
    let value: string | null;
    try {
      value = options.storage.getItem(key);
    } catch {
      throw new Error("Browser recovery storage is unavailable. No agent request was sent.");
    }
    if (value === null) return [];
    try {
      if (value.length > 4_000_000) throw new Error("Oversized journal");
      return journalSchema.parse(JSON.parse(value));
    } catch {
      throw new Error("Browser recovery data is unreadable. New agent requests are blocked.");
    }
  }
  function write(commands: PendingCommand[]) {
    const encoded = JSON.stringify(commands);
    if (encoded.length > 4_000_000)
      throw new Error("Browser recovery data is full. Recover unconfirmed requests first.");
    try {
      if (commands.length) options.storage.setItem(key, encoded);
      else options.storage.removeItem(key);
    } catch {
      throw new Error(
        "Browser recovery storage is unavailable. Unconfirmed requests are retained.",
      );
    }
  }
  return {
    forInput(scope: string, input: string, draft?: string) {
      const pending = read();
      const previous = pending.find(
        (command) => command.scope === scope && command.input === input,
      );
      if (previous) return previous.commandId;
      if (pending.length >= 50)
        throw new Error("Too many unconfirmed agent requests. Recover existing work first.");
      const command = pendingCommandSchema.parse({
        scope,
        input,
        commandId: crypto.randomUUID(),
        ...(draft === undefined ? {} : { draft }),
      });
      write([...pending, command]);
      return command.commandId;
    },
    latest(scope: string) {
      return read().findLast((command) => command.scope === scope);
    },
    forget(scope: string, ...commandIds: string[]) {
      const pending = read();
      const acknowledged = new Set(commandIds);
      const remaining = pending.filter(
        (command) => command.scope !== scope || !acknowledged.has(command.commandId),
      );
      if (remaining.length === pending.length) return false;
      write(remaining);
      return true;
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
      return t("desktop.agentStatusIdle");
    case "starting":
      return t("desktop.agentStatusStarting");
    case "working":
      return t("desktop.agentStatusWorking");
    case "waiting":
      return t("desktop.agentStatusWaiting");
    case "stopped":
      return t("desktop.agentStatusStopped");
    case "failed":
      return t("desktop.agentStatusFailed");
    case "committed":
      return t("desktop.agentStatusCommitted");
  }
}

export function buildAgentStatus(view: AgentView) {
  if (view.stopPending) return t("desktop.agentStatusStopUnconfirmed");
  if (view.state === "stopped") return t("desktop.agentStatusStopped");
  if (view.commitOperation)
    return view.commitOperation.lastError
      ? t("desktop.agentStatusCommitUnconfirmed")
      : t("desktop.agentStatusSavingCommit");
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
  if (view.commitOperation)
    return view.commitOperation.lastError
      ? t("desktop.agentHintCommitUnconfirmed")
      : t("desktop.agentHintSavingCommit");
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
    !view.stopPending &&
    !view.commitOperation;
  return (
    view.state === "idle" ||
    (view.state === "failed" && !retainedFailure) ||
    (view.state === "stopped" && !view.sessionAvailable)
  );
}

export function buildAgentEmptyMessage(view: AgentView) {
  if (view.stopPending) return t("desktop.agentEmptyStopPending");
  if (view.commitOperation) return t("desktop.agentEmptyCommit");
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
  onError(message: string): void;
}) {
  const [restoredMessageScope, setRestoredMessageScope] = createSignal<string>();
  const messageDrafts = new Map<string, string>();
  const draftKey = (scope: string) => `chat-draft:${input.userID}:${scope}`;

  function acknowledgeDraft(scope: string, ...commandIds: string[]) {
    const pending = input.commands.latest(scope);
    if (!pending?.draft || !commandIds.includes(pending.commandId)) return;
    if (messageDrafts.get(scope) === pending.draft) messageDrafts.delete(scope);
    const storageKey = draftKey(scope);
    if (sessionStorage.getItem(storageKey) === pending.draft) sessionStorage.removeItem(storageKey);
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
        messageDrafts.get(key) ??
          sessionStorage.getItem(draftKey(key)) ??
          restoredCommand?.draft ??
          "",
      );
      queueMicrotask(() => resizeComposer(element));
      setRestoredMessageScope(restoredCommand?.draft ? key : undefined);
    }

    createChangeEffect(
      () => [scope(), input.acknowledgements()] as const,
      ([key]) => {
        try {
          syncDraftForScope(key);
        } catch (cause) {
          input.onError(
            cause instanceof Error
              ? plainErrorMessage(cause.message)
              : t("desktop.errBrowserRecoveryUnavailable"),
          );
        }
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

interface AgentRuntimeSignals {
  detail: Accessor<TicketDetail | undefined>;
  selectedChange: () => Change | undefined;
  selectedProject: Accessor<DesktopProject | undefined>;
  ticketList: Accessor<Ticket[]>;
  changes: Accessor<Change[]>;
  attempts: Accessor<RuntimeAttempt[]>;
  appPreviews: Accessor<AppPreview[]>;
  lifecycleProjectID: SourceAccessor<string | undefined>;
}

export interface KabiroAgentStateDependencies {
  initialUserID: string;
  sessionUserID: () => string;
  selectedProjectID: SourceAccessor<string | undefined>;
  selectedTicketID: SourceAccessor<string | undefined>;
  assistantTicketID: () => string | undefined;
  selectedConversation: () => string | undefined;
  assistantKey: () => string;
  canDevelopProject: () => boolean;
  runtime: AgentRuntimeSignals;
  stagingRuntimeFor: (projectID: string) => RuntimeAttempt | undefined;
  implementationPreparation: SourceAccessor<ImplementationPreparation | undefined>;
  setImplementationPreparation: Setter<ImplementationPreparation | undefined>;
  setCorrectionTarget: Setter<string | undefined>;
  setError: Setter<string>;
  activeWorkspaceTab: () => WorkspaceTab | undefined;
  workspaceView: () => WorkspaceView | undefined;
  ideNavigation: SourceAccessor<ActivityNavigationRequest | undefined>;
  setIDENavigation: Setter<ActivityNavigationRequest | undefined>;
  clarificationOrigins: Set<string>;
  setAgentOpen: (value: boolean | ((previous: boolean) => boolean)) => boolean;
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
      : t("desktop.development");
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
  const [agent, setAgent] = createSignal<AgentView>({ ...idleAgentView });
  let lastAgentSnapshot: AgentSnapshot | undefined;
  const [observedAgentChangeID, setObservedAgentChangeID] = createSignal<string>();
  const agentReadFence = createAgentReadFence();
  const [agentActivityRevision, setAgentActivityRevision] = createSignal(0);

  const agentCommandIds = createAgentCommandIds({
    userId: dependencies.initialUserID,
    storage: {
      getItem: (key) => window.sessionStorage.getItem(key),
      setItem: (key, value) => window.sessionStorage.setItem(key, value),
      removeItem: (key) => window.sessionStorage.removeItem(key),
    },
  });
  const [commandAcknowledgements, setCommandAcknowledgements] = createSignal(0);
  const {
    drafts: messageDrafts,
    restored: restoredMessageScope,
    bind: restoreMessageDraft,
    acknowledge: acknowledgeMessageDraft,
  } = createComposerState({
    userID: dependencies.initialUserID,
    commands: agentCommandIds,
    acknowledgements: commandAcknowledgements,
    onError: dependencies.setError,
  });

  function agentCommandScope(
    kind: string,
    identity: string | null | undefined = dependencies.assistantTicketID(),
    projectID = dependencies.selectedProjectID(),
  ) {
    const context = dependencies.selectedConversation();
    return JSON.stringify([
      projectID,
      kind,
      identity ?? null,
      ...(context && context !== "original" ? [context] : []),
    ]);
  }

  function acknowledgeCommand(scope: string, ...commandIds: string[]) {
    acknowledgeMessageDraft(scope, ...commandIds);
    if (agentCommandIds.forget(scope, ...commandIds))
      setCommandAcknowledgements((value) => value + 1);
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
    try {
      if (view.turn) {
        acknowledgeCommand(agentCommandScope("change-start", changeID), view.turn.commandId);
        acknowledgeCommand(agentCommandScope("change-prompt", changeID), view.turn.commandId);
        acknowledgeCommand(agentCommandScope("retry-review", changeID), view.turn.commandId);
        const prepared = dependencies.implementationPreparation();
        if (
          prepared &&
          prepared.projectID === dependencies.selectedProjectID() &&
          prepared.ticketID === dependencies.selectedTicketID() &&
          prepared.ticketID === dependencies.assistantTicketID() &&
          prepared.revisionID === dependencies.runtime.detail()?.revisions[0]?.id &&
          dependencies.runtime.selectedChange()?.id === changeID &&
          dependencies.canDevelopProject() &&
          view.turn.engine === "opencode"
        ) {
          const scope = `implement:${prepared.ticketID}`;
          if (agentCommandIds.latest(scope)?.commandId === view.turn.commandId) {
            acknowledgeCommand(scope, view.turn.commandId);
            dependencies.setCorrectionTarget(changeID);
            dependencies.setImplementationPreparation(undefined);
          }
        }
      }
    } catch (cause) {
      dependencies.setError(
        cause instanceof Error
          ? plainErrorMessage(cause.message)
          : t("desktop.errBrowserRecoveryUnavailable"),
      );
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
    const changeID = dependencies.runtime.selectedChange()?.id;
    if (!changeID) return undefined;
    try {
      const pending = agentCommandIds.latest(agentCommandScope("change-start", changeID));
      if (!pending) return undefined;
      const saved = z
        .object({
          changeID: z.literal(changeID),
          codingReasoning: codingReasoningInput.optional(),
        })
        .safeParse(JSON.parse(pending.input));
      return saved.success ? saved.data.codingReasoning : undefined;
    } catch {
      // Unreadable recovery storage still blocks admission in forInput.
      return undefined;
    }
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
    try {
      const pending = agentCommandIds.latest(agentCommandScope("project-answer", questionEntryID));
      if (!pending) return undefined;
      const input: unknown = JSON.parse(pending.input);
      if (!input || typeof input !== "object" || !("answer" in input)) return undefined;
      const parsed = interviewAnswerInput.safeParse(input.answer);
      return parsed.success ? parsed.data : undefined;
    } catch {
      return undefined;
    }
  }

  // The Project's saved Change list already carries every merge and Promotion, so a queued
  // Delivery names its blocker without another read.
  const deliveryBlockFor = (change: Change | undefined) => {
    if (!change || !["delivering", "active"].includes(change.state)) return undefined;
    const block = deliveryBlocker(
      change,
      dependencies.runtime
        .changes()
        .filter((candidate) => candidate.projectId === change.projectId),
    );
    if (!block) return undefined;
    const ticket = dependencies.runtime
      .ticketList()
      .find((candidate) => candidate.id === block.ticketId);
    return { reason: block.reason, title: ticket?.title ?? ticketReference(block.ticketId) };
  };

  const ideTargets = (): RuntimeDockTarget[] => {
    const project = dependencies.runtime.selectedProject();
    if (
      !project ||
      !dependencies.canDevelopProject() ||
      dependencies.runtime.lifecycleProjectID() !== project.id
    )
      return [];
    const userId = dependencies.sessionUserID();
    const liveAttempts = dependencies.runtime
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
        ? dependencies.runtime.changes().find((candidate) => candidate.id === attempt.changeId)
        : undefined;
      const ticket = change
        ? dependencies.runtime.ticketList().find((candidate) => candidate.id === change.ticketId)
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
    for (const change of dependencies.runtime
      .changes()
      .filter(
        (candidate) =>
          candidate.projectId === project.id &&
          !["cancelled", "cancelling", "delivering", "delivered"].includes(candidate.state) &&
          !liveAttempts.some((attempt) => attempt.changeId === candidate.id),
      )) {
      const ticket = dependencies.runtime
        .ticketList()
        .find((candidate) => candidate.id === change.ticketId);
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
    const project = dependencies.runtime.selectedProject();
    if (!project || dependencies.runtime.lifecycleProjectID() !== project.id) return [];
    const staging = dependencies.stagingRuntimeFor(project.id);
    const projectPreviews = dependencies.runtime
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
  createEffect(dependencies.assistantKey, () => {
    conversationScroll?.reset();
  });

  // While the IDE of a Ticket's Change is on screen, the editor follows the agent's file edits.
  // The editor decides when to hold back, for example while the person is typing or scrolling.
  const agentFollower = createAgentFollower();
  createChangeEffect(
    () => ({ changeID: observedAgentChangeID(), messages: agent().messages }),
    ({ changeID, messages }) => {
      const target = agentFollower.next(changeID, messages);
      const tab = untrack(dependencies.activeWorkspaceTab);
      if (
        !target ||
        !changeID ||
        !untrack(dependencies.canDevelopProject) ||
        tab?.view !== "ide" ||
        tab.changeID !== changeID ||
        !tab.workspaceID ||
        untrack(dependencies.ideNavigation)
      )
        return;
      dependencies.setIDENavigation({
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
      key: dependencies.assistantKey(),
      proposal: dependencies.runtime.detail()?.proposal?.id,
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
        dependencies.clarificationOrigins.has(key) &&
        dependencies.workspaceView() === "ticket"
      ) {
        dependencies.setAgentOpen(false);
        dependencies.clarificationOrigins.delete(key);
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
