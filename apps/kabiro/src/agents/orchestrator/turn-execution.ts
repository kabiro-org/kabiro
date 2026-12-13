import { z } from "zod";
import type { AgentTurnCommand } from "#domain/agent-execution";
import {
  type InterviewAnswer,
  type InterviewQuestion,
  interviewQuestionInput,
  type ProjectAgentOutput,
  type ResponseLocale,
  responseLocaleInput,
} from "#domain/conversation";
import { modelProvider } from "#domain/models";
import { type TechnicalPlanningBase, technicalPlanningBaseInput } from "#domain/requirement";
import type { SkillRevision } from "#domain/skills-and-mcp";
import { readPreviousTechnicalDesign } from "../../planning/technical-design/api";
import { recordedMastraUsage } from "../../platform/usage/record-mastra";
import { CommandError } from "../../shared/command-error";
import type { createAgentTurnStore } from "../agent/api";
import type { AgentTurnRecord } from "../agent/turn-record";
import {
  appendConversationEntry,
  type ConversationEntry,
  lockConversation,
  readConversationEntries,
} from "../conversations/api";
import type { ResolvedModelConnection } from "../models/inference-contracts";
import { installationPlanningConnection } from "../models/resolver";
import { startLeaseRenewal } from "../turn-authority/api";
import { generateProjectResponse } from "./adapter";
import {
  filterVisibleEntries,
  type ProjectResponseObserver,
  type ProjectTurnExecutionDeps,
} from "./turn-admission";
import { classifyExecutionFailure, publishProjectOutput } from "./turn-publication";
import {
  assembleTurnTools,
  createTurnObservationState,
  type ProjectTurnCommand,
} from "./turn-tools";

// Declared independent choices are safe to advance without inference. A custom
// choice leaves that declaration; explicit corrections of free text also replan.
// This is a conservative dispatch rule, not a semantic classifier.
export function canAdvanceInterviewRound(question: InterviewQuestion, answer: InterviewAnswer) {
  if (question.type !== "free-text" && answer.customText) return false;
  return !/(?:^|[.!?]\s*)(?:actually\b|instead\b|correction\b|change (?:of )?direction\b|forget (?:that|the)\b|on second thought\b|korrektur\b|stattdessen\b|eigentlich\b|richtungswechsel\b|anders als\b)/iu.test(
    answer.customText,
  );
}

export function isRequirementsInterview(
  command: Extract<AgentTurnCommand, { kind: "project-message" | "project-answer" }>,
  history: readonly ConversationEntry[],
) {
  if (command.kind === "project-message")
    return command.intent === "requirements-interview" || command.intent === "full-planning";
  const question = history.find((entry) => entry.id === command.questionEntryId);
  // Project planning also uses question controls. Follow the request which
  // produced this question, not the fact that the next command is an answer.
  // Research during a paused interview does not replace its original intent.
  const request = question
    ? history.findLast((entry) => entry.ordinal < question.ordinal && entry.kind === "user-message")
    : undefined;
  return request
    ? ["requirements-interview", "full-planning"].includes(String(request.payload["intent"]))
    : Boolean(command.ticketId);
}

function planningRequest(
  command: Extract<AgentTurnCommand, { kind: "project-message" | "project-answer" }>,
  history: readonly ConversationEntry[],
) {
  if (command.kind === "project-message")
    return history.find((entry) => entry.payload["commandId"] === command.commandId);
  const question = history.find((entry) => entry.id === command.questionEntryId);
  return question
    ? history.findLast((entry) => entry.ordinal < question.ordinal && entry.kind === "user-message")
    : undefined;
}

