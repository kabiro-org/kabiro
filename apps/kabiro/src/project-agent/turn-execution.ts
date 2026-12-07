import { z } from "zod";
import { interviewQuestionInput, type ProjectAgentOutput } from "#domain/conversation/conversation";
import { modelProvider } from "#domain/conversation/model-connection";
import type { SkillRevision } from "#domain/conversation/skills";
import {
  type TechnicalPlanningBase,
  technicalPlanningBaseInput,
} from "#domain/requirement/technical-design";
import type { createAgentTurnStore } from "../agent/api";
import type { AgentTurnRecord } from "../agent/turn-record";
import { CommandError } from "../command-error";
import {
  appendConversationEntry,
  type ConversationEntry,
  lockConversation,
  readConversationEntries,
} from "../conversations/api";
import type { ResolvedModelConnection } from "../models/inference-contracts";
import { installationPlanningConnection } from "../models/resolver";
import { recordedMastraUsage } from "../usage/record-mastra";
import { generateProjectResponse } from "./adapter";
import { isRequirementsInterview, planningRequest } from "./interview-intent";
import { canAdvanceInterviewRound } from "./interview-round";
import { classifyExecutionFailure, publishProjectOutput } from "./turn-publication";
import {
  assembleTurnTools,
  createTurnObservationState,
  type ProjectTurnCommand,
} from "./turn-tools";
import {
  filterVisibleEntries,
  type ProjectResponseObserver,
  type ProjectTurnExecutionDeps,
} from "./turn-types";

