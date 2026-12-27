import {
  type ContextItem,
  type InterviewQuestion,
  normalizeInterviewAnswer,
  type PlanningIntent,
} from "#domain/conversation";
import type { AgentView } from "../../agents/agent/contracts";
import { streamConversation } from "../../agents/conversations/client";
import type { ConversationView } from "../../agents/orchestrator/contracts";
import type { Ticket } from "../../planning/tickets/contracts";
import { rpc } from "../../platform/rpc/client";
import { plainErrorMessage } from "../../shared/command-error";
import { resolvedLocale, type TranslationKey, t } from "../i18n/client";
import { playNotificationSound } from "../ui/notification-sound";
import type { createAssistantPresentation } from "./assistant-presentation";
import { clearDraftText } from "./chat-primitives";
import { normalizeContextItems, resolvePassiveContextItem } from "./companion-context";
import {
  conversationScopeKey as buildConversationScopeKey,
  type createConversationState,
} from "./conversation-state";
import {
  activeOrchestratorConversationId,
  selectedSessionId,
  sessionSelectionKey,
} from "./desktop-space-state";
import type { DesktopCore } from "./kabiro";
import type { createKabiroAgentState } from "./kabiro-agent-state";
import type { DesktopReads } from "./reads";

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
export const conversationScopePayload = (
  ticketID: string | undefined,
  conversationId?: string | undefined,
) => (ticketID ? { ticketId: ticketID } : conversationId ? { conversationId } : {});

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

export async function streamConversationTurn(opts: {
  convState: ReturnType<typeof createConversationState>;
  streamKey: string;
  start: (
    signal: AbortSignal,
  ) => Parameters<typeof streamConversation>[0] extends (s: AbortSignal) => infer R ? R : never;
  isDisposed?: (() => boolean) | undefined;
  onAdmitted?: ((turnId: string) => void) | undefined;
}) {
  let turnId: string | undefined;
  const ac = new AbortController();
  const detach = opts.convState.trackStream(ac, () => turnId);
  try {
    const value = await streamConversation(opts.start, { signal: ac.signal }, (ev) => {
      if (opts.isDisposed?.()) return;
      if (ev.type === "admitted") {
        turnId = ev.turnId;
        opts.onAdmitted?.(ev.turnId);
      } else if (ev.type === "complete") opts.convState.clearProvisional(opts.streamKey, turnId);
      else if (ev.type === "progress" && ev.turnId === turnId)
        opts.convState.publishProgress(opts.streamKey, ev.turnId, ev.progress);
      else if (ev.type === "answer" && ev.turnId === turnId)
        opts.convState.publishProvisional(opts.streamKey, ev.turnId, ev.text);
    }).finally(detach);
    return { value, turnId, aborted: ac.signal.aborted };
  } finally {
    opts.convState.clearProvisional(opts.streamKey, turnId);
  }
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
  moveTicket: (ticket: Ticket, state: "inbox" | "ready") => Promise<boolean>;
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

  async function runStreamedConversation(opts: {
    streamKey: string;
    isCurrent: () => boolean;
    start: (
      signal: AbortSignal,
    ) => Parameters<typeof streamConversation>[0] extends (s: AbortSignal) => infer R ? R : never;
    onAdmitted?: (turnId: string) => void;
    onBeforePublish?: () => void;
  }) {
    const { value, turnId } = await streamConversationTurn({
      convState: c.conversationState,
      streamKey: opts.streamKey,
      start: opts.start,
      isDisposed: c.isDisposed,
      onAdmitted: opts.onAdmitted,
    });
    opts.onBeforePublish?.();
    if (opts.isCurrent()) {
      if (
        !value.ticketId &&
        value.id &&
        (c.store.session.kind !== "session" || c.store.session.id !== value.id)
      )
        c.setStore((s) => {
          s.session = { kind: "session", id: value.id };
        });
      c.conversationState.publish(value);
      c.reloadSessions();
      const hint = latestOpenViewHint(value, turnId, handledOpenViews);
      if (hint) deps.onOpenView?.(hint);
      if (value.ticketId) await reads.refreshTicketDetail(value.ticketId);
    }
    if (value.turn?.state === "completed" && document.hidden) playNotificationSound("message");
  }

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
        if (!intent)
          c.conversationState.publishProvisionalUserMessage(streamKey, {
            commandId: cid,
            text,
            createdAt: new Date().toISOString(),
            state: "sending",
          });
        await runStreamedConversation({
          streamKey,
          isCurrent,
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
          onBeforePublish: () => {
            clearDraft();
            c.conversationState.clearProvisionalUserMessage(streamKey, cid);
          },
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
        try {
          const value = await rpc.stopConversationTurn({
            id: projectID,
            input: {
              turnId: turnID,
              ...conversationScopePayload(ticketID, currentConvID(ticketID)),
            },
          });
          if (
            !c.isDisposed() &&
            c.selectedProjectID() === projectID &&
            c.assistantTicketID() === ticketID
          ) {
            c.conversationState.clearProvisional(c.conversationScopeKey(), turnID);
            c.conversationState.publish(value);
          }
        } catch (cause) {
          c.setError(
            cause instanceof Error
              ? plainErrorMessage(cause.message)
              : t("desktop.errSavedAgentStopped"),
          );
        }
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
        if (
          current &&
          current.ticket.state !== "ready" &&
          !presentation.threadChange() &&
          !(await deps.moveTicket(current.ticket, "ready"))
        )
          return;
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