async function tryAdvanceInterviewRound(
  turns: ReturnType<typeof createAgentTurnStore>,
  onDispatchStarted: (turnID: string) => void,
  owner: AgentTurnRecord,
  token: string,
  command: ProjectTurnCommand,
  conversationID: string,
  history: ConversationEntry[],
) {
  if (command.kind !== "project-answer") return false;
  const question = history.find((entry) => entry.id === command.questionEntryId);
  const parsed = z.array(interviewQuestionInput).safeParse(question?.payload["roundQuestions"]);
  const index = question?.payload["roundIndex"];
  const next = parsed.success && typeof index === "number" ? parsed.data[index + 1] : undefined;
  const answeredQuestion = interviewQuestionInput.safeParse(question?.payload["question"]);
  if (
    !question ||
    !next ||
    !answeredQuestion.success ||
    !canAdvanceInterviewRound(answeredQuestion.data, command.answer)
  )
    return false;

  if (!(await turns.beginDispatch(owner.id, token)))
    throw new CommandError("conflict", "Interview authority changed");
  const settled = await turns.settle(
    owner.id,
    token,
    "completed",
    "Answer saved. Next question ready.",
    async (transaction) => {
      const current = await lockConversation(transaction, conversationID, command.contextId);
      if (!current || current.version !== owner.authority.conversationVersion)
        throw new CommandError("conflict", "Interview changed");
      await appendConversationEntry(transaction, current.id, {
        kind: "question",
        actor: "project-agent",
        mode: "plan",
        body: next.prompt,
        payload: {
          question: next,
          ...(question.payload["visibility"] === "developer" ? { visibility: "developer" } : {}),
          roundId: question.payload["roundId"],
          roundQuestions: parsed.data,
          roundIndex: Number(index) + 1,
        },
        citations: [],
        inReplyToEntryId: null,
        requirementRevisionId: null,
        ...(command.contextId ? { contextId: command.contextId } : {}),
      });
    },
  );
  if (!settled) onDispatchStarted(owner.id);
  return true;
}

export function resolveEnvTechnicalConnection(modelId: string): ResolvedModelConnection {
  const buildModel = process.env["KABIRO_AGENT_MODEL_ID"]?.trim();
  const planningModel = process.env["KABIRO_PROJECT_AGENT_MODEL"]?.trim();
  const apiKey = process.env["KABIRO_MODEL_API_KEY"]?.trim();
  if (buildModel && apiKey && (modelId === buildModel || modelId !== planningModel)) {
    const baseURL = process.env["KABIRO_MODEL_BASE_URL"]?.trim();
    const provider = modelProvider.parse(process.env["KABIRO_MODEL_PROVIDER"]?.trim() || "openai");
    return { provider, ...(baseURL ? { baseURL: baseURL.replace(/\/$/, "") } : {}), apiKey };
  }
  return installationPlanningConnection();
}

type PreparedTurnContext = {
  canDevelop: boolean;
  history: ConversationEntry[];
  connection: ResolvedModelConnection;
  loadedSkills: SkillRevision[];
  request: ConversationEntry | undefined;
  technicalPlanning: TechnicalPlanningBase | undefined;
  previousTechnicalDesign: { design: string; previousRequirement: string | null } | undefined;
};

async function prepareTurnExecutionContext(
  deps: ProjectTurnExecutionDeps,
  owner: AgentTurnRecord,
  token: string,
  command: ProjectTurnCommand,
  conversationID: string,
): Promise<PreparedTurnContext | null> {
  const { database, access, turns, modelConnections, skills } = deps;
  const { authority } = owner;
  const resolveConfiguredConnection = () =>
    authority.modelConnection
      ? modelConnections.resolve(
          authority.modelConnection.connectionID,
          authority.modelConnection.version,
        )
      : Promise.resolve(undefined);
  try {
    if (command.kind === "project-answer") {
      const [rawHistory, canDevelop] = await Promise.all([
        readConversationEntries(database, conversationID, command.contextId),
        access.canDevelop(command.createdBy, command.projectId),
      ]);
      const history = filterVisibleEntries(rawHistory, canDevelop);
      if (
        await tryAdvanceInterviewRound(
          turns,
          deps.onDispatchStarted,
          owner,
          token,
          command,
          conversationID,
          history,
        )
      )
        return null;
      const request = planningRequest(command, history);
      const technicalPlanning =
        request?.payload["intent"] === "technical-planning" || request?.payload["technicalBase"]
          ? technicalPlanningBaseInput.parse(request?.payload["technicalBase"])
          : undefined;
      const [resolvedConnection, loadedSkills, previousTechnicalDesign] = await Promise.all([
        resolveConfiguredConnection(),
        skills.load(authority.skillRevisionIds),
        technicalPlanning?.previousDesignId && command.ticketId
          ? readPreviousTechnicalDesign(
              database,
              command.ticketId,
              technicalPlanning.previousDesignId,
            )
          : Promise.resolve(undefined),
      ]);
      const connection =
        resolvedConnection ??
        (technicalPlanning
          ? resolveEnvTechnicalConnection(authority.modelId)
          : installationPlanningConnection());
      return {
        canDevelop,
        history,
        connection,
        loadedSkills,
        request,
        technicalPlanning,
        previousTechnicalDesign,
      };
    }

    const [rawHistory, canDevelop, resolvedConnection, loadedSkills] = await Promise.all([
      readConversationEntries(database, conversationID, command.contextId),
      access.canDevelop(command.createdBy, command.projectId),
      resolveConfiguredConnection(),
      skills.load(authority.skillRevisionIds),
    ]);
    const history = filterVisibleEntries(rawHistory, canDevelop);
    const request = planningRequest(command, history);
    const technicalPlanning =
      request?.payload["intent"] === "technical-planning" || request?.payload["technicalBase"]
        ? technicalPlanningBaseInput.parse(request?.payload["technicalBase"])
        : undefined;
    const connection =
      resolvedConnection ??
      (technicalPlanning
        ? resolveEnvTechnicalConnection(authority.modelId)
        : installationPlanningConnection());
    const previousTechnicalDesign =
      technicalPlanning?.previousDesignId && command.ticketId
        ? await readPreviousTechnicalDesign(
            database,
            command.ticketId,
            technicalPlanning.previousDesignId,
          )
        : undefined;
    return {
      canDevelop,
      history,
      connection,
      loadedSkills,
      request,
      technicalPlanning,
      previousTechnicalDesign,
    };
  } catch (cause) {
    await turns.failPending(
      owner.id,
      token,
      cause instanceof CommandError
        ? cause.message
        : "Project Agent unavailable before dispatch. Your input is saved.",
    );
    throw cause;
  }
}

