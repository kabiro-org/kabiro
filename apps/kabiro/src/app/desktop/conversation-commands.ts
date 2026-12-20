import {
  type InterviewQuestion,
  type NonTicketConversationSpace,
  normalizeInterviewAnswer,
  type PlanningIntent,
  type StudioFocus,
} from "#domain/conversation";
import type { AgentView } from "../../agents/agent/contracts";
import { streamConversation } from "../../agents/conversations/client";
import type { ConversationView } from "../../agents/orchestrator/contracts";
import { readAttachmentContent } from "../../planning/attachments/composer";
import type { Ticket } from "../../planning/tickets/contracts";
import {
  answerConversationQuestion,
  sendConversationMessage as commissionConversationMessage,
  getConversation,
  sendCodingPrompt,
  startCoding,
  stopCoding,
  stopConversationTurn,
} from "../../platform/server-functions/agents";
import { plainErrorMessage } from "../../shared/command-error";
import { resolvedLocale, type TranslationKey, t } from "../i18n/client";
import type { createAssistantPresentation } from "./assistant-presentation";
import type { createKabiroAgentState } from "./kabiro-agent-state";
import type { DesktopControllers, DesktopCore } from "./kabiro-workspace-state";

const TURN_NOTICE_KEYS: Record<string, TranslationKey> = {
  failed: "desktop.errSavedAgentFailed",
  stopped: "desktop.errSavedAgentStopped",
  pending: "desktop.errSavedAgentWorking",
  dispatching: "desktop.errSavedAgentWorking",
  running: "desktop.errSavedAgentWorking",
};
const savedResponseNotice = (turn: ConversationView["turn"], commandID: string) =>
  turn?.commandId !== commandID
    ? t("desktop.errSavedAgentUnconfirmed")
    : turn.state === "completed"
      ? ""
      : t(TURN_NOTICE_KEYS[turn.state] ?? "desktop.errSavedAgentUnconfirmed");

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

export const conversationScopePayload = (
  ticketID: string | undefined,
  space: NonTicketConversationSpace,
  contextID: string | undefined,
) => ({
  ...(ticketID ? { ticketId: ticketID } : space !== "project" ? { space } : {}),
  ...(contextID ? { contextId: contextID } : {}),
});

const PLANNING_PROMPTS: Record<PlanningIntent, string> = {
  "full-planning":
    "Plan this Ticket: clarify the product requirements first, then prepare the technical design after I confirm them.",
  "technical-planning": "Prepare the technical design for the saved product specification.",
  "requirements-interview": "Start a requirements interview for this Ticket.",
};

