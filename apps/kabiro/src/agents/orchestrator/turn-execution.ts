import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";
import { monitoringHook, monitoringIncident, project } from "#db/schema";
import {
  type attachmentToolCallInput,
  attachmentURL,
  type InterviewAnswer,
  type InterviewQuestion,
  interviewQuestionInput,
  type ResponseLocale,
  responseLocaleInput,
} from "#domain/conversation";
import { modelProvider } from "#domain/models";
import { type TechnicalPlanningBase, technicalPlanningBaseInput } from "#domain/requirement";
import {
  createKabiroTools,
  defineZodMcpTool,
  type MCPSourceTool,
  mcpSourceTools,
  readProjectReleasesSummary,
} from "../../integrations/mcp/api";
import { createAttachmentTools } from "../../planning/attachments/api";
import type { codeReadInput } from "../../planning/knowledge/contracts";
import { readPreviousTechnicalDesign } from "../../planning/technical-design/api";
import { canDevelopIn, projectDevelopmentAuthorityIn } from "../../platform/access/api";
import { recordedModelUsage } from "../../platform/usage/api";
import { CommandError } from "../../shared/command-error";
import {
  appendConversationEntry,
  type ConversationEntry,
  lockConversation,
  readConversationEntries,
} from "../conversations/api";
import { installationPlanningConnection } from "../models/api";
import type { ResolvedModelConnection } from "../models/inference-contracts";
import { generateProjectResponse } from "./adapter";
import { readResearch, searchResearch } from "./research-service";
import {
  filterVisibleEntries,
  type ProjectResponseObserver,
  type ProjectTurn,
  type ProjectTurnCommand,
  type ProjectTurnExecutionDeps,
} from "./turn-admission";
import {
  citationSourceKey,
  classifyExecutionFailure,
  type PlanningKind,
  publishProjectOutput,
  type TurnObservationState,
} from "./turn-publication";

export const canAdvanceInterviewRound = (question: InterviewQuestion, answer: InterviewAnswer) =>
  question.type === "free-text" || !answer.customText;

export function resolvePlanningKind(
  command: ProjectTurnCommand,
  sourceEntry: ConversationEntry | undefined,
): PlanningKind {
  if (command.kind === "project-message") {
    if (command.intent === "technical-planning" || sourceEntry?.payload["technicalBase"])
      return "technical";
    return command.intent === "requirements-interview" || command.intent === "full-planning"
      ? "interview"
      : "general";
  }
  const kind = sourceEntry?.payload["planningKind"];
  return kind === "technical" || kind === "interview" ? kind : "general";
}

export function resolveEnvTechnicalConnection(modelId: string): ResolvedModelConnection {
  const [buildModel, planningModel, apiKey] = [
    process.env["KABIRO_AGENT_MODEL_ID"]?.trim(),
    process.env["KABIRO_PROJECT_AGENT_MODEL"]?.trim(),
    process.env["KABIRO_MODEL_API_KEY"]?.trim(),
  ];
  if (buildModel && apiKey && (modelId === buildModel || modelId !== planningModel)) {
    const baseURL = process.env["KABIRO_MODEL_BASE_URL"]?.trim();
    const provider = modelProvider.parse(process.env["KABIRO_MODEL_PROVIDER"]?.trim() || "openai");
    return { provider, ...(baseURL ? { baseURL: baseURL.replace(/\/$/, "") } : {}), apiKey };
  }
  return installationPlanningConnection();
}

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

const READ_ONLY_INTERVIEW_TOOLS = new Set(["searchProject", "readProject"]);

function buildStudioTool(
  database: ProjectTurnExecutionDeps["database"],
  scope: { projectID: string; authorize(): Promise<void>; signal: AbortSignal },
): MCPSourceTool {
  return defineZodMcpTool(scope, {
    name: "inspect_system_studio",
    description:
      "Inspect live System Studio state for this Project: observed OTLP services/edges, open production incidents, and recent immutable releases. Read-only untrusted telemetry; never authorizes changes.",
    schema: z.object({}).strict(),
    maxChars: 6_000,
    execute: async () => {
      const [hooks, incidents, { releases }, [projectRow]] = await Promise.all([
        database.db
          .select({ id: monitoringHook.id })
          .from(monitoringHook)
          .where(
            and(eq(monitoringHook.projectId, scope.projectID), eq(monitoringHook.enabled, true)),
          )
          .limit(1),
        database.db
          .select({
            id: monitoringIncident.id,
            title: monitoringIncident.title,
            state: monitoringIncident.state,
            ticketId: monitoringIncident.ticketId,
            lastSeenAt: monitoringIncident.lastSeenAt,
          })
          .from(monitoringIncident)
          .where(eq(monitoringIncident.projectId, scope.projectID))
          .orderBy(desc(monitoringIncident.lastSeenAt))
          .limit(10),
        readProjectReleasesSummary(database.db, scope.projectID, { limit: 5, onlyPublished: true }),
        database.db
          .select({ otelTopology: project.otelTopology })
          .from(project)
          .where(eq(project.id, scope.projectID))
          .limit(1),
      ]);
      return {
        hasMonitoringHook: hooks.length > 0,
        observedOtel: projectRow?.otelTopology ?? { services: [], edges: [] },
        releases: releases.map((r) => ({
          version: r.version,
          commitSha: r.commitSha.slice(0, 7),
          publishedAt: r.publishedAt?.toISOString() ?? null,
        })),
        incidents: incidents.map((i) => ({ ...i, lastSeenAt: i.lastSeenAt.toISOString() })),
      };
    },
  });
}

