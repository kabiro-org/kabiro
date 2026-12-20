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
import type { Ticket } from "../../coding/change/contracts";
import { readAttachmentContent } from "../../planning/attachments/composer";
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

export interface OrchestratorOpenViewHint {
  readonly target: "board" | "ticket" | "epic" | "wiki" | "ide" | "preview" | "settings";
  readonly id?: string | undefined;
  readonly split?: boolean | undefined;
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

export function createConversationCommands(dependencies: {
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
    lifecycle,
    mutate,
    setError,
    assistantPending,
  } = dependencies.core;
  const { agentState, presentation, reads } = dependencies;
  const handledOpenViews = new Set<string>();

  async function publishConversationAndTicket(value: ConversationView, streamTurnId?: string) {
    conversationState.publish(value);
    const hint = latestOpenViewHint(value, streamTurnId, handledOpenViews);
    if (hint) dependencies.onOpenView?.(hint);
    if (value.ticketId) {
      if (value.ticketId !== store.selectedTicketID)
        setStore((s) => {
          s.selectedTicketID = value.ticketId ?? undefined;
        });
      await reads.refreshTicketDetail(value.ticketId);
    }
  }

  async function recoverFailedMessage(
    projectID: string,
    ticketID: string | undefined,
    contextID: string | undefined,
    streamKey: string,
    commandId: string | undefined,
    contextIsCurrent: () => boolean,
    clearSubmittedDraft: () => void,
  ): Promise<boolean> {
    const settleFailed = () => {
      if (!commandId) return;
      if (contextIsCurrent())
        conversationState.markProvisionalUserMessageFailed(streamKey, commandId);
      else conversationState.clearProvisionalUserMessage(streamKey, commandId);
    };
    if (!contextIsCurrent()) {
      if (commandId) conversationState.clearProvisionalUserMessage(streamKey, commandId);
      return false;
    }
    const refreshed = await getConversation({
      data: {
        projectId: projectID,
        input: conversationScopePayload(ticketID, "project", contextID),
      },
    }).catch(() => null);
    if (!refreshed || !contextIsCurrent()) {
      settleFailed();
      return false;
    }
    conversationState.publish(refreshed);
    const admitted = Boolean(
      commandId &&
        refreshed.entries.some(
          (e) => e.kind === "user-message" && e.payload["commandId"] === commandId,
        ),
    );
    if (!admitted || !commandId) {
      settleFailed();
      return false;
    }
    conversationState.clearProvisionalUserMessage(streamKey, commandId);
    try {
      clearSubmittedDraft();
      setError(savedResponseNotice(refreshed.turn, commandId));
    } catch (cause) {
      setError(
        cause instanceof Error
          ? plainErrorMessage(cause.message)
          : t("desktop.errBrowserRecoveryUnavailable"),
      );
    }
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
    const ticketID = assistantTicketID();
    const studioFocus = ticketID ? undefined : (studioFocusOverride ?? studio.activeStudioFocus());
    const contextID = conversationState.current()?.contextId ?? undefined;
    const streamKey = conversationSelection.key();
    const scope = agentState.agentCommandScope("project-message");
    let streamTurnId: string | undefined;
    let commandId: string | undefined;
    let cleared = false;

    const contextIsCurrent = () => {
      const curCtx = conversationState.current()?.contextId ?? undefined;
      return (
        !lifecycle.disposed &&
        store.selectedProjectID === projectID &&
        assistantTicketID() === ticketID &&
        (contextID !== undefined
          ? curCtx === contextID
          : curCtx === undefined && conversationSelection.key() === streamKey)
      );
    };
    const clearSubmittedDraft = () => {
      if (cleared) return;
      cleared = true;
      agentState.clearMessageDraft(scope);
      if (contextIsCurrent()) onAdmitted?.();
    };
    const onStreamEvent = (event: Parameters<Parameters<typeof streamConversation>[2]>[0]) => {
      if (lifecycle.disposed) return;
      if (event.type === "admitted") {
        streamTurnId = event.turnId;
        clearSubmittedDraft();
        if (contextIsCurrent()) void reads.refreshConversation().catch(() => undefined);
      } else if (event.type === "progress" && event.turnId === streamTurnId)
        conversationState.publishProgress(streamKey, event.turnId, event.progress);
      else if (event.type === "answer" && event.turnId === streamTurnId)
        conversationState.publishProvisional(streamKey, event.turnId, event.text);
      else if (event.type === "complete")
        conversationState.clearProvisional(streamKey, streamTurnId);
    };

    const result = await mutate(
      async () => {
        if (!contextIsCurrent()) return;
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
        clearSubmittedDraft();
        if (commandId) conversationState.clearProvisionalUserMessage(streamKey, commandId);
        if (contextIsCurrent()) await publishConversationAndTicket(value, streamTurnId);
      },
      contextIsCurrent,
      streamKey,
    );

    conversationState.clearProvisional(streamKey, streamTurnId);
    if (result.ok) {
      if (commandId) conversationState.clearProvisionalUserMessage(streamKey, commandId);
      return true;
    }
    return recoverFailedMessage(
      projectID,
      ticketID,
      contextID,
      streamKey,
      commandId,
      contextIsCurrent,
      clearSubmittedDraft,
    );
  }

  async function submitInterviewAnswer(
    questionEntryID: string,
    question: InterviewQuestion,
    answer: { selectedOptionIds: string[]; customText: string },
  ) {
    const ticketID = assistantTicketID();
    const curDetail = detail();
    clarificationOrigins.set(
      conversationSelection.key(),
      ticketID && curDetail?.ticket.id === ticketID
        ? (curDetail.proposal?.id ?? undefined)
        : undefined,
    );
    const projectID = store.selectedProjectID;
    if (assistantPending() || !projectID) return;
    const contextKey = conversationSelection.key();
    const contextID = conversationState.current()?.contextId ?? undefined;
    const contextIsCurrent = () =>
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
          if (contextIsCurrent()) await publishConversationAndTicket(value);
        },
        contextIsCurrent,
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
          !lifecycle.disposed &&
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
      if (!assistantTicketID() || assistantPending()) return;
      if (presentation.pendingInterview() && intent !== "technical-planning") return;
      const current = matchedDetail();
      clarificationOrigins.set(conversationSelection.key(), current?.proposal?.id ?? undefined);
      const needsMove = current && current.ticket.state !== "ready" && !presentation.threadChange();
      if (needsMove && !(await dependencies.moveTicket(current.ticket, "ready"))) return;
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

export function createCodingCommands(dependencies: {
  core: DesktopCore;
  agentState: ReturnType<typeof createKabiroAgentState>;
  presentation: ReturnType<typeof createAssistantPresentation>;
  reads: DesktopControllers["reads"];
}) {
  const { core, agentState, presentation, reads } = dependencies;
  const { assistantContextLoading, conversationSelection, conversationState, mutate } = core;
  const isPromptTargetActive = (changeID: string, targetKey: string) =>
    presentation.threadChange()?.id === changeID && conversationSelection.key() === targetKey;
  const isBuildTargetCurrent = (changeID: string, targetKey: string) =>
    isPromptTargetActive(changeID, targetKey) &&
    presentation.conversationMode() === "build" &&
    !presentation.historicalCoding();
  const publishIfSelected = (changeID: string, view: AgentView) =>
    presentation.threadChange()?.id === changeID && agentState.publishAgentView(changeID, view);

  return {
    async startAgent() {
      const change = presentation.threadChange();
      if (assistantContextLoading() || !change) return;
      const targetKey = conversationSelection.key();
      await mutate(async () => {
        if (!isBuildTargetCurrent(change.id, targetKey)) return;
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
        if (!isBuildTargetCurrent(change.id, targetKey)) return;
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
          if (isPromptTargetActive(change.id, targetKey))
            conversationState.markProvisionalUserMessageFailed(targetKey, commandId);
          else conversationState.clearProvisionalUserMessage(targetKey, commandId);
          throw cause;
        }
        agentState.clearMessageDraft(scope);
        conversationState.clearProvisionalUserMessage(targetKey, commandId);
        if (isPromptTargetActive(change.id, targetKey)) {
          agentState.publishAgentView(change.id, value);
          onAdmitted?.();
        }
        ok = true;
      });
      return ok;
    },
  };
}
