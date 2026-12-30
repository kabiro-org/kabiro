import { createSignal } from "solid-js";
import {
  type ContextItem,
  type InterviewQuestion,
  normalizeInterviewAnswer,
  type PlanningIntent,
} from "#domain/conversation";
import type { AgentView } from "../../agents/agent/contracts";
import { streamConversation } from "../../agents/conversations/client";
import type { ConversationView } from "../../agents/orchestrator/contracts";
import { isActiveTurnState } from "../../planning/tickets/client";
import { rpc } from "../../platform/rpc/client";
import { plainErrorMessage } from "../../shared/command-error";
import { resolvedLocale, type TranslationKey, t } from "../i18n/client";
import { runOptimistic } from "../realtime/reads";
import { playNotificationSound } from "../ui/notification-sound";
import type { createAssistantPresentation } from "./assistant-presentation";
import {
  type ComposerQueueEntry,
  normalizeContextItems,
  resolvePassiveContextItem,
} from "./companion-context";
import {
  conversationScopeKey as buildConversationScopeKey,
  clearDraftText,
  conversationScopePayload,
  createConversationState,
  draftTextSnapshot,
} from "./conversation-state";
import {
  activeOrchestratorConversationId,
  type DesktopShellContextValue,
  sessionSelectionKey,
} from "./desktop-space-state";
import type { DesktopCore } from "./kabiro";
import type { createKabiroAgentState } from "./kabiro-agent-state";
import { createConversationRead, type DesktopReads } from "./reads";

export async function dispatchQueuedMessage(
  shell: DesktopShellContextValue,
  entry: ComposerQueueEntry,
  stopCurrent = false,
) {
  const target = conversationCommandTarget(
    shell,
    entry.targetTicketId === undefined
      ? shell.assistantTicketID()
      : (entry.targetTicketId ?? undefined),
  );
  if (entry.isBuild) {
    if (stopCurrent && target.ticketID) await shell.commands.coding.stopAgent(target.ticketID);
    return void (await shell.commands.coding.sendBuildText(target, entry.text, undefined, {
      preserveComposer: true,
    }));
  }
  if (stopCurrent) await shell.commands.conversation.stopProjectTurn();
  await shell.commands.conversation.sendProjectMessage(
    target,
    entry.text,
    undefined,
    entry.contextItems,
    undefined,
    { preserveComposer: true },
  );
}

const TURN_NOTICE_KEYS: Record<string, TranslationKey> = {
  failed: "desktop.errSavedAgentFailed",
  stopped: "desktop.errSavedAgentStopped",
  pending: "desktop.errSavedAgentWorking",
  dispatching: "desktop.errSavedAgentWorking",
  running: "desktop.errSavedAgentWorking",
};
const OPEN_VIEW_TARGETS = new Set([
  "board",
  "ticket",
  "epic",
  "wiki",
  "ide",
  "preview",
  "settings",
]);
const PLANNING_PROMPTS: Record<PlanningIntent, string> = {
  "technical-planning": "Prepare the technical design for the saved product specification.",
  "requirements-interview": "Start a requirements interview for this Ticket.",
};

export type OrchestratorOpenViewHint = {
  readonly target: "board" | "ticket" | "epic" | "wiki" | "ide" | "preview" | "settings";
  readonly id?: string | undefined;
  readonly split?: boolean | undefined;
};

export function extractInterviewFormAnswer(event: SubmitEvent, question: InterviewQuestion) {
  event.preventDefault();
  const form = event.currentTarget as HTMLFormElement;
  const data = new FormData(form);
  const customText = String(data.get("custom") ?? "").trim();
  return {
    selectedOptionIds:
      question.type === "free-text" || (question.type === "single-select" && customText)
        ? []
        : data.getAll("option").map(String),
    customText,
  };
}

type StreamStart = (
  signal: AbortSignal,
) => Parameters<typeof streamConversation>[0] extends (s: AbortSignal) => infer R ? R : never;

