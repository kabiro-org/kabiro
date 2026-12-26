import {
  type InterviewQuestion,
  normalizeInterviewAnswer,
  type PlanningIntent,
  type StudioFocus,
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
import { conversationScopeKey as buildConversationScopeKey } from "./conversation-state";
import { selectedSessionId } from "./desktop-space-state";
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
export type OrchestratorOpenViewHint = {
  readonly target: "board" | "ticket" | "epic" | "wiki" | "ide" | "preview" | "settings";
  readonly id?: string | undefined;
  readonly split?: boolean | undefined;
};

export const conversationScopePayload = (
  ticketID: string | undefined,
  conversationId?: string | undefined,
) => ({
  ...(ticketID ? { ticketId: ticketID } : conversationId ? { conversationId } : {}),
});

const PLANNING_PROMPTS: Record<PlanningIntent, string> = {
  "technical-planning": "Prepare the technical design for the saved product specification.",
  "requirements-interview": "Start a requirements interview for this Ticket.",
};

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

const savedResponseNotice = (turn: ConversationView["turn"], commandID: string) =>
  turn?.commandId !== commandID
    ? t("desktop.errSavedAgentUnconfirmed")
    : turn.state === "completed"
      ? ""
      : t(TURN_NOTICE_KEYS[turn.state] ?? "desktop.errSavedAgentUnconfirmed");

export function createChatCommands(deps: {
  core: DesktopCore;
  agentState: ReturnType<typeof createKabiroAgentState>;
  presentation: ReturnType<typeof createAssistantPresentation>;
  reads: DesktopReads;
  moveTicket: (ticket: Ticket, state: "inbox" | "ready") => Promise<boolean>;
  onOpenView?: ((hint: OrchestratorOpenViewHint) => void) | undefined;
}) {
  const {
    store,
    setStore,
    selectedProjectID,
    selectedTicketID,
    assistantTicketID,
    detail,
    clarificationOrigins,
    studio,
    windowState,
    conversationScopeKey,
    conversationState,
    isDisposed,
    mutate,
    setError,
    assistantContextLoading,
    assistantPending,
  } = deps.core;
  const { agentState, presentation, reads } = deps;
  const handledOpenViews = new Set<string>();

  const failOrClearProvisional = (
    scopeKey: string,
    commandId: string | undefined,
    keepFailed: boolean,
  ) => {
    if (!commandId) return;
    if (keepFailed) conversationState.markProvisionalUserMessageFailed(scopeKey, commandId);
    else conversationState.clearProvisionalUserMessage(scopeKey, commandId);
  };

  async function publishConv(value: ConversationView, streamTurnId?: string) {
    if (
      !value.ticketId &&
      value.id &&
      (store.session.kind !== "session" || store.session.id !== value.id)
    ) {
      setStore((s) => {
        s.session = { kind: "session", id: value.id };
      });
    }
    conversationState.publish(value);
    deps.core.reloadSessions();
    const hint = latestOpenViewHint(value, streamTurnId, handledOpenViews);
    if (hint) deps.onOpenView?.(hint);
    if (value.ticketId) await reads.refreshTicketDetail(value.ticketId);
  }

  async function recoverSend(opts: {
    projectID: string;
    ticketID: string | undefined;
    conversationId: string | undefined;
    streamKey: string;
    commandId: string | undefined;
    isCurrent: () => boolean;
    clearDraft: () => void;
  }) {
    const refreshed = opts.isCurrent()
      ? await rpc
          .getConversation({
            projectId: opts.projectID,
            input: conversationScopePayload(opts.ticketID, opts.conversationId),
          })
          .catch(() => null)
      : null;
    if (refreshed && opts.isCurrent()) {
      conversationState.publish(refreshed);
      const cmdId = opts.commandId;
      const admitted =
        cmdId &&
        refreshed.entries.some(
          (e) => e.kind === "user-message" && e.payload["commandId"] === cmdId,
        );
      if (admitted) {
        conversationState.clearProvisionalUserMessage(opts.streamKey, cmdId);
        opts.clearDraft();
        setError(savedResponseNotice(refreshed.turn, cmdId));
        return true;
      }
    }
    failOrClearProvisional(opts.streamKey, opts.commandId, opts.isCurrent());
    return false;
  }

  const resolveSendTarget = (options?: {
    ticketId?: string | null | undefined;
    createNew?: boolean | undefined;
    conversationId?: string | undefined;
  }) => {
    const ticketID =
      options && "ticketId" in options ? (options.ticketId ?? undefined) : assistantTicketID();
    const creatingNew = Boolean(
      !ticketID && (options?.createNew || store.session.kind === "draft"),
    );
    const activeConvID =
      options?.conversationId ??
      (creatingNew
        ? ((store.session.kind === "draft" ? store.session.id : undefined) ?? crypto.randomUUID())
        : ticketID
          ? undefined
          : (selectedSessionId(store.session) ?? conversationState.current()?.id));
    if (creatingNew && activeConvID) {
      setStore((s) => {
        s.session = { kind: "draft", id: activeConvID };
      });
    }
    return { ticketID, creatingNew, activeConvID };
  };

  async function sendProjectMessage(
    text: string,
    intent?: PlanningIntent,
    studioFocusOverride?: StudioFocus,
    onAdmitted?: () => void,
    options?: {
      ticketId?: string | null | undefined;
      createNew?: boolean | undefined;
      conversationId?: string | undefined;
    },
  ): Promise<boolean> {
    const projectID = selectedProjectID();
    if (!projectID) return false;
    const { ticketID, creatingNew, activeConvID } = resolveSendTarget(options);
    const streamKey = buildConversationScopeKey(
      projectID,
      ticketID,
      ticketID ? undefined : activeConvID,
    );
    const scope = agentState.agentCommandScope("project-message");
    const studioFocus = ticketID ? undefined : (studioFocusOverride ?? studio.activeStudioFocus());
    let [streamTurnId, commandId, cleared] = [
      undefined as string | undefined,
      undefined as string | undefined,
      false,
    ];
    const isCurrent = () =>
      !isDisposed() &&
      selectedProjectID() === projectID &&
      assistantTicketID() === ticketID &&
      conversationScopeKey() === streamKey;
    const clearDraft = () => {
      if (cleared) return;
      cleared = true;
      clearDraftText(scope);
      if (isCurrent()) onAdmitted?.();
    };
    const onAdmittedEvent = (turnId: string) => {
      streamTurnId = turnId;
      if (creatingNew && activeConvID)
        setStore((s) => {
          s.session = { kind: "session", id: activeConvID };
        });
      clearDraft();
      if (isCurrent() && !creatingNew) void reads.refreshConversation().catch(() => undefined);
    };
    const onStreamEvent = (event: Parameters<Parameters<typeof streamConversation>[2]>[0]) => {
      if (isDisposed()) return;
      if (event.type === "admitted") return onAdmittedEvent(event.turnId);
      if (event.type === "complete")
        return conversationState.clearProvisional(streamKey, streamTurnId);
      if (event.type === "progress" && event.turnId === streamTurnId)
        conversationState.publishProgress(streamKey, event.turnId, event.progress);
      else if (event.type === "answer" && event.turnId === streamTurnId)
        conversationState.publishProvisional(streamKey, event.turnId, event.text);
    };

    const result = await mutate(
      async () => {
        await Promise.resolve();
        if (!isCurrent()) return;
        const currentCommandId = crypto.randomUUID();
        commandId = currentCommandId;
        if (!intent)
          conversationState.publishProvisionalUserMessage(streamKey, {
            commandId: currentCommandId,
            text,
            createdAt: new Date().toISOString(),
            state: "sending",
          });
        const streamController = new AbortController();
        const detachStream = conversationState.trackStream(streamController, () => streamTurnId);
        const value = await streamConversation(
          (signal) =>
            rpc.sendConversationMessage(
              {
                id: projectID,
                input: {
                  ...conversationScopePayload(ticketID, activeConvID),
                  ...(creatingNew ? { createNew: true } : {}),
                  text,
                  commandId: currentCommandId,
                  locale: resolvedLocale(),
                  ...(intent ? { intent } : {}),
                  ...(studioFocus ? { studioFocus } : {}),
                },
              },
              signal,
            ),
          { signal: streamController.signal },
          onStreamEvent,
        ).finally(detachStream);
        clearDraft();
        if (commandId) conversationState.clearProvisionalUserMessage(streamKey, commandId);
        if (isCurrent()) await publishConv(value, streamTurnId);
        if (value.turn?.state === "completed" && document.hidden) playNotificationSound("message");
      },
      isCurrent,
      streamKey,
    );

    conversationState.clearProvisional(streamKey, streamTurnId);
    if (result.ok) {
      if (commandId) conversationState.clearProvisionalUserMessage(streamKey, commandId);
      return true;
    }
    return recoverSend({
      projectID,
      ticketID,
      conversationId: activeConvID,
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
    const [ticketID, curDetail, projectID, contextKey] = [
      assistantTicketID(),
      detail(),
      selectedProjectID(),
      conversationScopeKey(),
    ];
    const activeConvID = ticketID ? undefined : conversationState.current()?.id;
    clarificationOrigins.set(
      contextKey,
      ticketID && curDetail?.ticket.id === ticketID
        ? (curDetail.proposal?.id ?? undefined)
        : undefined,
    );
    if (assistantPending() || !projectID) return;
    const isCurrent = () =>
      selectedProjectID() === projectID &&
      assistantTicketID() === ticketID &&
      conversationScopeKey() === contextKey;
    const normalized = normalizeInterviewAnswer(question, answer);
    const pendingAnswer = {
      key: contextKey,
      questionID: questionEntryID,
      text: normalized.labels.join(", "),
      selectedOptionIds: normalized.selectedOptionIds,
    };
    setStore((s) => {
      s.pendingInterviewAnswer = pendingAnswer;
    });
    let streamTurnId: string | undefined;
    const onStreamEvent = (event: Parameters<Parameters<typeof streamConversation>[2]>[0]) => {
      if (isDisposed()) return;
      if (event.type === "admitted") {
        streamTurnId = event.turnId;
        if (isCurrent()) void reads.refreshConversation().catch(() => undefined);
      } else if (event.type === "progress" && event.turnId === streamTurnId)
        conversationState.publishProgress(contextKey, event.turnId, event.progress);
      else if (event.type === "answer" && event.turnId === streamTurnId)
        conversationState.publishProvisional(contextKey, event.turnId, event.text);
      else if (event.type === "complete")
        conversationState.clearProvisional(contextKey, streamTurnId);
    };
    try {
      await mutate(
        async () => {
          const streamController = new AbortController();
          const detachStream = conversationState.trackStream(streamController, () => streamTurnId);
          const value = await streamConversation(
            (signal) =>
              rpc.answerConversationQuestion(
                {
                  id: projectID,
                  input: {
                    ...conversationScopePayload(ticketID, activeConvID),
                    questionEntryId: questionEntryID,
                    commandId: crypto.randomUUID(),
                    answer,
                    locale: resolvedLocale(),
                  },
                },
                signal,
              ),
            { signal: streamController.signal },
            onStreamEvent,
          ).finally(detachStream);
          if (isCurrent()) await publishConv(value, streamTurnId);
          if (value.turn?.state === "completed" && document.hidden)
            playNotificationSound("message");
        },
        isCurrent,
        contextKey,
      );
    } finally {
      conversationState.clearProvisional(contextKey, streamTurnId);
      const cur = store.pendingInterviewAnswer;
      if (cur?.key === pendingAnswer.key && cur.questionID === pendingAnswer.questionID)
        setStore((s) => {
          s.pendingInterviewAnswer = undefined;
        });
    }
  }

  const isBuildActive = (changeID: string, key: string) =>
    presentation.threadChange()?.id === changeID && conversationScopeKey() === key;
  const publishIfSelected = (changeID: string, view: AgentView) =>
    presentation.threadChange()?.id === changeID && agentState.publishAgentView(changeID, view);

  return {
    conversation: {
      sendProjectMessage,
      submitInterviewAnswer,
      async stopProjectTurn() {
        const projectID = selectedProjectID();
        if (!projectID) return;
        const turn = conversationState.current()?.turn;
        const turnID =
          turn && ["pending", "dispatching", "running"].includes(turn.state)
            ? turn.id
            : conversationState.activeStreamTurnId();
        if (!turnID) return;
        const ticketID = assistantTicketID();
        const activeConvID = ticketID ? undefined : conversationState.current()?.id;
        try {
          const value = await rpc.stopConversationTurn({
            id: projectID,
            input: {
              turnId: turnID,
              ...conversationScopePayload(ticketID, activeConvID),
            },
          });
          if (
            !isDisposed() &&
            selectedProjectID() === projectID &&
            assistantTicketID() === ticketID
          ) {
            conversationState.clearProvisional(conversationScopeKey(), turnID);
            conversationState.publish(value);
          }
        } catch (cause) {
          setError(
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
        const projectID = selectedProjectID();
        const ticketID = targetTicketID ?? selectedTicketID() ?? assistantTicketID();
        const matchedDetail = () => (detail()?.ticket.id === ticketID ? detail() : undefined);
        if (!projectID || !ticketID || (!targetTicketID && !matchedDetail())) return;
        windowState.setAgentOpen(true);
        if (assistantTicketID() !== ticketID) {
          setStore((s) => {
            s.chatTarget = { kind: "ticket", ticketID };
          });
          await reads.refreshConversation(projectID, ticketID).catch(() => undefined);
        }
        if (
          !assistantTicketID() ||
          assistantPending() ||
          (presentation.pendingInterview() && intent !== "technical-planning")
        )
          return;
        const current = matchedDetail();
        clarificationOrigins.set(conversationScopeKey(), current?.proposal?.id ?? undefined);
        if (
          current &&
          current.ticket.state !== "ready" &&
          !presentation.threadChange() &&
          !(await deps.moveTicket(current.ticket, "ready"))
        )
          return;
        if (selectedProjectID() === projectID && assistantTicketID() === ticketID)
          await sendProjectMessage(PLANNING_PROMPTS[intent], intent);
      },
      async answerInterview(
        event: SubmitEvent,
        questionEntryID: string,
        question: InterviewQuestion,
      ) {
        event.preventDefault();
        const form = event.currentTarget as HTMLFormElement;
        const input = form.querySelector<HTMLTextAreaElement>('textarea[name="custom"]');
        const customText = input?.value.trim() ?? "";
        await submitInterviewAnswer(questionEntryID, question, {
          selectedOptionIds:
            question.type === "single-select" && customText
              ? []
              : new FormData(form).getAll("option").map(String),
          customText,
        });
      },
    },
    coding: {
      async startAgent() {
        const change = presentation.threadChange();
        if (assistantContextLoading() || !change) return;
        const targetKey = conversationScopeKey();
        await mutate(async () => {
          if (!isBuildActive(change.id, targetKey) || presentation.conversationMode() !== "build")
            return;
          publishIfSelected(
            change.id,
            await rpc.startCoding({
              id: change.id,
              input: {},
            }),
          );
          await reads.refreshLifecycleState();
        });
      },
      async stopAgent() {
        const change = presentation.threadChange();
        if (change)
          await mutate(async () => publishIfSelected(change.id, await rpc.stopCoding(change.id)));
      },
      async sendBuildText(text: string, onAdmitted?: () => void): Promise<boolean> {
        const change = presentation.threadChange();
        if (assistantContextLoading() || !change || !text) return false;
        const targetKey = conversationScopeKey();
        let ok = false;
        await mutate(async () => {
          if (!isBuildActive(change.id, targetKey) || presentation.conversationMode() !== "build")
            return;
          const scope = agentState.agentCommandScope("change-prompt", change.id);
          const commandId = crypto.randomUUID();
          conversationState.publishProvisionalUserMessage(targetKey, {
            commandId,
            text,
            createdAt: new Date().toISOString(),
            state: "sending",
          });
          let value: AgentView;
          try {
            value = await rpc.sendCodingPrompt({
              id: change.id,
              input: { commandId, text },
            });
          } catch (cause) {
            failOrClearProvisional(targetKey, commandId, isBuildActive(change.id, targetKey));
            throw cause;
          }
          clearDraftText(scope);
          conversationState.clearProvisionalUserMessage(targetKey, commandId);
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