export function createConversationCommands(deps: {
  core: DesktopCore;
  agentState: ReturnType<typeof createKabiroAgentState>;
  presentation: ReturnType<typeof createAssistantPresentation>;
  reads: DesktopControllers["reads"];
  moveTicket: (ticket: Ticket, state: "inbox" | "ready") => Promise<boolean>;
  onOpenView?: ((hint: OrchestratorOpenViewHint) => void) | undefined;
}) {
  const {
    store,
    setStore,
    assistantTicketID,
    detail,
    clarificationOrigins,
    studio,
    windowState,
    conversationSelection,
    conversationState,
    isDisposed,
    mutate,
    setError,
    assistantPending,
  } = deps.core;
  const { agentState, presentation, reads } = deps;
  const handledOpenViews = new Set<string>();

  async function publishConv(value: ConversationView, streamTurnId?: string) {
    conversationState.publish(value);
    const hint = latestOpenViewHint(value, streamTurnId, handledOpenViews);
    if (hint) deps.onOpenView?.(hint);
    if (value.ticketId) {
      if (value.ticketId !== store.selectedTicketID)
        setStore((s) => {
          s.selectedTicketID = value.ticketId ?? undefined;
        });
      await reads.refreshTicketDetail(value.ticketId);
    }
  }

  async function recoverFailedSend(opts: {
    projectID: string;
    ticketID: string | undefined;
    contextID: string | undefined;
    streamKey: string;
    commandId: string | undefined;
    isCurrent: () => boolean;
    clearDraft: () => void;
  }): Promise<boolean> {
    const settle = () => {
      if (!opts.commandId) return;
      if (opts.isCurrent())
        conversationState.markProvisionalUserMessageFailed(opts.streamKey, opts.commandId);
      else conversationState.clearProvisionalUserMessage(opts.streamKey, opts.commandId);
    };
    if (!opts.isCurrent()) {
      settle();
      return false;
    }
    const refreshed = await getConversation({
      data: {
        projectId: opts.projectID,
        input: conversationScopePayload(opts.ticketID, "project", opts.contextID),
      },
    }).catch(() => null);
    if (!refreshed || !opts.isCurrent()) {
      settle();
      return false;
    }
    conversationState.publish(refreshed);
    const admitted = Boolean(
      opts.commandId &&
        refreshed.entries.some(
          (e) => e.kind === "user-message" && e.payload["commandId"] === opts.commandId,
        ),
    );
    if (!admitted || !opts.commandId) {
      settle();
      return false;
    }
    conversationState.clearProvisionalUserMessage(opts.streamKey, opts.commandId);
    opts.clearDraft();
    setError(savedResponseNotice(refreshed.turn, opts.commandId));
    return true;
  }

  async function sendProjectMessage(
    text: string,
    intent?: PlanningIntent,
    studioFocusOverride?: StudioFocus,
    onAdmitted?: () => void,
  ): Promise<boolean> {
    const projectID = store.selectedProjectID;
    if (!projectID) return false;
    const [ticketID, contextID, streamKey, scope] = [
      assistantTicketID(),
      conversationState.current()?.contextId ?? undefined,
      conversationSelection.key(),
      agentState.agentCommandScope("project-message"),
    ];
    const studioFocus = ticketID ? undefined : (studioFocusOverride ?? studio.activeStudioFocus());
    let [streamTurnId, commandId, cleared] = [
      undefined as string | undefined,
      undefined as string | undefined,
      false,
    ];

    const isCurrent = () => {
      const curCtx = conversationState.current()?.contextId ?? undefined;
      return (
        !isDisposed() &&
        store.selectedProjectID === projectID &&
        assistantTicketID() === ticketID &&
        (contextID !== undefined
          ? curCtx === contextID
          : curCtx === undefined && conversationSelection.key() === streamKey)
      );
    };
    const clearDraft = () => {
      if (cleared) return;
      cleared = true;
      agentState.clearMessageDraft(scope);
      if (isCurrent()) onAdmitted?.();
    };
    const onStreamEvent = (event: Parameters<Parameters<typeof streamConversation>[2]>[0]) => {
      if (isDisposed()) return;
      if (event.type === "admitted") {
        streamTurnId = event.turnId;
        clearDraft();
        if (isCurrent()) void reads.refreshConversation().catch(() => undefined);
      } else if (event.type === "progress" && event.turnId === streamTurnId)
        conversationState.publishProgress(streamKey, event.turnId, event.progress);
      else if (event.type === "answer" && event.turnId === streamTurnId)
        conversationState.publishProvisional(streamKey, event.turnId, event.text);
      else if (event.type === "complete")
        conversationState.clearProvisional(streamKey, streamTurnId);
    };

    const result = await mutate(
      async () => {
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
            commissionConversationMessage({
              signal,
              data: {
                id: projectID,
                input: {
                  ...conversationScopePayload(ticketID, "project", contextID),
                  text,
                  commandId: currentCommandId,
                  locale: resolvedLocale(),
                  ...(intent ? { intent } : {}),
                  ...(studioFocus ? { studioFocus } : {}),
                },
              },
            }),
          { signal: streamController.signal },
          onStreamEvent,
        ).finally(detachStream);
        clearDraft();
        if (commandId) conversationState.clearProvisionalUserMessage(streamKey, commandId);
        if (isCurrent()) await publishConv(value, streamTurnId);
      },
      isCurrent,
      streamKey,
    );

    conversationState.clearProvisional(streamKey, streamTurnId);
    if (result.ok) {
      if (commandId) conversationState.clearProvisionalUserMessage(streamKey, commandId);
      return true;
    }
    return recoverFailedSend({
      projectID,
      ticketID,
      contextID,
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
      store.selectedProjectID,
      conversationSelection.key(),
    ];
    clarificationOrigins.set(
      contextKey,
      ticketID && curDetail?.ticket.id === ticketID
        ? (curDetail.proposal?.id ?? undefined)
        : undefined,
    );
    if (assistantPending() || !projectID) return;
    const contextID = conversationState.current()?.contextId ?? undefined;
    const isCurrent = () =>
      store.selectedProjectID === projectID &&
      assistantTicketID() === ticketID &&
      conversationSelection.key() === contextKey;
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
    try {
      await mutate(
        async () => {
          const value = await answerConversationQuestion({
            data: {
              id: projectID,
              input: {
                ...conversationScopePayload(ticketID, "project", contextID),
                questionEntryId: questionEntryID,
                commandId: crypto.randomUUID(),
                answer,
                locale: resolvedLocale(),
              },
            },
          });
          if (isCurrent()) await publishConv(value);
        },
        isCurrent,
        contextKey,
      );
    } finally {
      const cur = store.pendingInterviewAnswer;
      if (cur?.key === pendingAnswer.key && cur.questionID === pendingAnswer.questionID)
        setStore((s) => {
          s.pendingInterviewAnswer = undefined;
        });
    }
  }

  return {
    sendProjectMessage,
    async stopProjectTurn() {
      const projectID = store.selectedProjectID;
      if (!projectID) return;
      const conv = conversationState.current();
      const turn = conv?.turn;
      const turnID =
        turn && ["pending", "dispatching", "running"].includes(turn.state)
          ? turn.id
          : conversationState.activeStreamTurnId();
      if (!turnID) return;
      const ticketID = assistantTicketID();
      try {
        const value = await stopConversationTurn({
          data: {
            id: projectID,
            input: {
              turnId: turnID,
              ...conversationScopePayload(ticketID, "project", conv?.contextId ?? undefined),
            },
          },
        });
        if (
          !isDisposed() &&
          store.selectedProjectID === projectID &&
          assistantTicketID() === ticketID
        ) {
          conversationState.clearProvisional(conversationSelection.key(), turnID);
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
      const projectID = store.selectedProjectID;
      const ticketID = targetTicketID ?? store.selectedTicketID ?? assistantTicketID();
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
      clarificationOrigins.set(conversationSelection.key(), current?.proposal?.id ?? undefined);
      if (
        current &&
        current.ticket.state !== "ready" &&
        !presentation.threadChange() &&
        !(await deps.moveTicket(current.ticket, "ready"))
      )
        return;
      if (store.selectedProjectID === projectID && assistantTicketID() === ticketID)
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
      const customText = input ? readAttachmentContent(input).trim() : "";
      await submitInterviewAnswer(questionEntryID, question, {
        selectedOptionIds:
          question.type === "single-select" && customText
            ? []
            : new FormData(form).getAll("option").map(String),
        customText,
      });
    },
    submitInterviewAnswer,
  };
}

export function createCodingCommands(deps: {
  core: DesktopCore;
  agentState: ReturnType<typeof createKabiroAgentState>;
  presentation: ReturnType<typeof createAssistantPresentation>;
  reads: DesktopControllers["reads"];
}) {
  const { core, agentState, presentation, reads } = deps;
  const { assistantContextLoading, conversationSelection, conversationState, mutate } = core;
  const isActive = (changeID: string, key: string) =>
    presentation.threadChange()?.id === changeID && conversationSelection.key() === key;
  const isBuildCurrent = (changeID: string, key: string) =>
    isActive(changeID, key) && presentation.conversationMode() === "build";
  const publishIfSelected = (changeID: string, view: AgentView) =>
    presentation.threadChange()?.id === changeID && agentState.publishAgentView(changeID, view);

  return {
    async startAgent() {
      const change = presentation.threadChange();
      if (assistantContextLoading() || !change) return;
      const targetKey = conversationSelection.key();
      await mutate(async () => {
        if (!isBuildCurrent(change.id, targetKey)) return;
        const contextId = conversationState.current()?.contextId;
        publishIfSelected(
          change.id,
          await startCoding({
            data: {
              id: change.id,
              input: { commandId: crypto.randomUUID(), ...(contextId ? { contextId } : {}) },
            },
          }),
        );
        await reads.refreshLifecycleState();
      });
    },
    async stopAgent() {
      const change = presentation.threadChange();
      if (change)
        await mutate(async () =>
          publishIfSelected(change.id, await stopCoding({ data: change.id })),
        );
    },
    async sendBuildText(text: string, onAdmitted?: () => void): Promise<boolean> {
      const change = presentation.threadChange();
      if (assistantContextLoading() || !change || !text) return false;
      const targetKey = conversationSelection.key();
      let ok = false;
      await mutate(async () => {
        if (!isBuildCurrent(change.id, targetKey)) return;
        const scope = agentState.agentCommandScope("change-prompt", change.id);
        const contextId = conversationState.current()?.contextId ?? undefined;
        const commandId = crypto.randomUUID();
        conversationState.publishProvisionalUserMessage(targetKey, {
          commandId,
          text,
          createdAt: new Date().toISOString(),
          state: "sending",
        });
        let value: AgentView;
        try {
          value = await sendCodingPrompt({
            data: {
              id: change.id,
              input: { commandId, text, ...(contextId ? { contextId } : {}) },
            },
          });
        } catch (cause) {
          if (isActive(change.id, targetKey))
            conversationState.markProvisionalUserMessageFailed(targetKey, commandId);
          else conversationState.clearProvisionalUserMessage(targetKey, commandId);
          throw cause;
        }
        agentState.clearMessageDraft(scope);
        conversationState.clearProvisionalUserMessage(targetKey, commandId);
        if (isActive(change.id, targetKey)) {
          agentState.publishAgentView(change.id, value);
          onAdmitted?.();
        }
        ok = true;
      });
      return ok;
    },
  };
}