async function executeStreamedTurn(opts: {
  convState: ReturnType<typeof createConversationState>;
  streamKey: string;
  start: StreamStart;
  provisionalUser?: { readonly commandId: string; readonly text: string } | undefined;
  isDisposed?: (() => boolean) | undefined;
  isCurrent: () => boolean;
  onAdmitted?: ((turnId: string) => void) | undefined;
  onBeforePublish?: (() => void) | undefined;
}) {
  if (opts.provisionalUser)
    opts.convState.publishProvisionalUserMessage(opts.streamKey, {
      ...opts.provisionalUser,
      createdAt: new Date().toISOString(),
      state: "sending",
    });
  let turnId: string | undefined;
  let streamedAnswer = "";
  const ac = new AbortController();
  const stream = opts.convState.trackStream(ac, opts.streamKey);
  try {
    const value = await streamConversation(opts.start, { signal: ac.signal }, (ev) => {
      if (opts.isDisposed?.()) return;
      if (ev.type === "admitted") {
        turnId = ev.turnId;
        stream.admit(ev.turnId);
        streamedAnswer = "";
        opts.onAdmitted?.(ev.turnId);
      } else if (ev.type === "complete") opts.convState.clearProvisional(opts.streamKey, turnId);
      else if (ev.type === "progress" && ev.turnId === turnId)
        opts.convState.publishProgress(opts.streamKey, ev.turnId, ev.progress);
      else if (ev.type === "answer" && ev.turnId === turnId) {
        streamedAnswer = ev.replace ? ev.delta : `${streamedAnswer}${ev.delta}`;
        opts.convState.publishProvisional(opts.streamKey, ev.turnId, streamedAnswer);
      }
    }).finally(stream.detach);
    opts.convState.clearProvisional(opts.streamKey, turnId);
    opts.onBeforePublish?.();
    if (opts.provisionalUser)
      opts.convState.clearProvisionalUserMessage(opts.streamKey, opts.provisionalUser.commandId);
    if (opts.isCurrent()) {
      opts.convState.publish(value);
    }
    return { value, turnId };
  } catch (cause) {
    opts.convState.clearProvisional(opts.streamKey, turnId);
    throw cause;
  }
}

export type StandaloneConversationTarget =
  | {
      readonly kind: "orchestrator";
      readonly sessionID?: string | undefined;
      readonly createNew?: boolean | undefined;
    }
  | { readonly kind: "ticket"; readonly ticketID: string };

export type ConversationCommandTarget = {
  readonly projectID: string;
  readonly scopeKey: string;
  readonly selectionID?: string | undefined;
  readonly ticketID: string | undefined;
  readonly conversationId?: string | undefined;
  readonly createNew?: boolean | undefined;
};

export function conversationDraftAdmission(
  text: string,
  scopes: readonly string[],
  onCleared: () => void,
  preserve = false,
) {
  const drafts = [...new Set(scopes)].map((scope) => ({
    scope,
    snapshot: draftTextSnapshot(scope),
  }));
  return () => {
    if (preserve) return;
    let cleared = false;
    for (const { scope, snapshot } of drafts)
      if (snapshot.text.trim() === text.trim() && clearDraftText(scope, snapshot)) cleared = true;
    if (cleared) onCleared();
  };
}