export function resolveResponseLocale(
  command: ProjectTurnCommand,
  request: ConversationEntry | undefined,
  history: readonly ConversationEntry[],
): ResponseLocale | undefined {
  if (command.locale) return command.locale;
  const fromRequest = responseLocaleInput.safeParse(request?.payload["locale"]);
  if (fromRequest.success) return fromRequest.data;
  const latestUserWithLocale = history.findLast(
    (entry) =>
      entry.actor === "user" && responseLocaleInput.safeParse(entry.payload["locale"]).success,
  );
  const parsed = responseLocaleInput.safeParse(latestUserWithLocale?.payload["locale"]);
  return parsed.success ? parsed.data : undefined;
}

async function generateAndHandleTurnOutput(
  deps: ProjectTurnExecutionDeps,
  owner: AgentTurnRecord,
  token: string,
  command: ProjectTurnCommand,
  authority: Extract<AgentTurnRecord["authority"], { mode: "plan" }>,
  input: ConversationEntry,
  prepared: PreparedTurnContext,
  state: ReturnType<typeof createTurnObservationState>,
  abort: AbortController,
  authorizeExecution: () => Promise<void>,
  observer?: ProjectResponseObserver,
): Promise<ProjectAgentOutput | null> {
  const { database, turns, usage, progress } = deps;
  const {
    canDevelop,
    history,
    connection,
    loadedSkills,
    request,
    technicalPlanning,
    previousTechnicalDesign,
  } = prepared;
  const responseLocale = resolveResponseLocale(command, request, history);
  const streamableMessage =
    command.kind === "project-message" && command.intent !== "requirements-interview";
  let tools: Awaited<ReturnType<typeof assembleTurnTools>> | undefined;
  try {
    const [assembledTools, streamRuntime] = await Promise.all([
      assembleTurnTools(
        deps,
        owner,
        token,
        command,
        abort.signal,
        authorizeExecution,
        state,
        technicalPlanning,
        canDevelop,
      ).then((assembled) => {
        tools = assembled;
        return assembled;
      }),
      streamableMessage ? deps.getStreamRuntime() : Promise.resolve(undefined),
    ]);
    return await generateProjectResponse({
      ...(streamableMessage && streamRuntime ? { runId: owner.id, streamRuntime } : {}),
      kabiroTools: assembledTools.kabiroTools,
      attachmentContext: assembledTools.attachmentContext,
      attachmentRead: assembledTools.attachmentRead,
      mcpTools: assembledTools.mcpTools,
      skillsLoaded: assembledTools.skillsLoaded,
      research: assembledTools.research,
      orchestratorMode:
        command.ticketId === null && (command.kind !== "project-message" || !command.intent),
      requirementsInterview: isRequirementsInterview(command, history),
      ...(technicalPlanning ? { technicalPlanning } : {}),
      ...(previousTechnicalDesign ? { previousTechnicalDesign } : {}),
      ...(responseLocale ? { responseLocale } : {}),
      mode: authority.mode,
      modelId: authority.modelId,
      connection,
      prompt: input.body,
      inputEntryId: input.id,
      history,
      signal: abort.signal,
      usageObserved: (observation) => usage.record(owner.id, observation),
      progress: (value) => {
        progress.set(owner.id, value);
        observer?.progress?.(owner.id, value);
        if (streamRuntime) void streamRuntime.publishProgress(owner.id, value).catch(() => {});
      },
      ...(observer && streamableMessage
        ? {
            answerText: async (text: string) => {
              observer.answerText(owner.id, text);
            },
          }
        : {}),
      usageSink: recordedMastraUsage(database, {
        id: `turn:${owner.id}`,
        projectID: command.projectId,
        userID: command.createdBy,
        purpose: "requirements",
        provider: connection.provider ?? "openai",
        model: authority.modelId,
      }),
      skills: loadedSkills,
      requiredSkillRevisionIds: authority.requiredSkillRevisionIds,
    });
  } catch (cause) {
    const classified = classifyExecutionFailure(cause, abort.signal.reason);
    const settled = await turns.settle(owner.id, token, classified.status, classified.summary);
    if (!settled) deps.onDispatchStarted(owner.id);
    if (classified.status === "stopped") return null;
    throw classified.errorToThrow;
  } finally {
    await tools?.close();
  }
}

