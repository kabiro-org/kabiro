import { z } from "zod";
import {
  type attachmentToolCallInput,
  attachmentURL,
  type InterviewAnswer,
  type InterviewQuestion,
  interviewQuestionInput,
  type ResponseLocale,
  responseLocaleInput,
} from "#domain/conversation";
import { mcpSourceTools } from "../../integrations/mcp/api";
import { createAttachmentTools } from "../../planning/attachments/api";
import type { codeReadInput } from "../../planning/knowledge/contracts";
import { canDevelopIn } from "../../platform/access/authority";
import { recordedModelUsage } from "../../platform/usage/api";
import { CommandError } from "../../shared/command-error";
import {
  appendConversationEntry,
  type ConversationEntry,
  readConversation,
  readConversationEntries,
} from "../conversations/api";
import { installationPlanningConnection } from "../models/api";
import { generateProjectResponse } from "./adapter";
import { readResearch, searchResearch } from "./research-service";
import { createKabiroTools } from "./tools";
import {
  citationSourceKey,
  classifyExecutionFailure,
  filterVisibleEntries,
  type LiveTurnState,
  type ProjectResponseObserver,
  type ProjectTurn,
  type ProjectTurnCommand,
  type ProjectTurnExecutionDeps,
  publishProjectOutput,
  type TurnObservationState,
} from "./turn-publication";

export const canAdvanceInterviewRound = (question: InterviewQuestion, answer: InterviewAnswer) =>
  question.type === "free-text" || !answer.customText;

export const isRequirementsInterview = (
  command: ProjectTurnCommand,
  sourceEntry: ConversationEntry | undefined,
): boolean =>
  command.kind === "project-message"
    ? command.intent === "requirements-interview"
    : sourceEntry?.payload["intent"] === "requirements-interview";

export function resolveResponseLocale(
  command: ProjectTurnCommand,
  history: readonly ConversationEntry[],
): ResponseLocale | undefined {
  if (command.locale) return command.locale;
  for (let i = history.length - 1; i >= 0; i--) {
    const entry = history[i];
    if (entry?.actor !== "user") continue;
    const parsed = responseLocaleInput.safeParse(entry.payload["locale"]);
    if (parsed.success) return parsed.data;
  }
  return undefined;
}

async function assembleTurnTools(ctx: {
  deps: ProjectTurnExecutionDeps;
  owner: ProjectTurn;
  signal: AbortSignal;
  state: TurnObservationState;
  canDevelop: boolean;
  requirementsInterview: boolean;
}) {
  const { deps, owner, signal, state, canDevelop, requirementsInterview } = ctx;
  const { database, knowledge } = deps;
  const { command } = owner;
  const authorize = async () => signal.throwIfAborted();
  const attachmentTools = createAttachmentTools(database);
  const canInspectStudio = !requirementsInterview && canDevelop;
  const mcpTools =
    deps.mcp && !requirementsInterview
      ? await mcpSourceTools(
          deps.mcp,
          command.projectId,
          command.createdBy,
          "planning",
          authorize,
          signal,
        )
      : [];
  const kabiroTools = requirementsInterview
    ? {}
    : createKabiroTools({
        database,
        turn: {
          id: owner.id,
          kind: "plan",
          projectId: command.projectId,
          ticketId: command.ticketId,
          conversationId: command.conversationId,
          userId: command.createdBy,
          personalChat:
            command.kind === "project-message" && command.ticketId === null && !command.intent,
        },
        signal,
        authorize,
        inspectStudio: canInspectStudio,
        canDevelop: () => Promise.resolve(canDevelop),
        requireDevelopment: async () => {
          if (!canDevelop) throw new CommandError("forbidden", "Developer access required");
        },
        ...(deps.coordinator && { coordinator: deps.coordinator }),
        created: (id) => state.observedSources.add(`ticket:${id}`),
        observedTicket: (id) => state.observedSources.add(`ticket:${id}`),
      });
  return {
    kabiroTools,
    attachmentRead: async (call: z.infer<typeof attachmentToolCallInput>) => {
      const result = await attachmentTools.call(owner.id, call);
      if (call.name === "attachment_read")
        state.observedSources.add(`attachment:${call.arguments.id}`);
      return result;
    },
    mcpTools,
    research: {
      search: (query: string, source?: "knowledge" | "ticket" | "epic") =>
        searchResearch(database, command.projectId, command.createdBy, query, source),
      read: async (source: "knowledge" | "ticket" | "epic", id: string, offset?: number) => {
        const result = await readResearch(
          database,
          command.projectId,
          command.createdBy,
          source,
          id,
          offset,
        );
        state.observedSources.add(`${source}:${id}`);
        if (result.attachments?.length)
          await attachmentTools.discover(
            owner.id,
            result.attachments.map(attachmentURL).join("\n"),
          );
        return result;
      },
      ...(knowledge &&
        canInspectStudio && {
          code: {
            projectID: command.projectId,
            paths: async (query: string) => {
              const res = await knowledge.codePaths(command.projectId, query, command.createdBy);
              state.codeRead = true;
              return res;
            },
            read: async (value: z.infer<typeof codeReadInput>) => {
              const res = await knowledge.code(command.projectId, value, command.createdBy);
              state.codeRead = true;
              state.observedSources.add(`code:${value.commitSha}:${value.path}`);
              return res;
            },
          },
        }),
    },
  };
}