/** Target-bound lifecycle; hosts own chrome/navigation, never transport or recovery. */
export function createConversationCommandOwner(p: {
  convState: ReturnType<typeof createConversationState>;
  onError: (message: string) => void;
  isDisposed?: () => boolean;
  onResult?: (value: ConversationView, turnId: string | undefined) => void | Promise<void>;
}) {
  type Options = {
    isCurrent: () => boolean;
    onAdmitted?: () => void;
    clearDraft?: () => void;
  };
  const recover = async (
    target: ConversationCommandTarget,
    options: Options,
    commandId: string,
    admittedTurnID: string | undefined,
  ) => {
    if (!options.isCurrent()) return false;
    const refreshed = await rpc
      .getConversation({
        projectId: target.projectID,
        input: conversationScopePayload(target.ticketID, target.conversationId),
      })
      .catch(() => null);
    if (!refreshed || !options.isCurrent()) return false;
    p.convState.publish(refreshed);
    if (
      refreshed.turn?.commandId !== commandId &&
      !refreshed.entries.some((e) => e.payload["commandId"] === commandId)
    )
      return false;
    p.convState.clearProvisionalUserMessage(target.scopeKey, commandId);
    options.clearDraft?.();
    const turn = refreshed.turn;
    p.onError(
      turn?.commandId !== commandId
        ? t("desktop.errSavedAgentUnconfirmed")
        : turn.state === "completed"
          ? ""
          : t(TURN_NOTICE_KEYS[turn.state] ?? "desktop.errSavedAgentUnconfirmed"),
    );
    await p.onResult?.(
      refreshed,
      admittedTurnID ?? (turn?.commandId === commandId ? turn.id : undefined),
    );
    return true;
  };
  const run = async (
    target: ConversationCommandTarget,
    start: StreamStart,
    options: Options,
    commandId: string,
    provisionalUser?: { commandId: string; text: string },
  ) => {
    let admittedTurnID: string | undefined;
    try {
      const result = await executeStreamedTurn({
        convState: p.convState,
        streamKey: target.scopeKey,
        start,
        provisionalUser,
        isDisposed: p.isDisposed,
        isCurrent: options.isCurrent,
        onAdmitted: (turnID) => {
          admittedTurnID = turnID;
          options.clearDraft?.();
          options.onAdmitted?.();
        },
        onBeforePublish: options.clearDraft,
      });
      if (options.isCurrent()) await p.onResult?.(result.value, result.turnId);
    } catch (cause) {
      if (await recover(target, options, commandId, admittedTurnID)) return;
      if (provisionalUser) {
        if (options.isCurrent())
          p.convState.markProvisionalUserMessageFailed(target.scopeKey, provisionalUser.commandId);
        else p.convState.clearProvisionalUserMessage(target.scopeKey, provisionalUser.commandId);
      }
      throw cause;
    }
  };
  return {
    send(
      target: ConversationCommandTarget,
      text: string,
      options: Options & {
        intent?: PlanningIntent | undefined;
        contextItems?: readonly ContextItem[];
      },
    ) {
      const commandId = crypto.randomUUID();
      return run(
        target,
        (signal) =>
          rpc.sendConversationMessage(
            {
              id: target.projectID,
              input: {
                ...conversationScopePayload(target.ticketID, target.conversationId),
                ...(target.createNew ? { createNew: true } : {}),
                commandId,
                text,
                locale: resolvedLocale(),
                ...(options.intent ? { intent: options.intent } : {}),
                ...(options.contextItems?.length
                  ? { contextItems: [...options.contextItems] }
                  : {}),
              },
            },
            signal,
          ),
        options,
        commandId,
        options.intent ? undefined : { commandId, text },
      );
    },
    answer(
      target: ConversationCommandTarget,
      questionEntryId: string,
      answer: { selectedOptionIds: string[]; customText: string },
      options: Options,
    ) {
      const commandId = crypto.randomUUID();
      return run(
        target,
        (signal) =>
          rpc.answerConversationQuestion(
            {
              id: target.projectID,
              input: {
                ...conversationScopePayload(target.ticketID, target.conversationId),
                commandId,
                questionEntryId,
                answer,
                locale: resolvedLocale(),
              },
            },
            signal,
          ),
        options,
        commandId,
      );
    },
    async stop(target: ConversationCommandTarget, isCurrent: () => boolean) {
      const turn = p.convState.current()?.turn;
      const turnID = isActiveTurnState(turn?.state) ? turn?.id : p.convState.activeStreamTurnId();
      if (!turnID) return;
      try {
        const value = await rpc.stopConversationTurn({
          id: target.projectID,
          input: {
            turnId: turnID,
            ...conversationScopePayload(target.ticketID, target.conversationId),
          },
        });
        if (isCurrent()) {
          p.convState.clearProvisional(target.scopeKey, turnID);
          p.convState.publish(value);
        }
      } catch (cause) {
        if (isCurrent())
          p.onError(
            cause instanceof Error
              ? plainErrorMessage(cause.message)
              : t("desktop.errSavedAgentStopped"),
          );
      }
    },
  };
}

export function conversationCommandTarget(
  c: Pick<DesktopCore, "selectedProjectID" | "store" | "conversationState">,
  ticketID: string | undefined,
): ConversationCommandTarget {
  return {
    projectID: c.selectedProjectID() ?? "",
    scopeKey: buildConversationScopeKey(
      c.selectedProjectID(),
      ticketID,
      ticketID ? undefined : sessionSelectionKey(c.store.session),
    ),
    ticketID,
    selectionID: ticketID ? undefined : sessionSelectionKey(c.store.session),
    ...(!ticketID
      ? {
          conversationId: activeOrchestratorConversationId(
            c.store.session,
            c.conversationState.current(),
          ),
          ...(c.store.session.kind === "draft"
            ? { createNew: true, conversationId: c.store.session.id }
            : {}),
        }
      : {}),
  };
}

