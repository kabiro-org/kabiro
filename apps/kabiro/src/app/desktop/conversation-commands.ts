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
import { normalizeContextItems, resolvePassiveContextItem } from "./companion-context";
import {
  conversationScopeKey as buildConversationScopeKey,
  clearDraftText,
  conversationScopePayload,
  createConversationState,
  draftTextSnapshot,
} from "./conversation-state";
import { activeOrchestratorConversationId, sessionSelectionKey } from "./desktop-space-state";
import type { DesktopCore } from "./kabiro";
import type { createKabiroAgentState } from "./kabiro-agent-state";
import { createConversationRead, type DesktopReads } from "./reads";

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
  clearProvisionalOnError?: boolean | undefined;
  isDisposed?: (() => boolean) | undefined;
  isCurrent: () => boolean;
  onAdmitted?: ((turnId: string) => void) | undefined;
  onBeforePublish?: (() => void) | undefined;
  onResult?: ((value: ConversationView, turnId: string | undefined) => void) | undefined;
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
      opts.onResult?.(value, turnId);
      opts.convState.publish(value);
    }
    return { value, turnId };
  } catch (cause) {
    opts.convState.clearProvisional(opts.streamKey, turnId);
    if (opts.provisionalUser && opts.clearProvisionalOnError !== false)
      opts.convState.clearProvisionalUserMessage(opts.streamKey, opts.provisionalUser.commandId);
    throw cause;
  }
}