export async function executeProjectTurn(
  deps: ProjectTurnExecutionDeps,
  record: AgentTurnRecord,
  observer?: ProjectResponseObserver,
  turnAbort?: AbortController,
) {
  const { access, turns, progress, responses } = deps;
  const owner = await turns.claimPending(record.id);
  if (!owner?.ownerToken) return;
  if (deps.isClosed()) {
    await turns.releasePending(owner.id, owner.ownerToken);
    return;
  }
  const token = owner.ownerToken;
  const { command, authority } = owner;
  if (
    !command.conversationId ||
    authority.mode === "build" ||
    (command.kind !== "project-message" && command.kind !== "project-answer")
  )
    throw new Error("Project turn required");

  const prepared = await prepareTurnExecutionContext(
    deps,
    owner,
    token,
    command,
    command.conversationId,
  );
  if (!prepared) return;

  const input = prepared.history.find((entry) => entry.payload["commandId"] === command.commandId);
  if (!input) {
    await turns.failPending(owner.id, token, "The admitted Project input could not be found.");
    throw new Error("Admitted Project input missing");
  }

  if (!(await turns.beginDispatch(owner.id, token))) {
    await turns.failPending(owner.id, token, "The conversation authority changed before dispatch.");
    throw new CommandError("conflict", "The conversation changed before Agent dispatch");
  }

  const abort = turnAbort ?? new AbortController();
  responses.add(abort);
  if (deps.isClosed()) abort.abort();

  const state = createTurnObservationState(prepared.history, command.ticketId);
  const authorizeExecution = async () => {
    abort.signal.throwIfAborted();
    // Turn validation already checks live account and Project access inside
    // the same transaction as conversation ownership. Do not repeat it per token.
    if (!(await turns.validateExecution(owner.id, token)))
      throw new CommandError("conflict", "The Agent no longer owns this conversation authority");
    if (prepared.technicalPlanning || state.codeRead)
      await access.requireDevelopment(command.createdBy, command.projectId);
  };

  const stopLeaseRenewal = startLeaseRenewal({
    intervalMS: 10_000,
    unref: true,
    renew: async () => {
      if (!(await turns.renew(owner.id, token))) {
        deps.onDispatchStarted(owner.id);
        abort.abort(new CommandError("conflict", "The Agent execution authority changed"));
      }
    },
    onError: () => {
      deps.onDispatchStarted(owner.id);
      abort.abort();
    },
  });

  try {
    deps.setDeveloperRestricted?.(owner.id, () =>
      Boolean(prepared.technicalPlanning || state.codeRead),
    );
    const output = await generateAndHandleTurnOutput(
      deps,
      owner,
      token,
      command,
      authority,
      input,
      prepared,
      state,
      abort,
      authorizeExecution,
      observer,
    );
    if (!output) return;

    try {
      await publishProjectOutput(
        deps,
        owner,
        token,
        output,
        state,
        prepared.technicalPlanning,
        prepared.request?.payload["intent"] === "full-planning"
          ? String(prepared.request.payload["sourceCommit"])
          : undefined,
      );
    } catch (cause) {
      // Ensure an expired-lease settlement refusal is handed to recovery
      // rather than stranded until process restart.
      deps.onDispatchStarted(owner.id);
      throw cause;
    }
  } finally {
    progress.delete(owner.id);
    responses.delete(abort);
    await stopLeaseRenewal();
  }
}
