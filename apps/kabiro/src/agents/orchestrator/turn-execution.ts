import { type ExecutableTool, type ToolInput, tool } from "@opencode/ai";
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
import {
  boundedMCPTools,
  connectRemoteMCP,
  createMCPController,
  MCP_LIMITS,
  type ResolvedMCP,
} from "../../integrations/mcp/controller";
import { createAttachmentTools } from "../../planning/attachments/api";
import type { codeReadInput } from "../../planning/knowledge/contracts";
import { canDevelopIn } from "../../platform/access/authority";
import { reportFailure } from "../../platform/server/failure-log";
import { resolveImageDigest, searchWeb, webSearchEnabled } from "../../platform/setup/web-tools";
import { admitTokenUsageIn, recordedModelUsage } from "../../platform/usage/api";
import { CommandError } from "../../shared/command-error";
import { runBounded } from "../../shared/run-bounded";
import {
  appendConversationEntry,
  type ConversationEntry,
  readConversation,
  readConversationEntries,
} from "../conversations/api";
import { assertConnectionAllowedIn, installationPlanningConnection } from "../models/api";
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

export function mcpToolNames(catalog: readonly { serverKey: string; name: string }[]): string[] {
  const bases = catalog.map((entry) =>
    `mcp_${entry.serverKey}_${entry.name}`.replace(/[^a-zA-Z0-9_-]/g, "_"),
  );
  const counts = new Map<string, number>();
  for (const base of bases) counts.set(base, (counts.get(base) ?? 0) + 1);
  const reserved = new Set(bases.filter((base) => base.length <= 64 && counts.get(base) === 1));
  const used = new Set<string>();
  return catalog.map((entry, index) => {
    const base = bases[index] as string;
    let name = base;
    if (base.length > 64 || counts.get(base) !== 1) {
      let attempt = 0;
      do {
        const hash = createHash("sha256")
          .update(JSON.stringify([entry.serverKey, entry.name, attempt++]))
          .digest("hex")
          .slice(0, 6);
        name = `${base.slice(0, 57)}_${hash}`;
      } while (used.has(name) || reserved.has(name));
    }
    used.add(name);
    return name;
  });
}