async function tryAdvanceInterviewRound(
  deps: ProjectTurnExecutionDeps,
  owner: ProjectTurn,
  live: LiveTurnState,
  history: ConversationEntry[],
) {
  const { command } = owner;
  if (command.kind !== "project-answer") return false;
  const question = history.find((e) => e.id === command.questionEntryId);
  const parsed = z.array(interviewQuestionInput).safeParse(question?.payload["roundQuestions"]);
  const index = question?.payload["roundIndex"];
  const next = parsed.success && typeof index === "number" ? parsed.data[index + 1] : undefined;
  const answered = interviewQuestionInput.safeParse(question?.payload["question"]);
  if (
    !question ||
    !next ||
    !answered.success ||
    !canAdvanceInterviewRound(answered.data, command.answer)
  )
    return false;
  await deps.database.db.transaction(async (tx) => {
    const current = await readConversation(tx, command.conversationId);
    if (!current || current.mode !== owner.authority.mode)
      throw new CommandError("conflict", "Interview changed");
    const carry = Object.fromEntries(
      (["visibility", "intent"] as const).flatMap((k) =>
        question.payload[k] !== undefined ? [[k, question.payload[k]]] : [],
      ),
    );
    await appendConversationEntry(tx, current.id, {
      kind: "question",
      actor: "project-agent",
      mode: "plan",
      body: next.prompt,
      payload: {
        ...carry,
        question: next,
        roundId: question.payload["roundId"],
        roundQuestions: parsed.data,
        roundIndex: Number(index) + 1,
      },
      citations: [],
      inReplyToEntryId: null,
    });
  });
  live.outcome = { state: "completed", summary: "Answer saved. Next question ready." };
  return true;
}

async function prepareTurnExecutionContext(
  deps: ProjectTurnExecutionDeps,
  owner: ProjectTurn,
  live: LiveTurnState,
) {
  const { database, modelConnections, skills } = deps;
  const { command, authority } = owner;
  const resolveConn = () =>
    authority.modelConnection
      ? modelConnections.resolve(authority.modelConnection.connectionID)
      : Promise.resolve(undefined);
  const isAnswer = command.kind === "project-answer";
  const [rawHistory, canDevelop, prefetched] = await Promise.all([
    readConversationEntries(database, command.conversationId),
    canDevelopIn(database.db, command.createdBy, command.projectId),
    isAnswer
      ? Promise.resolve(undefined)
      : Promise.all([resolveConn(), skills.load(authority.skillRevisionIds)]),
  ]);
  const history = filterVisibleEntries(rawHistory, canDevelop);
  if (isAnswer && (await tryAdvanceInterviewRound(deps, owner, live, history))) return null;
  const sourceEntry = isAnswer
    ? history.find((e) => e.id === command.questionEntryId)
    : history.find((e) => e.payload["commandId"] === command.commandId);
  const requirementsInterview = isRequirementsInterview(command, sourceEntry);
  const [resolvedConnection, loadedSkills] = prefetched
    ? prefetched
    : await Promise.all([resolveConn(), skills.load(authority.skillRevisionIds)]);
  live.skills = loadedSkills.map((s) => ({
    id: s.id,
    name: s.content.name,
    revision: s.revision,
    loaded: true,
  }));
  return {
    canDevelop,
    history,
    connection: resolvedConnection ?? installationPlanningConnection(),
    loadedSkills,
    requirementsInterview,
  };
}