export function createStandaloneConversation(p: {
  projectID: () => string;
  target: () => StandaloneConversationTarget;
  onAdmittedSend: (text: string) => void;
  onSessionCreated: (id: string) => void;
  onSessionsChanged: () => void;
}) {
  const [error, setError] = createSignal("");
  const ids = () => {
    const tgt = p.target();
    return tgt.kind === "ticket"
      ? { ticketID: tgt.ticketID, sessionID: undefined, creatingNew: false }
      : { ticketID: undefined, sessionID: tgt.sessionID, creatingNew: Boolean(tgt.createNew) };
  };
  const scopeKey = () => buildConversationScopeKey(p.projectID(), ids().ticketID, ids().sessionID);
  const convQuery = createConversationRead({
    selectedProjectID: p.projectID,
    assistantTicketID: () => ids().ticketID,
    session: () =>
      ids().creatingNew
        ? { kind: "draft", id: ids().sessionID ?? "new" }
        : ids().sessionID
          ? { kind: "session", id: ids().sessionID as string }
          : { kind: "latest" },
    conversationActive: () => true,
    onSuccess: (v) => convState.onPublished(v),
  });
  const convState = createConversationState({
    scopeKey,
    current: convQuery.data,
    setCurrent: convQuery.mutate,
  });
  const busy = () =>
    convState.hasActiveStream() || isActiveTurnState(convQuery.data()?.turn?.state);
  const owner = createConversationCommandOwner({
    convState,
    onError: setError,
    onResult: (v) => {
      if (ids().creatingNew && v.id) p.onSessionCreated(v.id);
      p.onSessionsChanged();
    },
  });
  const target = (): ConversationCommandTarget => ({
    projectID: p.projectID(),
    scopeKey: scopeKey(),
    ticketID: ids().ticketID,
    conversationId: ids().ticketID
      ? undefined
      : (ids().sessionID ?? (ids().creatingNew ? crypto.randomUUID() : convQuery.data()?.id)),
    createNew: ids().creatingNew,
  });
  const isCurrent = (tgt: ConversationCommandTarget) =>
    scopeKey() === tgt.scopeKey &&
    Boolean(
      tgt.ticketID ||
        ids().sessionID ||
        tgt.createNew ||
        !tgt.conversationId ||
        convQuery.data()?.id === tgt.conversationId,
    );
  const run = async (tgt: ConversationCommandTarget, command: () => Promise<void>) => {
    setError("");
    try {
      await command();
    } catch (cause) {
      if (isCurrent(tgt))
        setError(
          cause instanceof Error
            ? plainErrorMessage(cause.message)
            : t("desktop.errSavedAgentFailed"),
        );
    }
  };
  return {
    error: () => error() || convQuery.error(),
    creatingNew: () => ids().creatingNew,
    scopeKey,
    convQuery,
    convState,
    busy,
    send(text: string) {
      if (!text || busy()) return;
      const tgt = target();
      return run(tgt, () =>
        owner.send(tgt, text, {
          isCurrent: () => isCurrent(tgt),
          clearDraft: conversationDraftAdmission(text, [tgt.scopeKey], () => {
            if (isCurrent(tgt)) p.onAdmittedSend(text);
          }),
        }),
      );
    },
    answer(questionEntryId: string, answer: { selectedOptionIds: string[]; customText: string }) {
      if (busy()) return;
      const tgt = target();
      return run(tgt, () =>
        owner.answer(tgt, questionEntryId, answer, { isCurrent: () => isCurrent(tgt) }),
      );
    },
    stop: () => {
      const tgt = target();
      return owner.stop(tgt, () => isCurrent(tgt));
    },
  };
}

function latestOpenViewHint(
  conversation: ConversationView,
  turnId: string | undefined,
  handled: Set<string>,
): OrchestratorOpenViewHint | undefined {
  if (!turnId) return undefined;
  for (let i = conversation.entries.length - 1; i >= 0; i--) {
    const entry = conversation.entries[i];
    if (!entry || handled.has(entry.id)) continue;
    const action = entry.payload["kabiroAction"] as
      | {
          kind?: unknown;
          turnId?: unknown;
          result?: { target?: unknown; id?: unknown; split?: unknown };
        }
      | undefined;
    const target = action?.result?.target;
    if (
      action?.kind !== "open-view" ||
      action.turnId !== turnId ||
      typeof target !== "string" ||
      !OPEN_VIEW_TARGETS.has(target)
    )
      continue;
    handled.add(entry.id);
    return {
      target: target as OrchestratorOpenViewHint["target"],
      ...(typeof action.result?.id === "string" ? { id: action.result.id } : {}),
      ...(typeof action.result?.split === "boolean" ? { split: action.result.split } : {}),
    };
  }
  return undefined;
}