async function tryAdvanceInterviewRound(
  turns: ReturnType<typeof createAgentTurnStore>,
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
  await turns.settle(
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
  return true;
}

function startLeaseRenewal(
  turns: ReturnType<typeof createAgentTurnStore>,
  ownerID: string,
  token: string,
  abort: AbortController,
) {
  let renewal: Promise<void> | undefined;
  const timer = setInterval(() => {
    if (renewal) return;
    renewal = turns
      .renew(ownerID, token)
      .then((owned) => {
        if (!owned)
          abort.abort(new CommandError("conflict", "The Agent execution authority changed"));
      })
      .catch(() => abort.abort())
      .finally(() => {
        renewal = undefined;
      });
  }, 10_000);
  timer.unref();
  return async () => {
    clearInterval(timer);
    await renewal;
  };
}

function installationCodingConnection(): ResolvedModelConnection | undefined {
  const apiKey = process.env["KABIRO_MODEL_API_KEY"]?.trim();
  if (!apiKey) return undefined;
  const baseURL = process.env["KABIRO_MODEL_BASE_URL"]?.trim();
  const provider = modelProvider.parse(process.env["KABIRO_MODEL_PROVIDER"]?.trim() || "openai");
  return { provider, ...(baseURL ? { baseURL: baseURL.replace(/\/$/, "") } : {}), apiKey };
}

export function resolveEnvTechnicalConnection(modelId: string): ResolvedModelConnection {
  const buildModel = process.env["KABIRO_AGENT_MODEL_ID"]?.trim();
  const planningModel = process.env["KABIRO_PROJECT_AGENT_MODEL"]?.trim();
  const preferCoding = Boolean(buildModel) && (modelId === buildModel || modelId !== planningModel);
  if (preferCoding) {
    const coding = installationCodingConnection();
    if (coding) return coding;
  }
  return installationPlanningConnection();
}

type PreparedTurnContext = {
  history: ConversationEntry[];
  connection: ResolvedModelConnection;
  loadedSkills: SkillRevision[];
  request: ConversationEntry | undefined;
  technicalPlanning: TechnicalPlanningBase | undefined;
};

async function prepareTurnExecutionContext(params: {
  deps: ProjectTurnExecutionDeps;
  owner: AgentTurnRecord;
  token: string;
  command: ProjectTurnCommand;
  conversationID: string;
}): Promise<PreparedTurnContext | null> {
  const { deps, owner, token, command, conversationID } = params;
  const { database, access, turns, modelConnections, skills } = deps;
  const { authority } = owner;
  try {
    const rawHistory = await readConversationEntries(database, conversationID, command.contextId);
    const canDevelop = await access.canDevelop(command.createdBy, command.projectId);
    const history = filterVisibleEntries(rawHistory, canDevelop);
    if (await tryAdvanceInterviewRound(turns, owner, token, command, conversationID, history))
      return null;
    const request = planningRequest(command, history);
    const technicalPlanning =
      request?.payload["intent"] === "technical-planning" || request?.payload["technicalBase"]
        ? technicalPlanningBaseInput.parse(request?.payload["technicalBase"])
        : undefined;
    const connection = authority.modelConnection
      ? await modelConnections.resolve(
          authority.modelConnection.connectionID,
          authority.modelConnection.version,
        )
      : technicalPlanning
        ? resolveEnvTechnicalConnection(authority.modelId)
        : installationPlanningConnection();
    const loadedSkills = await skills.load(authority.skillRevisionIds);
    return { history, connection, loadedSkills, request, technicalPlanning };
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

async function generateAndHandleTurnOutput(params: {
  deps: ProjectTurnExecutionDeps;
  owner: AgentTurnRecord;
  token: string;
  command: ProjectTurnCommand;
  authority: Extract<AgentTurnRecord["authority"], { mode: "plan" }>;
  input: ConversationEntry;
  prepared: PreparedTurnContext;
  state: ReturnType<typeof createTurnObservationState>;
  abort: AbortController;
  authorizeExecution: () => Promise<void>;
  observer?: ProjectResponseObserver | undefined;
}): Promise<ProjectAgentOutput | null> {
  const {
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
  } = params;
  const { database, access, turns, usage, progress } = deps;
  const { history, connection, loadedSkills, technicalPlanning } = prepared;
  const streamableMessage =
    command.kind === "project-message" && command.intent !== "requirements-interview";
  let tools: Awaited<ReturnType<typeof assembleTurnTools>> | undefined;
  try {
    tools = await assembleTurnTools(deps, {
      owner,
      token,
      command,
      signal: abort.signal,
      authorizeExecution,
      ...(technicalPlanning ? { technicalPlanning } : {}),
      state,
    });
    const streamRuntime = streamableMessage ? await deps.getStreamRuntime() : undefined;
    return await generateProjectResponse({
      ...(streamableMessage && streamRuntime
        ? {
            runId: owner.id,
            streamRuntime,
            durableCheckpoints: Boolean(technicalPlanning),
          }
        : {}),
      kabiroTools: tools.kabiroTools,
      attachmentContext: tools.attachmentContext,
      attachmentRead: tools.attachmentRead,
      mcpTools: tools.mcpTools,
      skillsLoaded: tools.skillsLoaded,
      research: tools.research,
      orchestratorMode:
        command.ticketId === null && (command.kind !== "project-message" || !command.intent),
      requirementsInterview: isRequirementsInterview(command, history),
      ...(technicalPlanning ? { technicalPlanning } : {}),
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
        if (streamRuntime) {
          void streamRuntime.publishProgress(owner.id, value).catch(() => {});
        }
      },
      ...(observer && streamableMessage
        ? {
            answerText: async (text: string) => {
              if (state.codeRead)
                await access.requireDevelopment(command.createdBy, command.projectId);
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
    await turns.settle(owner.id, token, classified.status, classified.summary);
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
  const { database, access, turns, progress, responses } = deps;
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

  const prepared = await prepareTurnExecutionContext({
    deps,
    owner,
    token,
    command,
    conversationID: command.conversationId,
  });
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

  const authorizeExecution = async () => {
    abort.signal.throwIfAborted();
    // Turn validation already checks live account and Project access inside
    // the same transaction as conversation ownership. Do not repeat it per token.
    if (!(await turns.validateExecution(owner.id, token)))
      throw new CommandError("conflict", "The Agent no longer owns this conversation authority");
    if (prepared.technicalPlanning)
      await access.requireDevelopment(command.createdBy, command.projectId);
  };

  const stopLeaseRenewal = startLeaseRenewal(turns, owner.id, token, abort);
  // Observe normal dispatches too, not only work found at process startup.
  // A provider promise may outlive its lease, or settlement may correctly
  // refuse an expired owner. Neither may leave the UI busy indefinitely.
  deps.onDispatchStarted(owner.id);

  try {
    const state = createTurnObservationState(prepared.history, command.ticketId);
    deps.setDeveloperRestricted?.(owner.id, () =>
      Boolean(prepared.technicalPlanning || state.codeRead),
    );
    const output = await generateAndHandleTurnOutput({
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
    });
    if (!output) return;

    await publishProjectOutput(
      {
        database,
        turns,
        ...(deps.knowledge ? { knowledge: deps.knowledge } : {}),
        ...(deps.broadcastPhraser ? { broadcastPhraser: deps.broadcastPhraser } : {}),
      },
      {
        owner,
        token,
        output,
        codeRead: state.codeRead,
        ...(prepared.technicalPlanning ? { technicalPlanning: prepared.technicalPlanning } : {}),
        ...(prepared.request?.payload["intent"] === "full-planning"
          ? { fullPlanningSourceCommit: String(prepared.request.payload["sourceCommit"]) }
          : {}),
        readCodeSources: state.readCodeSources,
        projectSources: state.projectSources,
        learningArtifacts: state.learningArtifacts,
      },
    );
  } finally {
    progress.delete(owner.id);
    responses.delete(abort);
    await stopLeaseRenewal();
  }
}