export async function executeProjectTurn(
  deps: ProjectTurnExecutionDeps,
  owner: ProjectTurn,
  abort: AbortController,
  live: LiveTurnState,
  observer?: ProjectResponseObserver,
) {
  if (deps.isClosed()) return;
  const { command, authority } = owner;

  let prepared: Awaited<ReturnType<typeof prepareTurnExecutionContext>>;
  try {
    prepared = await prepareTurnExecutionContext(deps, owner, live);
  } catch (cause) {
    live.outcome = {
      state: "failed",
      summary:
        cause instanceof CommandError
          ? cause.message
          : "Project Agent unavailable before dispatch. Your input is saved.",
    };
    throw cause;
  }
  if (!prepared) return;

  const input = prepared.history.find((e) => e.payload["commandId"] === command.commandId);
  if (!input) {
    live.outcome = { state: "failed", summary: "The admitted Project input could not be found." };
    throw new Error("Admitted Project input missing");
  }

  if (deps.isClosed()) abort.abort();
  const observedSources = new Set(
    prepared.history.flatMap((e) => e.citations.map(citationSourceKey)),
  );
  if (command.ticketId) observedSources.add(`ticket:${command.ticketId}`);
  const state: TurnObservationState = {
    codeRead: prepared.history.some(
      (e) =>
        e.payload["visibility"] === "developer" || e.citations.some((c) => c.source === "code"),
    ),
    observedSources,
  };

  live.isDeveloperRestricted = () => state.codeRead;
  const { requirementsInterview } = prepared;
  let output: Awaited<ReturnType<typeof generateProjectResponse>>;
  try {
    const assembled = await assembleTurnTools({
      deps,
      owner,
      signal: abort.signal,
      state,
      canDevelop: prepared.canDevelop,
      requirementsInterview,
    });
    const responseLocale = resolveResponseLocale(command, prepared.history);
    output = await generateProjectResponse({
      ...(observer?.answerText && {
        answerText: (text: string) => observer.answerText?.(owner.id, text),
      }),
      ...assembled,
      orchestratorMode:
        command.ticketId === null && (command.kind !== "project-message" || !command.intent),
      requirementsInterview,
      fastInterviewQuestions: requirementsInterview && command.kind === "project-message",
      ...(responseLocale && { responseLocale }),
      mode: authority.mode,
      modelId: authority.modelId,
      connection: prepared.connection,
      cacheAffinity: `project:${command.projectId}:conv:${command.conversationId}`,
      prompt: input.body,
      inputEntryId: input.id,
      projectContext: owner.context.project,
      ...(owner.context.ticket && { ticketContext: owner.context.ticket }),
      history: prepared.history,
      signal: abort.signal,
      progress: (val) => {
        live.progress = val;
        observer?.progress?.(owner.id, val);
        for (const listener of [...live.listeners]) {
          try {
            listener(val);
          } catch {}
        }
      },
      usageSink: recordedModelUsage(deps.database, {
        id: `turn:${owner.id}`,
        projectID: command.projectId,
        userID: command.createdBy,
        purpose: "requirements",
        provider: prepared.connection.provider ?? "openai",
        model: authority.modelId,
      }),
      skills: prepared.loadedSkills,
    });
  } catch (cause) {
    const classified = classifyExecutionFailure(cause, abort.signal.reason);
    live.outcome = { state: classified.status, summary: classified.summary };
    if (classified.status === "stopped") return;
    throw classified.errorToThrow;
  }

  const ticketBase = owner.context.ticket
    ? { id: owner.context.ticket.id, version: owner.context.ticket.version }
    : null;
  await publishProjectOutput(deps, owner, live, output, state, requirementsInterview, ticketBase);
}