async function assembleTurnTools(
  deps: ProjectTurnExecutionDeps,
  owner: ProjectTurn,
  command: ProjectTurnCommand,
  signal: AbortSignal,
  authorizeExecution: () => Promise<void>,
  state: TurnObservationState,
  technicalPlanning?: TechnicalPlanningBase,
  canDevelop?: boolean,
  requirementsInterview?: boolean,
) {
  const { database, knowledge } = deps;
  const attachmentTools = createAttachmentTools(database);
  const observedSearch = (query: string, source?: "knowledge" | "ticket" | "epic") =>
    searchResearch(database, command.projectId, command.createdBy, query, source);
  const observedRead = async (
    source: "knowledge" | "ticket" | "epic",
    id: string,
    offset?: number,
    expectedVersion?: number,
  ) => {
    const result = await readResearch(
      database,
      command.projectId,
      command.createdBy,
      source,
      id,
      offset,
      expectedVersion,
    );
    state.observedSources.add(`${source}:${id}`);
    if (result.attachments?.length)
      await attachmentTools.discover(
        owner.id,
        result.attachments.map((aid) => attachmentURL(aid)).join("\n"),
      );
    return result;
  };
  const baseTools = createKabiroTools({
    database,
    turn: {
      id: owner.id,
      kind: "plan",
      projectId: command.projectId,
      ticketId: command.ticketId,
      conversationId: command.conversationId,
      userId: command.createdBy,
      contextId: command.contextId ?? null,
      personalChat:
        command.kind === "project-message" && command.ticketId === null && !command.intent,
    },
    signal,
    authorize: authorizeExecution,
    canDevelop: () => canDevelopIn(database.db, command.createdBy, command.projectId),
    requireDevelopment: () =>
      projectDevelopmentAuthorityIn(database.db, command.createdBy, command.projectId),
    ...(deps.coordinator ? { coordinator: deps.coordinator } : {}),
    created: (id) => state.observedSources.add(`ticket:${id}`),
    observedTicket: (id) => state.observedSources.add(`ticket:${id}`),
    search: ({ query, source }) => observedSearch(query, source),
    read: ({ source, id, offset, expectedVersion }) =>
      observedRead(source, id, offset, expectedVersion),
  });
  const [canInspectStudio, mcpTools] = await Promise.all([
    requirementsInterview
      ? Promise.resolve(false)
      : canDevelop !== undefined
        ? Promise.resolve(canDevelop)
        : canDevelopIn(database.db, command.createdBy, command.projectId),
    deps.mcp && !requirementsInterview
      ? mcpSourceTools(
          deps.mcp,
          owner.id,
          command.projectId,
          command.createdBy,
          authorizeExecution,
          signal,
        )
      : Promise.resolve([]),
  ]);
  return {
    kabiroTools: [
      ...(requirementsInterview
        ? baseTools.filter((t) => READ_ONLY_INTERVIEW_TOOLS.has(t.name))
        : baseTools),
      ...(canInspectStudio
        ? [
            buildStudioTool(database, {
              projectID: command.projectId,
              authorize: async () => {
                await authorizeExecution();
                await projectDevelopmentAuthorityIn(
                  database.db,
                  command.createdBy,
                  command.projectId,
                );
              },
              signal,
            }),
          ]
        : []),
    ],
    attachmentContext: "",
    attachmentRead: async (call: z.infer<typeof attachmentToolCallInput>) => {
      const result = await attachmentTools.call(owner.id, call);
      if (call.name === "attachment_read")
        state.observedSources.add(`attachment:${call.arguments.id}`);
      return result;
    },
    mcpTools,
    research: {
      authorize: authorizeExecution,
      search: observedSearch,
      read: observedRead,
      ...(knowledge && canInspectStudio
        ? {
            code: {
              projectID: command.projectId,
              authorize: () =>
                projectDevelopmentAuthorityIn(database.db, command.createdBy, command.projectId),
              paths: async (query: string) => {
                const res = await knowledge.codePaths(
                  command.projectId,
                  query,
                  command.createdBy,
                  technicalPlanning?.sourceCommit,
                );
                state.codeRead = true;
                return res;
              },
              read: async (value: z.infer<typeof codeReadInput>) => {
                if (technicalPlanning && value.commitSha !== technicalPlanning.sourceCommit)
                  throw new CommandError(
                    "conflict",
                    "Read the source pinned to this Technical Planning task.",
                  );
                const res = await knowledge.code(command.projectId, value, command.createdBy);
                state.codeRead = true;
                state.observedSources.add(`code:${value.commitSha}:${value.path}`);
                return res;
              },
            },
          }
        : {}),
    },
  };
}

