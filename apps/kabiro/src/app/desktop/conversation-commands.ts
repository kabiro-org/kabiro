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
} from "./conversation-state";
import {
  activeOrchestratorConversationId,
  selectedSessionId,
  sessionSelectionKey,
} from "./desktop-space-state";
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
  const detach = opts.convState.trackStream(ac, () => turnId);
  try {
    const value = await streamConversation(opts.start, { signal: ac.signal }, (ev) => {
      if (opts.isDisposed?.()) return;
      if (ev.type === "admitted") {
        turnId = ev.turnId;
        streamedAnswer = "";
        opts.onAdmitted?.(ev.turnId);
      } else if (ev.type === "complete") opts.convState.clearProvisional(opts.streamKey, turnId);
      else if (ev.type === "progress" && ev.turnId === turnId)
        opts.convState.publishProgress(opts.streamKey, ev.turnId, ev.progress);
      else if (ev.type === "answer" && ev.turnId === turnId) {
        streamedAnswer = ev.replace ? ev.delta : `${streamedAnswer}${ev.delta}`;
        opts.convState.publishProvisional(opts.streamKey, ev.turnId, streamedAnswer);
      }
    }).finally(detach);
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
    opts.onError(
      cause instanceof Error ? plainErrorMessage(cause.message) : t("desktop.errSavedAgentStopped"),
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

export function createStandaloneConversation(p: {
  projectID: () => string;
  target: () => StandaloneConversationTarget;
  onAdmittedSend: () => void;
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
    setSyncError: setError,
    onSuccess: (v) => convState.onPublished(v),
  });
  const convState = createConversationState({
    scopeKey,
    current: convQuery.data,
    setCurrent: convQuery.mutate,
  });
  const busy = () =>
    Boolean(convState.activeStreamTurnId()) || isActiveTurnState(convQuery.data()?.turn?.state);
  const run = async (
    start: StreamStart,
    provisionalUser?: { readonly commandId: string; readonly text: string },
    notifyCreated?: boolean,
  ) => {
    setError("");
    const startKey = scopeKey();
    try {
      await executeStreamedTurn({
        convState,
        streamKey: startKey,
        start,
        provisionalUser,
        isCurrent: () => scopeKey() === startKey,
        onAdmitted: provisionalUser ? p.onAdmittedSend : undefined,
        onResult: (v) => {
          if (notifyCreated && v.id) p.onSessionCreated(v.id);
        },
      });
      p.onSessionsChanged();
    } catch (cause) {
      setError(
        cause instanceof Error
          ? plainErrorMessage(cause.message)
          : t("desktop.errSavedAgentFailed"),
      );
    }
  };
  return {
    error,
    creatingNew: () => ids().creatingNew,
    scopeKey,
    convQuery,
    convState,
    busy,
    send(text: string) {
      if (!text || busy()) return;
      const [{ ticketID, sessionID, creatingNew }, commandId] = [ids(), crypto.randomUUID()];
      const scope = creatingNew
        ? { createNew: true, conversationId: sessionID ?? crypto.randomUUID() }
        : conversationScopePayload(ticketID, sessionID);
      void run(
        (signal) =>
          rpc.sendConversationMessage(
            { id: p.projectID(), input: { commandId, text, locale: resolvedLocale(), ...scope } },
            signal,
          ),
        { commandId, text },
        creatingNew,
      );
    },
    answer(questionEntryId: string, answer: { selectedOptionIds: string[]; customText: string }) {
      if (busy()) return;
      const { ticketID, sessionID } = ids();
      void run((signal) =>
        rpc.answerConversationQuestion(
          {
            id: p.projectID(),
            input: {
              commandId: crypto.randomUUID(),
              questionEntryId,
              answer,
              locale: resolvedLocale(),
              ...conversationScopePayload(ticketID, sessionID),
            },
          },
          signal,
        ),
      );
    },
    stop: () =>
      void stopConversationTurn({
        projectID: p.projectID(),
        ticketID: ids().ticketID,
        conversationId: ids().sessionID,
        turnID: convQuery.data()?.turn?.id ?? convState.activeStreamTurnId(),
        convState,
        scopeKey,
        isCurrent: () => true,
        onError: setError,
      }),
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

  const resolveSendTarget = (options?: {
    ticketId?: string | null | undefined;
    createNew?: boolean | undefined;
    conversationId?: string | undefined;
  }) => {
    const ticketID =
      options && "ticketId" in options ? (options.ticketId ?? undefined) : c.assistantTicketID();
    const creatingNew = Boolean(
      !ticketID && (options?.createNew || c.store.session.kind === "draft"),
    );
    const activeConvID =
      options?.conversationId ??
      (creatingNew
        ? c.store.session.kind === "draft"
          ? c.store.session.id
          : crypto.randomUUID()
        : currentConvID(ticketID));
    if (creatingNew && activeConvID)
      c.setStore((s) => {
        s.session = { kind: "draft", id: activeConvID };
      });
    else if (!ticketID && activeConvID && selectedSessionId(c.store.session) !== activeConvID)
      c.setStore((s) => {
        s.session = { kind: "session", id: activeConvID };
      });
    return { ticketID, creatingNew, activeConvID };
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
    text: string,
    intent?: PlanningIntent,
    contextItemsOverride?: readonly ContextItem[],
    onAdmitted?: () => void,
    options?: {
      ticketId?: string | null | undefined;
      createNew?: boolean | undefined;
      conversationId?: string | undefined;
      prevDraftScope?: string | undefined;
      preserveComposer?: boolean | undefined;
    },
  ): Promise<boolean> {
    const projectID = c.selectedProjectID();
    if (!projectID) return false;
    const prevTicketID =
      options && "ticketId" in options ? (options.ticketId ?? undefined) : c.assistantTicketID();
    const prevScope =
      options?.prevDraftScope ??
      agentState.agentCommandScope(
        "project-message",
        prevTicketID ?? sessionSelectionKey(c.store.session) ?? null,
      );
    const { ticketID, creatingNew, activeConvID } = resolveSendTarget(options);
    const streamKey = buildConversationScopeKey(
      projectID,
      ticketID,
      ticketID ? undefined : activeConvID,
    );
    const scope = agentState.agentCommandScope("project-message", ticketID ?? activeConvID ?? null);
    const passive = ticketID ? undefined : resolvePassiveContextItem(c, projectID);
    const contextItems = normalizeContextItems(
      contextItemsOverride ?? [
        ...(passive && !c.studio.isPassiveDismissed(`${passive.kind}:${passive.id}`)
          ? [passive]
          : []),
        ...c.studio.pinnedContextItems(),
      ],
    );
    let [commandId, cleared] = [undefined as string | undefined, false];
    const isCurrent = () => matchesScope(projectID, ticketID, streamKey);
    const clearDraft = () => {
      if (cleared || options?.preserveComposer) return;
      cleared = true;
      clearDraftText(scope);
      if (prevScope !== scope) clearDraftText(prevScope);
      if (isCurrent()) {
        c.studio.clearPinnedContextItems();
        onAdmitted?.();
      }
    };

    const result = await c.mutate(
      async () => {
        await Promise.resolve();
        if (!isCurrent()) return;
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
            if (creatingNew && activeConvID)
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
                    ...conversationScopePayload(ticketID, currentConvID(ticketID)),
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
        await stopConversationTurn({
          projectID,
          ticketID,
          conversationId: currentConvID(ticketID),
          turnID,
          convState: c.conversationState,
          scopeKey: c.conversationScopeKey,
          isCurrent: () =>
            !c.isDisposed() &&
            c.selectedProjectID() === projectID &&
            c.assistantTicketID() === ticketID,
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
          await sendProjectMessage(PLANNING_PROMPTS[intent], intent);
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
      async sendBuildText(text: string, onAdmitted?: () => void): Promise<boolean> {
        const change = presentation.threadChange();
        if (c.assistantContextLoading() || !change || !text) return false;
        const targetKey = c.conversationScopeKey();
        let ok = false;
        await c.mutate(async () => {
          if (!isBuildActive(change.id, targetKey) || presentation.conversationMode() !== "build")
            return;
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
            failOrClearProvisional(targetKey, commandId, isBuildActive(change.id, targetKey));
            throw cause;
          }
          clearDraftText(agentState.agentCommandScope("project-message", change.id));
          c.conversationState.clearProvisionalUserMessage(targetKey, commandId);
          if (isBuildActive(change.id, targetKey)) {
            agentState.publishAgentView(change.id, value);
            onAdmitted?.();
          }
          ok = true;
        });
        return ok;
      },
    },
  };
}