async function stopConversationTurn(opts: {
  projectID: string;
  ticketID?: string | undefined;
  conversationId?: string | undefined;
  turnID: string | undefined;
  convState: ReturnType<typeof createConversationState>;
  scopeKey: () => string;
  isCurrent: () => boolean;
  onError: (message: string) => void;
}) {
  if (!opts.turnID) return;
  try {
    const value = await rpc.stopConversationTurn({
      id: opts.projectID,
      input: {
        turnId: opts.turnID,
        ...conversationScopePayload(opts.ticketID, opts.conversationId),
      },
    });
    if (opts.isCurrent()) {
      opts.convState.clearProvisional(opts.scopeKey(), opts.turnID);
      opts.convState.publish(value);
    }
  } catch (cause) {
    if (opts.isCurrent())
      opts.onError(
        cause instanceof Error
          ? plainErrorMessage(cause.message)
          : t("desktop.errSavedAgentStopped"),
      );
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
  const run = async (
    target: ConversationCommandTarget,
    start: StreamStart,
    provisionalUser?: { readonly commandId: string; readonly text: string },
    notifyCreated?: boolean,
  ) => {
    setError("");
    const startKey = target.scopeKey;
    const draftSnapshot = draftTextSnapshot(startKey);
    const isCurrent = () =>
      scopeKey() === startKey &&
      Boolean(
        target.ticketID ||
          ids().sessionID ||
          target.createNew ||
          !target.conversationId ||
          convQuery.data()?.id === target.conversationId,
      );
    try {
      await executeStreamedTurn({
        convState,
        streamKey: startKey,
        start,
        provisionalUser,
        isCurrent,
        onAdmitted: provisionalUser
          ? () => {
              if (
                isCurrent() &&
                draftSnapshot.text.trim() === provisionalUser.text.trim() &&
                clearDraftText(startKey, draftSnapshot)
              )
                p.onAdmittedSend(provisionalUser.text);
            }
          : undefined,
        onResult: (v) => {
          if (notifyCreated && v.id) p.onSessionCreated(v.id);
        },
      });
      p.onSessionsChanged();
    } catch (cause) {
      if (isCurrent())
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
      const [{ ticketID, sessionID, creatingNew }, commandId] = [ids(), crypto.randomUUID()];
      const conversationId = ticketID
        ? undefined
        : creatingNew
          ? (sessionID ?? crypto.randomUUID())
          : (sessionID ?? convQuery.data()?.id);
      const target = {
        projectID: p.projectID(),
        scopeKey: scopeKey(),
        ticketID,
        conversationId,
        createNew: creatingNew,
      };
      const scope = creatingNew
        ? { createNew: true, conversationId }
        : conversationScopePayload(ticketID, conversationId);
      void run(
        target,
        (signal) =>
          rpc.sendConversationMessage(
            {
              id: target.projectID,
              input: { commandId, text, locale: resolvedLocale(), ...scope },
            },
            signal,
          ),
        { commandId, text },
        creatingNew,
      );
    },
    answer(questionEntryId: string, answer: { selectedOptionIds: string[]; customText: string }) {
      if (busy()) return;
      const { ticketID, sessionID } = ids();
      const conversationId = ticketID ? undefined : (sessionID ?? convQuery.data()?.id);
      const target = { projectID: p.projectID(), scopeKey: scopeKey(), ticketID, conversationId };
      void run(target, (signal) =>
        rpc.answerConversationQuestion(
          {
            id: target.projectID,
            input: {
              commandId: crypto.randomUUID(),
              questionEntryId,
              answer,
              locale: resolvedLocale(),
              ...conversationScopePayload(ticketID, conversationId),
            },
          },
          signal,
        ),
      );
    },
    stop: () => {
      const startKey = scopeKey();
      const conversationId = ids().sessionID ?? convQuery.data()?.id;
      void stopConversationTurn({
        projectID: p.projectID(),
        ticketID: ids().ticketID,
        conversationId,
        turnID: convQuery.data()?.turn?.id ?? convState.activeStreamTurnId(),
        convState,
        scopeKey: () => startKey,
        isCurrent: () =>
          scopeKey() === startKey &&
          Boolean(
            ids().ticketID ||
              ids().sessionID ||
              !conversationId ||
              convQuery.data()?.id === conversationId,
          ),
        onError: setError,
      });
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

  const runStreamedConversation = async (opts: {
    streamKey: string;
    isCurrent: () => boolean;
    start: StreamStart;
    provisionalUser?: { readonly commandId: string; readonly text: string } | undefined;
    onAdmitted?: (turnId: string) => void;
    onBeforePublish?: () => void;
  }) => {
    const { value, turnId } = await executeStreamedTurn({
      ...opts,
      convState: c.conversationState,
      isDisposed: c.isDisposed,
      clearProvisionalOnError: false,
      onResult: (v) => {
        if (
          !v.ticketId &&
          v.id &&
          c.store.session.kind !== "latest" &&
          (c.store.session.kind !== "session" || c.store.session.id !== v.id)
        )
          c.setStore((s) => {
            s.session = { kind: "session", id: v.id };
          });
      },
    });
    if (opts.isCurrent()) {
      c.reloadSessions();
      const hint = latestOpenViewHint(value, turnId, handledOpenViews);
      if (hint) deps.onOpenView?.(hint);
      if (value.ticketId) await reads.refreshTicketDetail(value.ticketId);
    }
    if (value.turn?.state === "completed" && document.hidden) playNotificationSound("message");
  };

  async function recoverSend(opts: {
    projectID: string;
    ticketID: string | undefined;
    activeConvID: string | undefined;
    streamKey: string;
    commandId: string | undefined;
    isCurrent: () => boolean;
    clearDraft: () => void;
  }) {
    const refreshed = opts.isCurrent()
      ? await rpc
          .getConversation({
            projectId: opts.projectID,
            input: conversationScopePayload(opts.ticketID, opts.activeConvID),
          })
          .catch(() => null)
      : null;
    if (refreshed && opts.isCurrent()) {
      c.conversationState.publish(refreshed);
      if (
        opts.commandId &&
        refreshed.entries.some(
          (e) => e.kind === "user-message" && e.payload["commandId"] === opts.commandId,
        )
      ) {
        c.conversationState.clearProvisionalUserMessage(opts.streamKey, opts.commandId);
        opts.clearDraft();
        const turn = refreshed.turn;
        c.setError(
          turn?.commandId !== opts.commandId
            ? t("desktop.errSavedAgentUnconfirmed")
            : turn.state === "completed"
              ? ""
              : t(TURN_NOTICE_KEYS[turn.state] ?? "desktop.errSavedAgentUnconfirmed"),
        );
        return true;
      }
    }
    failOrClearProvisional(opts.streamKey, opts.commandId, opts.isCurrent());
    return false;
  }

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
    let commandId: string | undefined;
    const isCurrent = () =>
      matchesScope(projectID, ticketID, streamKey) &&
      Boolean(
        ticketID ||
          c.store.session.kind !== "latest" ||
          !activeConvID ||
          currentConvID(ticketID) === activeConvID,
      );
    const targetDraft = draftTextSnapshot(scope);
    const previousDraft = draftTextSnapshot(prevScope);
    const clearDraft = () => {
      if (options?.preserveComposer) return;
      const clearedTarget =
        targetDraft.text.trim() === text.trim() && clearDraftText(scope, targetDraft);
      const clearedPrevious =
        prevScope !== scope &&
        previousDraft.text.trim() === text.trim() &&
        clearDraftText(prevScope, previousDraft);
      if (isCurrent() && (clearedTarget || clearedPrevious)) {
        const currentPinned = c.studio.pinnedContextItems();
        if (
          currentPinned.length === pinnedItems.length &&
          currentPinned.every((item, index) => item === pinnedItems[index])
        )
          c.studio.clearPinnedContextItems();
        onAdmitted?.();
      }
    };

    const result = await c.mutate(
      async () => {
        const cid = crypto.randomUUID();
        commandId = cid;
        await runStreamedConversation({
          streamKey,
          isCurrent,
          provisionalUser: intent ? undefined : { commandId: cid, text },
          start: (signal) =>
            rpc.sendConversationMessage(
              {
                id: projectID,
                input: {
                  ...conversationScopePayload(ticketID, activeConvID),
                  ...(creatingNew ? { createNew: true } : {}),
                  text,
                  commandId: cid,
                  locale: resolvedLocale(),
                  ...(intent ? { intent } : {}),
                  ...(contextItems.length ? { contextItems } : {}),
                },
              },
              signal,
            ),
          onAdmitted: () => {
            if (isCurrent() && creatingNew && activeConvID)
              c.setStore((s) => {
                s.session = { kind: "session", id: activeConvID };
              });
            clearDraft();
            if (isCurrent() && !creatingNew)
              void reads.refreshConversation().catch(() => undefined);
          },
          onBeforePublish: clearDraft,
        });
      },
      isCurrent,
      streamKey,
    );

    if (result.ok) {
      if (commandId) c.conversationState.clearProvisionalUserMessage(streamKey, commandId);
      return true;
    }
    return recoverSend({
      projectID,
      ticketID,
      activeConvID,
      streamKey,
      commandId,
      isCurrent,
      clearDraft,
    });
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
    const conversationId = currentConvID(ticketID);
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
          runStreamedConversation({
            streamKey: contextKey,
            isCurrent,
            start: (signal) =>
              rpc.answerConversationQuestion(
                {
                  id: projectID,
                  input: {
                    ...conversationScopePayload(ticketID, conversationId),
                    questionEntryId: questionEntryID,
                    commandId: crypto.randomUUID(),
                    answer,
                    locale: resolvedLocale(),
                  },
                },
                signal,
              ),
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
        const projectID = c.selectedProjectID();
        const turn = c.conversationState.current()?.turn;
        const turnID =
          turn && ["pending", "dispatching", "running"].includes(turn.state)
            ? turn.id
            : c.conversationState.activeStreamTurnId();
        if (!projectID || !turnID) return;
        const ticketID = c.assistantTicketID();
        const contextKey = c.conversationScopeKey();
        await stopConversationTurn({
          projectID,
          ticketID,
          conversationId: currentConvID(ticketID),
          turnID,
          convState: c.conversationState,
          scopeKey: () => contextKey,
          isCurrent: () => matchesScope(projectID, ticketID, contextKey),
          onError: c.setError,
        });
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
      async stopAgent() {
        const change = presentation.threadChange();
        if (change)
          await c.mutate(async () => publishIfSelected(change.id, await rpc.stopCoding(change.id)));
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