async function tryAdvanceInterviewRound(
  deps: ProjectTurnExecutionDeps,
  owner: ProjectTurn,
  command: ProjectTurnCommand,
  history: ConversationEntry[],
) {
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
    const current = await lockConversation(tx, command.conversationId);
    if (!current || current.version !== owner.authority.conversationVersion)
      throw new CommandError("conflict", "Interview changed");
    const carry = Object.fromEntries(
      (["visibility", "planningKind", "technicalBase", "fullPlanningSource"] as const).flatMap(
        (k) => (question.payload[k] !== undefined ? [[k, question.payload[k]]] : []),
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
      requirementRevisionId: null,
      ...(command.contextId ? { contextId: command.contextId } : {}),
    });
  });
  deps.onOutcome?.(owner.id, "completed", "Answer saved. Next question ready.");
  return true;
}

async function prepareTurnExecutionContext(deps: ProjectTurnExecutionDeps, owner: ProjectTurn) {
  const { database, modelConnections, skills } = deps;
  const { command, authority } = owner;
  const resolveConn = () =>
    authority.modelConnection
      ? modelConnections.resolve(
          authority.modelConnection.connectionID,
          authority.modelConnection.version,
        )
      : Promise.resolve(undefined);
  const isAnswer = command.kind === "project-answer";
  const [rawHistory, canDevelop, prefetched] = await Promise.all([
    readConversationEntries(database, command.conversationId, command.contextId),
    canDevelopIn(database.db, command.createdBy, command.projectId),
    isAnswer
      ? Promise.resolve(undefined)
      : Promise.all([resolveConn(), skills.load(authority.skillRevisionIds)]),
  ]);
  const history = filterVisibleEntries(rawHistory, canDevelop);
  if (isAnswer && (await tryAdvanceInterviewRound(deps, owner, command, history))) return null;
  const sourceEntry = isAnswer
    ? history.find((e) => e.id === command.questionEntryId)
    : history.find((e) => e.payload["commandId"] === command.commandId);
  const planningKind = resolvePlanningKind(command, sourceEntry);
  const technicalPlanning =
    planningKind === "technical" && sourceEntry?.payload["technicalBase"]
      ? technicalPlanningBaseInput.parse(sourceEntry.payload["technicalBase"])
      : undefined;
  const fullPlanningSource =
    command.kind === "project-message"
      ? command.intent === "full-planning" &&
        typeof sourceEntry?.payload["sourceCommit"] === "string"
        ? sourceEntry.payload["sourceCommit"]
        : undefined
      : typeof sourceEntry?.payload["fullPlanningSource"] === "string"
        ? sourceEntry.payload["fullPlanningSource"]
        : undefined;
  const [[resolvedConnection, loadedSkills], previousTechnicalDesign] = await Promise.all([
    prefetched
      ? Promise.resolve(prefetched)
      : Promise.all([resolveConn(), skills.load(authority.skillRevisionIds)]),
    technicalPlanning?.previousDesignId && command.ticketId
      ? readPreviousTechnicalDesign(database, command.ticketId, technicalPlanning.previousDesignId)
      : Promise.resolve(undefined),
  ]);
  deps.onSkillsLoaded?.(
    owner.id,
    loadedSkills.map((s) => ({
      id: s.id,
      name: s.content.name,
      revision: s.revision,
      digest: s.digest,
      loaded: true,
    })),
  );
  return {
    canDevelop,
    history,
    connection:
      resolvedConnection ??
      (technicalPlanning
        ? resolveEnvTechnicalConnection(authority.modelId)
        : installationPlanningConnection()),
    loadedSkills,
    planningKind,
    technicalPlanning,
    fullPlanningSource,
    previousTechnicalDesign,
  };
}