export async function connectPlanningMCPs(
  entries: readonly ResolvedMCP[],
  signal: AbortSignal,
  connect = connectRemoteMCP,
) {
  const connected: Array<
    { serverKey: string; remote: Awaited<ReturnType<typeof connectRemoteMCP>> } | undefined
  > = [];
  if (entries.length > MCP_LIMITS.servers)
    reportFailure("Orchestrator MCP server limit")(
      new Error("At most 8 remote servers are exposed per turn"),
    );
  await runBounded(
    entries.slice(0, MCP_LIMITS.servers),
    MCP_LIMITS.concurrency,
    async (entry, index) => {
      try {
        connected[index] = { serverKey: entry.content.key, remote: await connect(entry, signal) };
      } catch {
        reportFailure("Orchestrator MCP connection unavailable", { server: entry.content.key })(
          new Error("Remote MCP could not connect"),
        );
      }
    },
    { shouldStop: () => signal.aborted },
  );
  const servers = connected.flatMap((entry) => (entry ? [entry] : []));
  const identities = new Set<string>();
  const catalog = servers.flatMap(({ serverKey, remote }) =>
    boundedMCPTools(remote.tools, serverKey).flatMap((t) => {
      const identity = JSON.stringify([serverKey, t.name]);
      if (identities.has(identity)) {
        reportFailure("Duplicate MCP tool skipped", { server: serverKey })(
          new Error("Remote tool names must be unique"),
        );
        return [];
      }
      identities.add(identity);
      return [{ serverKey, name: t.name, definition: t, remote }];
    }),
  );
  if (catalog.length > MCP_LIMITS.toolsPerTurn)
    reportFailure("Orchestrator MCP tool limit")(
      new Error("At most 64 remote tools are exposed per turn"),
    );
  const admitted = catalog.slice(0, MCP_LIMITS.toolsPerTurn);
  const names = mcpToolNames(admitted);
  const tools: ExecutableTool[] = admitted.map((entry, index) =>
    tool({
      name: names[index] as string,
      description: entry.definition.description ?? entry.name,
      input: entry.definition.inputSchema as ToolInput,
      execute: (args) =>
        entry.remote.client.callTool(
          { name: entry.name, arguments: args as Record<string, unknown> },
          { signal, timeout: 120000 },
        ),
    }),
  );
  return { tools, clients: servers.map((entry) => entry.remote) };
}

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
        inspectStudio: canDevelop,
        developmentAccess: canDevelop,
        ...(deps.listRepoPaths && { listRepoPaths: deps.listRepoPaths }),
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
        canDevelop && {
          code: {
            projectID: command.projectId,
            paths: async (query: string) => {
              const res = await knowledge.codePaths(command.projectId, query, command.createdBy);
              state.codeRead = true;
              return res;
            },
            ...(knowledge.codeGrep && {
              grep: async (args: {
                query: string;
                pathPrefix?: string | undefined;
                caseSensitive?: boolean | undefined;
                limit?: number | undefined;
              }) => {
                const res = await knowledge.codeGrep?.(command.projectId, args, command.createdBy);
                state.codeRead = true;
                return res ?? { commitSha: "", matches: [], searchedFiles: 0, truncated: false };
              },
            }),
            read: async (value: z.infer<typeof codeReadInput>) => {
              const res = await knowledge.code(command.projectId, value, command.createdBy);
              state.codeRead = true;
              state.observedSources.add(`code:${value.commitSha}:${value.path}`);
              return res;
            },
          },
          resolveImageDigest: (imageRef: string) => resolveImageDigest(imageRef, { signal }),
        }),
      ...(webSearchEnabled() && {
        webSearch: (query: string, numResults?: number) => searchWeb(query, { numResults, signal }),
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
  const { database, models, skills } = deps;
  const { command, authority } = owner;
  const resolveConn = async () => {
    await assertConnectionAllowedIn(
      database.db,
      command.projectId,
      authority.modelConnection?.connectionID ?? null,
    );
    return authority.modelConnection
      ? models.resolveConnection(authority.modelConnection.connectionID)
      : undefined;
  };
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

function buildObservationState(
  history: readonly ConversationEntry[],
  ticketId: string | null,
): TurnObservationState {
  const observedSources = new Set(history.flatMap((e) => e.citations.map(citationSourceKey)));
  if (ticketId) observedSources.add(`ticket:${ticketId}`);
  return {
    codeRead: history.some(
      (e) =>
        e.payload["visibility"] === "developer" || e.citations.some((c) => c.source === "code"),
    ),
    observedSources,
  };
}
function stopIfAborted(abort: AbortController, live: LiveTurnState, fallback: string): boolean {
  if (!abort.signal.aborted) return false;
  live.outcome = {
    state: "stopped",
    summary: abort.signal.reason instanceof CommandError ? abort.signal.reason.message : fallback,
  };
  return true;
}

type PlanningMCPResult = Awaited<ReturnType<typeof connectPlanningMCPs>>;

function resolvePlanningMCP(
  deps: ProjectTurnExecutionDeps,
  command: ProjectTurnCommand,
  signal: AbortSignal,
): Promise<PlanningMCPResult> {
  return createMCPController(deps.database)
    .resolveAssignment("planning", deps.database.db, {
      projectID: command.projectId,
      userID: command.createdBy,
      personal: command.kind === "project-message" && command.ticketId === null && !command.intent,
    })
    .catch(() => {
      reportFailure("Orchestrator MCP assignments unavailable", {
        projectId: command.projectId,
      })(new Error("Connection choices could not be resolved"));
      return [];
    })
    .then((entries) => connectPlanningMCPs(entries, signal));
}

function discardPlanningMCP(pending: Promise<PlanningMCPResult> | undefined) {
  if (!pending) return;
  void pending.then(
    (remote) => Promise.allSettled(remote.clients.map((r) => r.client.close())),
    () => {},
  );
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
  const eagerMcpPromise =
    command.kind === "project-message" && command.intent !== "requirements-interview"
      ? resolvePlanningMCP(deps, command, abort.signal)
      : undefined;
  eagerMcpPromise?.catch(() => {});

  let prepared: Awaited<ReturnType<typeof prepareTurnExecutionContext>>;
  try {
    prepared = await prepareTurnExecutionContext(deps, owner, live);
  } catch (cause) {
    discardPlanningMCP(eagerMcpPromise);
    live.outcome = {
      state: "failed",
      summary:
        cause instanceof CommandError
          ? cause.message
          : "Project Agent unavailable before dispatch. Your input is saved.",
    };
    throw cause;
  }
  if (!prepared) {
    discardPlanningMCP(eagerMcpPromise);
    return;
  }

  const input = prepared.history.find((e) => e.payload["commandId"] === command.commandId);
  if (!input) {
    discardPlanningMCP(eagerMcpPromise);
    live.outcome = { state: "failed", summary: "The admitted Project input could not be found." };
    throw new Error("Admitted Project input missing");
  }

  if (deps.isClosed()) abort.abort();
  if (stopIfAborted(abort, live, "Turn stopped before dispatch.")) {
    discardPlanningMCP(eagerMcpPromise);
    return;
  }
  const state = buildObservationState(prepared.history, command.ticketId);

  const { requirementsInterview } = prepared;
  const remoteClients: Awaited<ReturnType<typeof connectRemoteMCP>>[] = [];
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
    const mcpTools: ExecutableTool[] = [];
    if (!requirementsInterview) {
      const remote = await (eagerMcpPromise ?? resolvePlanningMCP(deps, command, abort.signal));
      remoteClients.push(...remote.clients);
      mcpTools.push(...remote.tools);
    } else {
      discardPlanningMCP(eagerMcpPromise);
    }
    output = await generateProjectResponse({
      mcpTools,
      ...(observer?.answerText && {
        answerText: (text: string) => observer.answerText?.(owner.id, text),
      }),
      ...assembled,
      orchestratorMode:
        command.ticketId === null && (command.kind !== "project-message" || !command.intent),
      requirementsInterview,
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
      },
      usageSink: recordedModelUsage(deps.database, {
        id: `turn:${owner.id}`,
        projectID: command.projectId,
        ticketID: command.ticketId,
        runID: owner.id,
        userID: command.createdBy,
        purpose: "requirements",
        provider: prepared.connection.provider ?? "openai",
        model: authority.modelId,
      }),
      admitStep: async () => {
        await Promise.all([
          assertConnectionAllowedIn(
            deps.database.db,
            command.projectId,
            authority.modelConnection?.connectionID ?? null,
          ),
          admitTokenUsageIn(deps.database.db, command.projectId, {
            runID: owner.id,
            provider: prepared.connection.provider ?? "openai",
            model: authority.modelId,
          }),
        ]);
      },
      skills: prepared.loadedSkills,
    });
  } catch (cause) {
    const classified = classifyExecutionFailure(cause, abort.signal.reason);
    live.outcome = { state: classified.status, summary: classified.summary };
    if (classified.status === "stopped") return;
    throw classified.errorToThrow;
  } finally {
    await Promise.allSettled(remoteClients.map((remote) => remote.client.close()));
  }

  if (stopIfAborted(abort, live, "Turn stopped.")) return;
  const ticketBase = owner.context.ticket
    ? { id: owner.context.ticket.id, version: owner.context.ticket.version }
    : null;
  await publishProjectOutput(deps, owner, live, output, state, requirementsInterview, ticketBase);
}

import { createHash } from "node:crypto";