export function createChatCommands(deps: {
  core: DesktopCore;
  agentState: ReturnType<typeof createKabiroAgentState>;
  presentation: ReturnType<typeof createAssistantPresentation>;
  reads: DesktopReads;
  onOpenView?: ((hint: OrchestratorOpenViewHint) => void) | undefined;
}) {
  const { core: c, agentState, presentation, reads } = deps;
  const handledOpenViews = new Set<string>();

  const currentConvID = (ticketID: string | undefined) =>
    ticketID
      ? undefined
      : activeOrchestratorConversationId(c.store.session, c.conversationState.current());
  const matchesScope = (projectID: string, ticketID: string | undefined, key: string) =>
    !c.isDisposed() &&
    c.selectedProjectID() === projectID &&
    c.assistantTicketID() === ticketID &&
    c.conversationScopeKey() === key;
  const failOrClearProvisional = (
    scopeKey: string,
    commandId: string | undefined,
    keep: boolean,
  ) => {
    if (!commandId) return;
    if (keep) c.conversationState.markProvisionalUserMessageFailed(scopeKey, commandId);
    else c.conversationState.clearProvisionalUserMessage(scopeKey, commandId);
  };

  const owner = createConversationCommandOwner({
    convState: c.conversationState,
    isDisposed: c.isDisposed,
    onError: c.setError,
    onResult: async (v, turnId) => {
      if (
        !v.ticketId &&
        v.id &&
        c.store.session.kind !== "latest" &&
        (c.store.session.kind !== "session" || c.store.session.id !== v.id)
      )
        c.setStore((s) => {
          s.session = { kind: "session", id: v.id };
        });
      c.reloadSessions();
      const hint = latestOpenViewHint(v, turnId, handledOpenViews);
      if (hint) deps.onOpenView?.(hint);
      if (v.ticketId) await reads.refreshTicketDetail(v.ticketId);
      if (v.turn?.state === "completed" && document.hidden) playNotificationSound("message");
    },
  });

  async function sendProjectMessage(
    target: ConversationCommandTarget,
    text: string,
    intent?: PlanningIntent,
    contextItemsOverride?: readonly ContextItem[],
    onAdmitted?: () => void,
    options?: {
      prevDraftScope?: string | undefined;
      preserveComposer?: boolean | undefined;
    },
  ): Promise<boolean> {
    const projectID = target.projectID;
    if (!projectID) return false;
    const ticketID = target.ticketID;
    const creatingNew = !ticketID && Boolean(target.createNew);
    const activeConvID = target.conversationId;
    const prevScope =
      options?.prevDraftScope ??
      agentState.agentCommandScope("project-message", ticketID ?? target.selectionID ?? null);
    const streamKey = target.scopeKey;
    const scope = agentState.agentCommandScope("project-message", ticketID ?? activeConvID ?? null);
    const passive = ticketID ? undefined : resolvePassiveContextItem(c);
    const pinnedItems = [...c.studio.pinnedContextItems()];
    const contextItems = normalizeContextItems(
      contextItemsOverride ?? [
        ...(passive && !c.studio.isPassiveDismissed(`${passive.kind}:${passive.id}`)
          ? [passive]
          : []),
        ...pinnedItems,
      ],
    );
    const isCurrent = () =>
      matchesScope(projectID, ticketID, streamKey) &&
      Boolean(
        ticketID ||
          c.store.session.kind !== "latest" ||
          !activeConvID ||
          currentConvID(ticketID) === activeConvID,
      );
    const clearDraft = conversationDraftAdmission(
      text,
      [scope, prevScope],
      () => {
        if (isCurrent()) {
          const currentPinned = c.studio.pinnedContextItems();
          if (
            currentPinned.length === pinnedItems.length &&
            currentPinned.every((item, index) => item === pinnedItems[index])
          )
            c.studio.clearPinnedContextItems();
          onAdmitted?.();
        }
      },
      options?.preserveComposer,
    );

    const result = await c.mutate(
      async () => {
        await owner.send(target, text, {
          isCurrent,
          intent,
          contextItems,
          onAdmitted: () => {
            if (isCurrent() && creatingNew && activeConvID)
              c.setStore((s) => {
                s.session = { kind: "session", id: activeConvID };
              });
            if (isCurrent() && !creatingNew)
              void reads.refreshConversation().catch(() => undefined);
          },
          clearDraft,
        });
      },
      isCurrent,
      streamKey,
    );

    return result.ok;
  }

  async function submitInterviewAnswer(
    questionEntryID: string,
    question: InterviewQuestion,
    answer: { selectedOptionIds: string[]; customText: string },
  ) {
    const [ticketID, projectID, contextKey] = [
      c.assistantTicketID(),
      c.selectedProjectID(),
      c.conversationScopeKey(),
    ];
    if (c.assistantPending() || !projectID) return;
    const isCurrent = () => matchesScope(projectID, ticketID, contextKey);
    const normalized = normalizeInterviewAnswer(question, answer);
    const pendingAnswer = {
      key: contextKey,
      questionID: questionEntryID,
      text: normalized.labels.join(", "),
      selectedOptionIds: normalized.selectedOptionIds,
    };
    c.setStore((s) => {
      s.pendingInterviewAnswer = pendingAnswer;
    });
    try {
      await c.mutate(
        () =>
          owner.answer(conversationCommandTarget(c, ticketID), questionEntryID, answer, {
            isCurrent,
            onAdmitted: () => {
              if (isCurrent()) void reads.refreshConversation().catch(() => undefined);
            },
          }),
        isCurrent,
        contextKey,
      );
    } finally {
      const cur = c.store.pendingInterviewAnswer;
      if (cur?.key === pendingAnswer.key && cur.questionID === pendingAnswer.questionID)
        c.setStore((s) => {
          s.pendingInterviewAnswer = undefined;
        });
    }
  }

  const isBuildActive = (changeID: string, key: string) =>
    presentation.threadChange()?.id === changeID && c.conversationScopeKey() === key;
  const publishIfSelected = (changeID: string, view: AgentView) =>
    presentation.threadChange()?.id === changeID && agentState.publishAgentView(changeID, view);

  return {
    conversation: {
      sendProjectMessage,
      submitInterviewAnswer,
      async stopProjectTurn() {
        const target = conversationCommandTarget(c, c.assistantTicketID());
        if (target.projectID)
          await owner.stop(target, () =>
            matchesScope(target.projectID, target.ticketID, target.scopeKey),
          );
      },
      async beginRequirementsInterview(
        intent: PlanningIntent = "requirements-interview",
        targetTicketID?: string,
      ) {
        const projectID = c.selectedProjectID();
        const ticketID = targetTicketID ?? c.selectedTicketID() ?? c.assistantTicketID();
        const matchedDetail = () => (c.detail()?.ticket.id === ticketID ? c.detail() : undefined);
        if (!projectID || !ticketID || (!targetTicketID && !matchedDetail())) return;
        c.windowState.setAgentOpen(true);
        if (c.assistantTicketID() !== ticketID) {
          c.setStore((s) => {
            s.chatTarget = { kind: "ticket", ticketID };
          });
          await reads.refreshConversation(projectID, ticketID).catch(() => undefined);
        }
        if (
          !c.assistantTicketID() ||
          c.assistantPending() ||
          (presentation.pendingInterview() && intent !== "technical-planning")
        )
          return;
        const current = matchedDetail();
        if (current && current.ticket.state !== "ready" && !presentation.threadChange()) {
          const moved = await c.mutate(
            async () => {
              const args = {
                projectId: current.ticket.projectId,
                ticketId: current.ticket.id,
                state: "ready" as const,
              };
              const applyMove = (
                b: NonNullable<ReturnType<typeof c.planning.boardQuery.data>>,
                tk: (typeof b.activeTickets)[number],
              ) => ({
                ...b,
                activeTickets: b.activeTickets.some((x) => x.id === tk.id)
                  ? b.activeTickets.map((x) => (x.id === tk.id ? tk : x))
                  : [tk, ...b.activeTickets],
                historyTickets: b.historyTickets.filter((x) => x.id !== tk.id),
                prerequisiteTickets: b.prerequisiteTickets.map((x) => (x.id === tk.id ? tk : x)),
              });
              await runOptimistic(
                c.planning.boardQuery,
                (before) => {
                  const found =
                    before.activeTickets.find((x) => x.id === args.ticketId) ??
                    before.historyTickets.find((x) => x.id === args.ticketId);
                  return found
                    ? applyMove(before, { ...found, state: args.state, updatedAt: Date.now() })
                    : undefined;
                },
                () => rpc.movePlanningTicket(args),
                applyMove,
              );
              await reads.refreshTicketDetail(current.ticket.id);
            },
            () => c.selectedProjectID() === current.ticket.projectId,
            `planning:move:${current.ticket.id}`,
          );
          if (!moved.ok) return;
        }
        if (c.selectedProjectID() === projectID && c.assistantTicketID() === ticketID)
          await sendProjectMessage(
            conversationCommandTarget(c, ticketID),
            PLANNING_PROMPTS[intent],
            intent,
          );
      },
      async answerInterview(
        event: SubmitEvent,
        questionEntryID: string,
        question: InterviewQuestion,
      ) {
        await submitInterviewAnswer(
          questionEntryID,
          question,
          extractInterviewFormAnswer(event, question),
        );
      },
    },
    coding: {
      async startAgent(text?: string) {
        const change = presentation.threadChange();
        if (c.assistantContextLoading() || !change) return;
        const [targetKey, trimmed] = [c.conversationScopeKey(), text?.trim()];
        await c.mutate(async () => {
          if (!isBuildActive(change.id, targetKey) || presentation.conversationMode() !== "build")
            return;
          publishIfSelected(
            change.id,
            await rpc.startCoding({ id: change.id, input: trimmed ? { text: trimmed } : {} }),
          );
          await reads.refreshLifecycleState();
        });
      },
      async stopAgent(changeID: string) {
        const projectID = c.selectedProjectID();
        const change = c.changes().find((ch) => ch.id === changeID && ch.projectId === projectID);
        if (change)
          await c.mutate(
            async () => agentState.publishAgentView(change.id, await rpc.stopCoding(change.id)),
            () =>
              c.selectedProjectID() === projectID &&
              (c.selectedTicketID() === changeID || c.assistantTicketID() === changeID),
            `stop-agent:${projectID}:${changeID}`,
          );
      },
      async takeOverAgent(changeID: string) {
        const projectID = c.selectedProjectID();
        const change = c.changes().find((ch) => ch.id === changeID && ch.projectId === projectID);
        if (!change) return false;
        const prev = agentState.agent(change.id);
        let ok = false;
        await c.mutate(
          async () => {
            agentState.publishAgentView(change.id, {
              ...prev,
              state: prev.commitSHA ? "committed" : "waiting",
              canRewind: prev.messages.some((m) => m.role === "user"),
              humanControl: {
                userId: c.userID,
                userName: "You",
                takenOverAt: new Date().toISOString(),
              },
            });
            try {
              agentState.publishAgentView(change.id, await rpc.takeOverCoding(change.id));
              ok = true;
            } catch (cause) {
              agentState.publishAgentView(change.id, prev);
              throw cause;
            }
          },
          () =>
            c.selectedProjectID() === projectID &&
            (c.selectedTicketID() === changeID || c.assistantTicketID() === changeID),
          `takeover-agent:${projectID}:${changeID}`,
        );
        return ok;
      },
      async handBackAgent(changeID: string, input?: { text?: string; commitMessage?: string }) {
        const projectID = c.selectedProjectID();
        const change = c.changes().find((ch) => ch.id === changeID && ch.projectId === projectID);
        if (!change) return false;
        const prev = agentState.agent(change.id);
        let ok = false;
        await c.mutate(
          async () => {
            agentState.publishAgentView(change.id, {
              ...prev,
              state: "working",
              canRewind: false,
              humanControl: undefined,
            });
            try {
              agentState.publishAgentView(
                change.id,
                await rpc.handBackCoding({
                  id: change.id,
                  input: {
                    commandId: crypto.randomUUID(),
                    ...(input?.text?.trim() ? { text: input.text.trim() } : {}),
                    ...(input?.commitMessage?.trim()
                      ? { commitMessage: input.commitMessage.trim() }
                      : {}),
                  },
                }),
              );
              ok = true;
            } catch (cause) {
              agentState.publishAgentView(change.id, prev);
              throw cause;
            }
          },
          () =>
            c.selectedProjectID() === projectID &&
            (c.selectedTicketID() === changeID || c.assistantTicketID() === changeID),
          `handback-agent:${projectID}:${changeID}`,
        );
        return ok;
      },
      async rewindAgent(changeID: string, messageId?: string) {
        const projectID = c.selectedProjectID();
        const change = c.changes().find((ch) => ch.id === changeID && ch.projectId === projectID);
        if (!change) return false;
        const prev = agentState.agent(change.id);
        let ok = false;
        await c.mutate(
          async () => {
            const cut = messageId ? prev.messages.findIndex((m) => m.id === messageId) : -1;
            if (cut >= 0)
              agentState.publishAgentView(change.id, {
                ...prev,
                messages: prev.messages.slice(0, cut),
                admittedMessages: undefined,
              });
            try {
              agentState.publishAgentView(
                change.id,
                await rpc.rewindCoding({
                  id: change.id,
                  input: messageId ? { messageId } : {},
                }),
              );
              ok = true;
            } catch (cause) {
              agentState.publishAgentView(change.id, prev);
              throw cause;
            }
          },
          () =>
            c.selectedProjectID() === projectID &&
            (c.selectedTicketID() === changeID || c.assistantTicketID() === changeID),
          `rewind-agent:${projectID}:${changeID}`,
        );
        return ok;
      },
      async submitTicketWorkspace(changeID: string, message?: string) {
        const projectID = c.selectedProjectID();
        const change = c.changes().find((ch) => ch.id === changeID && ch.projectId === projectID);
        if (!change) return false;
        const prev = agentState.agent(change.id);
        let ok = false;
        await c.mutate(
          async () => {
            agentState.publishAgentView(change.id, {
              ...prev,
              state: "committed",
              humanControl: undefined,
            });
            try {
              const res = await rpc.submitTicketWorkspace({
                id: change.id,
                input: message?.trim() ? { message: message.trim() } : {},
              });
              agentState.publishAgentView(change.id, {
                ...prev,
                state: "committed",
                commitSHA: res.commitSHA,
                humanControl: undefined,
              });
              ok = true;
            } catch (cause) {
              agentState.publishAgentView(change.id, prev);
              throw cause;
            }
          },
          () =>
            c.selectedProjectID() === projectID &&
            (c.selectedTicketID() === changeID || c.assistantTicketID() === changeID),
          `submit-ticket-ws:${projectID}:${changeID}`,
        );
        return ok;
      },
      async sendBuildText(
        target: ConversationCommandTarget,
        text: string,
        onAdmitted?: () => void,
        options?: { draftScope?: string; preserveComposer?: boolean },
      ): Promise<boolean> {
        const change = c
          .changes()
          .find((change) => change.id === target.ticketID && change.projectId === target.projectID);
        if (!change || !text) return false;
        const targetKey = buildConversationScopeKey(target.projectID, target.ticketID);
        const isCurrent = () => matchesScope(target.projectID, target.ticketID, targetKey);
        const draftScope = agentState.agentCommandScope("project-message", change.id);
        const targetDraft = draftTextSnapshot(draftScope);
        const previousDraft = options?.draftScope
          ? draftTextSnapshot(options.draftScope)
          : undefined;
        let ok = false;
        await c.mutate(
          async () => {
            const commandId = crypto.randomUUID();
            c.conversationState.publishProvisionalUserMessage(targetKey, {
              commandId,
              text,
              createdAt: new Date().toISOString(),
              state: "sending",
            });
            let value: AgentView;
            try {
              value = await rpc.sendCodingPrompt({ id: change.id, input: { commandId, text } });
            } catch (cause) {
              failOrClearProvisional(targetKey, commandId, isCurrent());
              throw cause;
            }
            const clearedTarget =
              !options?.preserveComposer &&
              targetDraft.text.trim() === text.trim() &&
              clearDraftText(draftScope, targetDraft);
            const clearedPrevious =
              !options?.preserveComposer &&
              options?.draftScope &&
              previousDraft?.text.trim() === text.trim() &&
              clearDraftText(options.draftScope, previousDraft);
            c.conversationState.clearProvisionalUserMessage(targetKey, commandId);
            if (isCurrent()) {
              agentState.publishAgentView(change.id, value);
              if (clearedTarget || clearedPrevious) onAdmitted?.();
            }
            ok = true;
          },
          isCurrent,
          targetKey,
        );
        return ok;
      },
    },
  };
}