const initObservationState = (
  history: ConversationEntry[],
  ticketId: string | null,
): TurnObservationState => {
  const observedSources = new Set(history.flatMap((e) => e.citations.map(citationSourceKey)));
  if (ticketId) observedSources.add(`ticket:${ticketId}`);
  return {
    codeRead: history.some(
      (e) =>
        e.payload["visibility"] === "developer" || e.citations.some((c) => c.source === "code"),
    ),
    observedSources,
  };
};

export async function executeProjectTurn(
  deps: ProjectTurnExecutionDeps,
  owner: ProjectTurn,
  observer?: ProjectResponseObserver,
  turnAbort?: AbortController,
) {
  const { database, progress, responses } = deps;
  if (deps.isClosed()) return;
  const { command, authority } = owner;

  let prepared: Awaited<ReturnType<typeof prepareTurnExecutionContext>>;
  try {
    prepared = await prepareTurnExecutionContext(deps, owner);
  } catch (cause) {
    deps.onOutcome?.(
      owner.id,
      "failed",
      cause instanceof CommandError
        ? cause.message
        : "Project Agent unavailable before dispatch. Your input is saved.",
    );
    throw cause;
  }
  if (!prepared) return;

  const input = prepared.history.find((e) => e.payload["commandId"] === command.commandId);
  if (!input) {
    deps.onOutcome?.(owner.id, "failed", "The admitted Project input could not be found.");
    throw new Error("Admitted Project input missing");
  }

  const abort = turnAbort ?? new AbortController();
  responses.add(abort);
  if (deps.isClosed()) abort.abort();

  const state = initObservationState(prepared.history, command.ticketId);
  const authorizeExecution = async () => {
    abort.signal.throwIfAborted();
    if (prepared.technicalPlanning || state.codeRead)
      await projectDevelopmentAuthorityIn(database.db, command.createdBy, command.projectId);
  };

  try {
    deps.setDeveloperRestricted?.(owner.id, () =>
      Boolean(prepared.technicalPlanning || state.codeRead),
    );
    const requirementsInterview = prepared.planningKind === "interview";
    let output: Awaited<ReturnType<typeof generateProjectResponse>>;
    try {
      const assembled = await assembleTurnTools(
        deps,
        owner,
        command,
        abort.signal,
        authorizeExecution,
        state,
        prepared.technicalPlanning,
        prepared.canDevelop,
        requirementsInterview,
      );
      const responseLocale = resolveResponseLocale(command, prepared.history);
      output = await generateProjectResponse({
        ...(observer ? { answerText: (text: string) => observer.answerText(owner.id, text) } : {}),
        ...assembled,
        orchestratorMode:
          command.ticketId === null && (command.kind !== "project-message" || !command.intent),
        requirementsInterview,
        fastInterviewQuestions: requirementsInterview && command.kind === "project-message",
        ...(prepared.technicalPlanning && { technicalPlanning: prepared.technicalPlanning }),
        ...(prepared.previousTechnicalDesign && {
          previousTechnicalDesign: prepared.previousTechnicalDesign,
        }),
        ...(responseLocale && { responseLocale }),
        mode: authority.mode,
        modelId: authority.modelId,
        connection: prepared.connection,
        cacheAffinity: `project:${command.projectId}:conv:${command.conversationId}`,
        prompt: input.body,
        inputEntryId: input.id,
        history: prepared.history,
        signal: abort.signal,
        progress: (val) => {
          progress.set(owner.id, val);
          observer?.progress?.(owner.id, val);
          deps.streamRuntime.publishProgress(owner.id, val);
        },
        usageSink: recordedModelUsage(database, {
          id: `turn:${owner.id}`,
          projectID: command.projectId,
          userID: command.createdBy,
          purpose: "requirements",
          provider: prepared.connection.provider ?? "openai",
          model: authority.modelId,
        }),
        skills: prepared.loadedSkills,
        requiredSkillRevisionIds: authority.requiredSkillRevisionIds,
      });
    } catch (cause) {
      const classified = classifyExecutionFailure(cause, abort.signal.reason);
      deps.onOutcome?.(owner.id, classified.status, classified.summary);
      if (classified.status === "stopped") return;
      throw classified.errorToThrow;
    }

    await publishProjectOutput(
      deps,
      owner,
      output,
      state,
      prepared.planningKind,
      prepared.technicalPlanning,
      prepared.fullPlanningSource,
    );
  } finally {
    progress.delete(owner.id);
    responses.delete(abort);
  }
}
