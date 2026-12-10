import { Agent } from "@mastra/core/agent";
import { createScorer } from "@mastra/core/evals";
import { createTool } from "@mastra/core/tools";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import type { createDatabase, drizzleTransaction } from "#db/client";
import { projectAgent, projectAgentEval, projectAgentRun } from "#db/schema";
import {
  type AgentReasoningEffort,
  normalizeProjectAgentCapabilities,
  type ProjectAgentChatMessage,
  type ProjectAgentEvalView,
  type ProjectAgentKnowledgeDoc,
  type ProjectAgentRevision,
  type ProjectAgentRunStep,
  type ProjectAgentRunView,
  type ProjectAgentSkill,
  type ProjectAgentView,
  type RepoAgentSummary,
  slugifyAgentName,
} from "#domain/project-agents";
import type { createForgejoClient } from "#forge/forge";
import type { RuntimeHub } from "../../coding/runtime/api";
import type { createWorkspaceCommands } from "../../coding/workspace/api";
import type { createMCPConnections } from "../../integrations/mcp/api";
import type { projectAccessIn } from "../../platform/access/authority";
import {
  type BlobRef,
  readJsonBlob,
  readTextBlob,
  storeJsonBlob,
  storeTextBlob,
} from "../../platform/storage/objects";
import { CommandError } from "../../shared/command-error";
import { getKabiroMastraRuntime } from "../mastra/api";
import type { createModelConnections, createModelSettingsController } from "../models/api";
import { nativeAgentPolicy } from "../models/execution-policy";
import type { ResolvedModelConnection } from "../models/inference-contracts";
import { modelProviderOptions, nativeModel } from "../models/native";
import type {
  createWorkspaceAgentExecutor,
  createWorkspaceStepExecutor,
} from "./agent-workspace-exec";
import type { createProjectAgentRepoSync } from "./repo-sync";

export type AgentRow = typeof projectAgent.$inferSelect;
export type EvalRow = typeof projectAgentEval.$inferSelect;
export type RunRow = typeof projectAgentRun.$inferSelect;
type DrizzleDB = ReturnType<typeof createDatabase>["db"] | ReturnType<typeof drizzleTransaction>;

async function storeJsonColumn<T>(namespace: string, value: T): Promise<T> {
  // Drizzle types jsonb columns as their domain shape while runtime storage may
  // persist an S3 BlobRef envelope that readJsonColumn transparently decodes.
  const stored: BlobRef | T = await storeJsonBlob(namespace, value);
  return stored as unknown as T;
}

async function readJsonColumn<T>(stored: T | null | undefined, fallback: T): Promise<T> {
  if (stored === null || stored === undefined) return fallback;
  return readJsonBlob<T>(stored as BlobRef | T);
}

export function storeAgentKnowledgeDocs(
  docs: AgentRow["knowledgeDocs"],
): Promise<AgentRow["knowledgeDocs"]> {
  return storeJsonColumn("agent-knowledge", docs);
}

export function readAgentKnowledgeDocs(
  stored: AgentRow["knowledgeDocs"] | null | undefined,
): Promise<AgentRow["knowledgeDocs"]> {
  return readJsonColumn(stored, []);
}

export function storeAgentRevisions(
  revisions: AgentRow["revisions"],
): Promise<AgentRow["revisions"]> {
  return storeJsonColumn("agent-revisions", revisions);
}

function readAgentRevisions(
  stored: AgentRow["revisions"] | null | undefined,
): Promise<AgentRow["revisions"]> {
  return readJsonColumn(stored, []);
}

export function storeAgentRunSteps(steps: RunRow["steps"]): Promise<RunRow["steps"]> {
  return storeJsonColumn("agent-run-steps", steps);
}

function readAgentRunSteps(stored: RunRow["steps"] | null | undefined): Promise<RunRow["steps"]> {
  return readJsonColumn(stored, []);
}

export function storeAgentRunOutput(outputText: string): Promise<string> {
  return storeTextBlob("agent-run-output", outputText);
}

function readAgentRunOutput(stored: string): Promise<string> {
  return readTextBlob(stored);
}

export async function hydrateAgentRow(row: AgentRow): Promise<AgentRow> {
  const [knowledgeDocs, revisions] = await Promise.all([
    readAgentKnowledgeDocs(row.knowledgeDocs),
    readAgentRevisions(row.revisions),
  ]);
  return { ...row, knowledgeDocs, revisions };
}

export async function hydrateRunRow(row: RunRow): Promise<RunRow> {
  const [outputText, steps] = await Promise.all([
    readAgentRunOutput(row.outputText),
    readAgentRunSteps(row.steps),
  ]);
  return { ...row, outputText, steps };
}

export type ProjectAgentsControllerDependencies = {
  database: ReturnType<typeof createDatabase>;
  forge?: ReturnType<typeof createForgejoClient> | undefined;
  forgeOwner?: string | undefined;
  modelSettings?: ReturnType<typeof createModelSettingsController> | undefined;
  modelConnections?: ReturnType<typeof createModelConnections> | undefined;
  mcpConnections?: ReturnType<typeof createMCPConnections> | undefined;
  fallbackModelConnection?: (() => ResolvedModelConnection | undefined) | undefined;
  convertDocument?:
    | ((data: Uint8Array, mediaType: string) => Promise<{ text: string }>)
    | undefined;
  workspaceCommands?: ReturnType<typeof createWorkspaceCommands> | undefined;
  runtimeHub?: Pick<RuntimeHub, "connected" | "parentOperation" | "childRequest"> | undefined;
};

export type ProjectAgentsContext = {
  database: ReturnType<typeof createDatabase>;
  convertDocument: ProjectAgentsControllerDependencies["convertDocument"];
  requireMember: (
    userID: string,
    projectID: string,
  ) => Promise<Awaited<ReturnType<typeof projectAccessIn>>>;
  resolveProjectModel: (
    projectID: string,
    userID: string,
    preferredModelId?: string | null,
  ) => Promise<{ modelId: string; connection: ResolvedModelConnection }>;
  inspectProjectRepository: ReturnType<
    typeof createProjectAgentRepoSync
  >["inspectProjectRepository"];
  buildAgentToolBindings: (input: {
    projectID: string;
    userID: string;
    agent: AgentRow;
    connection: ResolvedModelConnection;
    defaultModelId: string;
    depth?: number;
  }) => Promise<RuntimeToolBinding[]>;
  executeWorkspaceAgent: ReturnType<typeof createWorkspaceAgentExecutor> | undefined;
  executeWorkspaceStep: ReturnType<typeof createWorkspaceStepExecutor> | undefined;
};

export function toAgentView(row: AgentRow): ProjectAgentView {
  const { createdBy: _, ...rest } = row;
  return {
    ...rest,
    mcpConnectionIds: row.mcpConnectionIds ?? [],
    subAgentIds: row.subAgentIds ?? [],
    skills: row.skills ?? [],
    knowledgeDocs: row.knowledgeDocs ?? [],
    capabilities: normalizeProjectAgentCapabilities(row.capabilities),
    revisions: row.revisions ?? [],
    publishedAt: row.publishedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function toEvalView(row: EvalRow): ProjectAgentEvalView {
  const { createdBy: _, ...rest } = row;
  return {
    ...rest,
    lastRunAt: row.lastRunAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function toRunView(row: RunRow): ProjectAgentRunView {
  const { createdBy: _, ...rest } = row;
  return {
    ...rest,
    source: row.source ?? "studio",
    environment: row.environment ?? null,
    promptVersion: row.promptVersion ?? null,
    feedbackScore: row.feedbackScore ?? null,
    traceId: row.traceId ?? null,
    steps: row.steps ?? [],
    createdAt: row.createdAt.toISOString(),
  };
}

export async function requireProjectAgent(
  db: DrizzleDB,
  projectID: string,
  agentID: string,
  options?: { lock?: boolean; notFoundMessage?: string },
): Promise<AgentRow> {
  const base = db
    .select()
    .from(projectAgent)
    .where(and(eq(projectAgent.id, agentID), eq(projectAgent.projectId, projectID)));
  const [row] = await (options?.lock ? base.for("update") : base);
  if (!row) throw new CommandError("not-found", options?.notFoundMessage ?? "Agent not found.");
  return hydrateAgentRow(row);
}

export function uniqueAgentSlug(baseSlug: string, existingSlugs: ReadonlySet<string>): string {
  let slug = baseSlug;
  for (let suffix = 2; existingSlugs.has(slug); suffix += 1) {
    slug = `${baseSlug.slice(0, 52)}-${suffix}`;
  }
  return slug;
}

export function appendAgentRevision(
  existingRevisions: readonly ProjectAgentRevision[],
  instructions: string,
  modelId: string | null,
  options?: { force?: boolean; now?: Date },
): ProjectAgentRevision[] {
  const latest = existingRevisions.at(-1);
  if (
    !options?.force &&
    latest &&
    latest.instructions === instructions &&
    latest.modelId === modelId
  ) {
    return [...existingRevisions];
  }
  const nextVersion = existingRevisions.reduce((max, rev) => Math.max(max, rev.version), 0) + 1;
  return [
    ...existingRevisions,
    {
      version: nextVersion,
      savedAt: (options?.now ?? new Date()).toISOString(),
      instructions,
      modelId,
    },
  ].slice(-20);
}

export function stripModelProvider(model: string | null | undefined): string | null {
  if (!model) return null;
  return model.includes("/") ? model.split("/").slice(1).join("/") : model;
}

export function findRepoAgentMatch(
  repoAgents: readonly RepoAgentSummary[],
  slug: string,
  name?: string,
): RepoAgentSummary | undefined {
  return repoAgents.find(
    (ra) =>
      slugifyAgentName(ra.id || ra.name) === slug ||
      (name !== undefined && (slugifyAgentName(ra.id) === slug || ra.name === name)),
  );
}

export async function insertAgentEvalRow(
  db: DrizzleDB,
  values: {
    projectId: string;
    agentId: string;
    name: string;
    prompt: string;
    expected: string;
    createdBy: string;
    now?: Date;
  },
): Promise<EvalRow | undefined> {
  const now = values.now ?? new Date();
  const [created] = await db
    .insert(projectAgentEval)
    .values({
      id: crypto.randomUUID(),
      projectId: values.projectId,
      agentId: values.agentId,
      name: values.name,
      prompt: values.prompt,
      expected: values.expected,
      lastStatus: "pending",
      createdBy: values.createdBy,
      createdAt: now,
      updatedAt: now,
    })
    .returning();
  return created;
}

export async function prepareAgentExecution(
  ctx: ProjectAgentsContext,
  userID: string,
  projectID: string,
  agentRow: AgentRow,
) {
  const { modelId, connection } = await ctx.resolveProjectModel(
    projectID,
    userID,
    agentRow.modelId,
  );
  const tools = await ctx.buildAgentToolBindings({
    projectID,
    userID,
    agent: agentRow,
    connection,
    defaultModelId: modelId,
  });
  return { modelId, connection, tools };
}

export async function findWorkspaceRepoMatch(
  ctx: ProjectAgentsContext,
  projectID: string,
  userID: string,
  slug: string,
): Promise<RepoAgentSummary | undefined> {
  if (!ctx.executeWorkspaceAgent) return undefined;
  const repoScan = await ctx.inspectProjectRepository(projectID, userID).catch(() => null);
  return repoScan ? findRepoAgentMatch(repoScan.repoAgents, slug) : undefined;
}

export async function executeAgentTurn(
  ctx: ProjectAgentsContext,
  input: {
    userID: string;
    projectID: string;
    agentRow: AgentRow;
    message: string;
    history: readonly { role: "user" | "assistant"; content: string }[];
    memoryEnabled: boolean;
    modelId: string;
    connection: ResolvedModelConnection;
    tools: RuntimeToolBinding[];
    repoMatch?: RepoAgentSummary | undefined;
    scorerIds?: readonly string[] | undefined;
    stream?:
      | {
          signal?: AbortSignal | undefined;
          onDelta?: ((text: string) => void) | undefined;
          onStep?: ((step: ProjectAgentRunStep) => void) | undefined;
        }
      | undefined;
  },
) {
  if (ctx.executeWorkspaceAgent && input.repoMatch) {
    const wsRes = await ctx.executeWorkspaceAgent({
      userID: input.userID,
      projectID: input.projectID,
      mastraRoot: input.repoMatch.mastraRoot,
      agentSlug: input.repoMatch.id || input.agentRow.slug,
      message: input.message,
      history: input.memoryEnabled ? input.history : [],
      scorerIds: input.scorerIds,
    });
    if (wsRes.executed) {
      for (const step of wsRes.steps) input.stream?.onStep?.(step);
      if (wsRes.outputText) input.stream?.onDelta?.(wsRes.outputText);
      const { executed: _, scorerResults, ...execution } = wsRes;
      return { execution, scorerResults };
    }
  }
  const execution = await executeProjectAgentChat({
    agentId: input.agentRow.id,
    name: input.agentRow.name,
    instructions: input.agentRow.instructions,
    skills: input.agentRow.skills ?? [],
    knowledgeDocs: input.agentRow.knowledgeDocs ?? [],
    modelId: input.modelId,
    reasoningEffort: input.agentRow.reasoningEffort,
    memoryEnabled: input.memoryEnabled,
    connection: input.connection,
    message: input.message,
    history: input.history,
    tools: input.tools,
    ...(input.stream?.signal ? { signal: input.stream.signal } : {}),
    ...(input.stream?.onDelta ? { onDelta: input.stream.onDelta } : {}),
    ...(input.stream?.onStep ? { onStep: input.stream.onStep } : {}),
  });
  return { execution, scorerResults: undefined };
}

export async function recordAgentRun(
  db: ReturnType<typeof createDatabase>["db"],
  values: {
    projectId: string;
    agentId: string;
    threadId: string | null;
    kind: "chat" | "eval";
    entityName: string;
    status: "ok" | "error";
    inputText: string;
    outputText: string;
    errorMessage: string | null;
    modelId: string;
    durationMs: number;
    inputTokens: number | null;
    outputTokens: number | null;
    steps: ProjectAgentRunStep[];
    createdBy: string;
    createdAt?: Date;
  },
): Promise<RunRow | undefined> {
  const [storedOutputText, storedSteps] = await Promise.all([
    storeAgentRunOutput(values.outputText),
    storeAgentRunSteps(values.steps),
  ]);
  const [saved] = await db
    .insert(projectAgentRun)
    .values({
      id: crypto.randomUUID(),
      ...values,
      outputText: storedOutputText,
      steps: storedSteps,
      createdAt: values.createdAt ?? new Date(),
    })
    .returning();
  return saved ? { ...saved, outputText: values.outputText, steps: values.steps } : undefined;
}

const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

export const SUPPORTED_KNOWLEDGE_MEDIA_TYPES = new Set([
  "text/plain",
  "text/markdown",
  "text/csv",
  "application/json",
  "application/pdf",
  DOCX_MIME,
]);

const KNOWLEDGE_EXT_MIME: ReadonlyArray<[string, string]> = [
  [".md", "text/markdown"],
  [".markdown", "text/markdown"],
  [".txt", "text/plain"],
  [".csv", "text/csv"],
  [".json", "application/json"],
  [".pdf", "application/pdf"],
  [".docx", DOCX_MIME],
];

export function normalizeKnowledgeMediaType(fileName: string, mediaType: string): string {
  const lower = fileName.toLowerCase();
  const matched = KNOWLEDGE_EXT_MIME.find(([ext]) => lower.endsWith(ext));
  if (matched) return matched[1];
  return mediaType.split(";")[0]?.trim().toLowerCase() ?? "text/plain";
}

export type RuntimeToolBinding = {
  id: string;
  description: string;
  execute: (args: Record<string, unknown>) => Promise<string>;
};

export type ProjectAgentChatExecutionInput = {
  agentId: string;
  name: string;
  instructions: string;
  skills: readonly ProjectAgentSkill[];
  knowledgeDocs: readonly ProjectAgentKnowledgeDoc[];
  modelId: string;
  reasoningEffort: AgentReasoningEffort | null;
  memoryEnabled: boolean;
  connection: ResolvedModelConnection;
  message: string;
  history: readonly ProjectAgentChatMessage[];
  tools?: readonly RuntimeToolBinding[] | undefined;
  signal?: AbortSignal | undefined;
  onDelta?: ((text: string) => void) | undefined;
  onStep?: ((step: ProjectAgentRunStep) => void) | undefined;
};

export type ProjectAgentChatExecutionResult = {
  outputText: string;
  modelId: string;
  durationMs: number;
  inputTokens: number | null;
  outputTokens: number | null;
  steps: ProjectAgentRunStep[];
};

function composeAgentSystemInstructions(input: {
  name: string;
  instructions: string;
  skills: readonly ProjectAgentSkill[];
  knowledgeDocs: readonly ProjectAgentKnowledgeDoc[];
}): string {
  const sections: string[] = [
    input.instructions.trim() || `You are ${input.name}, a helpful project agent.`,
  ];

  if (input.skills.length > 0) {
    sections.push(
      [
        "## Attached Skills",
        ...input.skills.map((skill) => `### ${skill.name}\n${skill.content.trim()}`),
      ].join("\n\n"),
    );
  }

  if (input.knowledgeDocs.length > 0) {
    sections.push(
      [
        "## Attached Knowledge Documents",
        "Use the following uploaded reference documents to ground your answers. Cite document names when relevant. Do not invent facts that contradict these documents.",
        ...input.knowledgeDocs.map(
          (doc) => `### Document: ${doc.name}\n${doc.content.trim().slice(0, 32_000)}`,
        ),
      ].join("\n\n"),
    );
  }

  return sections.join("\n\n");
}

function timeoutSignal(signal: AbortSignal | undefined, ms: number): AbortSignal {
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function previewText(value: unknown, max = 500): string {
  const text = typeof value === "string" ? value : JSON.stringify(value ?? "");
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

async function runStructuredMastraAgent<S extends z.ZodType>(params: {
  id: string;
  name: string;
  instructions: string;
  payload: unknown;
  schema: S;
  maxOutputTokens: number;
  modelId: string;
  connection: ResolvedModelConnection;
  signal: AbortSignal;
}): Promise<z.output<S>> {
  const agent = new Agent({
    id: params.id,
    name: params.name,
    model: await nativeModel(params.connection, params.modelId),
    durable: false,
    ...nativeAgentPolicy,
    instructions: params.instructions,
  });
  const mastra = getKabiroMastraRuntime().createHost({ agents: { target: agent } });
  const providerOptions = modelProviderOptions(params.connection, params.modelId);
  const response = await mastra.getAgent("target").generate(JSON.stringify(params.payload), {
    abortSignal: params.signal,
    maxSteps: 1,
    modelSettings: { maxRetries: 0, maxOutputTokens: params.maxOutputTokens },
    ...(providerOptions ? { providerOptions } : {}),
    structuredOutput: { schema: params.schema, jsonPromptInjection: "auto" },
  });
  if (response.error) throw response.error;
  return params.schema.parse(response.object);
}

function resolveChatProviderOptions(
  connection: ResolvedModelConnection,
  modelId: string,
  reasoningEffort: AgentReasoningEffort | null,
) {
  const base = modelProviderOptions(connection, modelId);
  if (!reasoningEffort) return base;
  const provider = connection.provider ?? "openai";
  if (provider === "openai") {
    return { ...base, openai: { ...(base?.openai ?? {}), reasoningEffort } };
  }
  if (provider === "google") {
    return { ...base, google: { thinkingConfig: { thinkingLevel: reasoningEffort } } };
  }
  return base;
}

export async function executeProjectAgentChat(
  input: ProjectAgentChatExecutionInput,
): Promise<ProjectAgentChatExecutionResult> {
  const startedAt = Date.now();
  const signal = timeoutSignal(input.signal, 90_000);
  const steps: ProjectAgentRunStep[] = [];
  const pushStep = (step: ProjectAgentRunStep) => {
    steps.push(step);
    input.onStep?.(step);
  };

  const mastraTools: Record<string, ReturnType<typeof createTool>> = {};
  for (const binding of input.tools ?? []) {
    const safeKey = binding.id.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 60);
    const kind = binding.id.startsWith("subagent_") ? "sub-agent" : "tool";
    mastraTools[safeKey] = createTool({
      id: safeKey,
      description: binding.description.slice(0, 500),
      inputSchema: z.record(z.string(), z.unknown()).describe("JSON arguments for the tool"),
      outputSchema: z.object({ result: z.string() }),
      execute: async (toolArgs) => {
        const stepStart = Date.now();
        try {
          const payload =
            toolArgs && typeof toolArgs === "object" ? (toolArgs as Record<string, unknown>) : {};
          const output = await binding.execute(payload);
          pushStep({
            id: crypto.randomUUID(),
            kind,
            name: binding.id,
            status: "ok",
            durationMs: Math.max(1, Date.now() - stepStart),
            inputPreview: previewText(payload, 300),
            outputPreview: previewText(output, 500),
          });
          return { result: output };
        } catch (cause) {
          const errorMessage = cause instanceof Error ? cause.message : String(cause);
          pushStep({
            id: crypto.randomUUID(),
            kind,
            name: binding.id,
            status: "error",
            durationMs: Math.max(1, Date.now() - stepStart),
            error: errorMessage.slice(0, 400),
          });
          return { result: `Error: ${errorMessage}` };
        }
      },
    });
  }

  const hasTools = Object.keys(mastraTools).length > 0;
  const agent = new Agent({
    id: `kabiro-project-agent-${input.agentId}`,
    name: input.name,
    model: await nativeModel(input.connection, input.modelId),
    durable: false,
    ...nativeAgentPolicy,
    instructions: composeAgentSystemInstructions(input),
    ...(hasTools ? { tools: mastraTools } : {}),
  });

  const mastra = getKabiroMastraRuntime().createHost({ agents: { target: agent } });
  const messages: Array<
    { role: "user"; content: string } | { role: "assistant"; content: string }
  > = [
    ...(input.memoryEnabled
      ? input.history.slice(-20).map((m) => ({
          role: m.role === "user" ? ("user" as const) : ("assistant" as const),
          content: m.content,
        }))
      : []),
    { role: "user", content: input.message },
  ];

  const providerOptions = resolveChatProviderOptions(
    input.connection,
    input.modelId,
    input.reasoningEffort,
  );
  const modelStepStart = Date.now();
  const runOptions = {
    abortSignal: signal,
    maxSteps: hasTools ? 6 : 1,
    modelSettings: {
      maxRetries: 0,
      maxOutputTokens: 4_000,
    },
    ...(providerOptions ? { providerOptions } : {}),
  };

  let outputText = "";
  let usage:
    | {
        inputTokens?: number;
        outputTokens?: number;
        promptTokens?: number;
        completionTokens?: number;
      }
    | undefined;

  if (input.onDelta) {
    const stream = await mastra.getAgent("target").stream(messages, runOptions);
    for await (const chunk of stream.textStream) {
      if (chunk) {
        outputText += chunk;
        input.onDelta(chunk);
      }
    }
    outputText = outputText.trim();
    const streamError = await Promise.resolve((stream as { error?: unknown }).error).catch(
      () => undefined,
    );
    if (streamError) throw streamError;
    usage = (await Promise.resolve(stream.usage).catch(() => undefined)) as typeof usage;
  } else {
    const response = await mastra.getAgent("target").generate(messages, runOptions);
    if (response.error) throw response.error;
    outputText = (response.text ?? "").trim();
    usage = response.usage as typeof usage;
  }

  const pickToken = (a?: number, b?: number) =>
    typeof a === "number" ? a : typeof b === "number" ? b : null;

  steps.push({
    id: crypto.randomUUID(),
    kind: "model",
    name: input.modelId,
    status: "ok",
    durationMs: Math.max(1, Date.now() - modelStepStart),
    inputPreview: previewText(input.message, 300),
    outputPreview: previewText(outputText, 500),
  });

  return {
    outputText,
    modelId: input.modelId,
    durationMs: Math.max(1, Date.now() - startedAt),
    inputTokens: pickToken(usage?.inputTokens, usage?.promptTokens),
    outputTokens: pickToken(usage?.outputTokens, usage?.completionTokens),
    steps,
  };
}

const evalVerdictSchema = z.object({
  pass: z.boolean(),
  score: z.number().min(0).max(1),
  reason: z.string().min(1).max(600),
});

export async function gradeAgentEvalResponse(input: {
  prompt: string;
  expected: string;
  actualOutput: string;
  modelId: string;
  connection: ResolvedModelConnection;
  signal?: AbortSignal | undefined;
}): Promise<{ pass: boolean; score: number; reason: string }> {
  const signal = timeoutSignal(input.signal, 45_000);
  const scorer = createScorer<{ prompt: string; expected: string }, { actualOutput: string }>({
    id: "kabiro-agent-eval-judge",
    name: "Kabiro Agent Eval Judge",
    description: "Evaluates whether an agent output fulfills expected criteria.",
  })
    .analyze(({ run }) =>
      runStructuredMastraAgent({
        id: "kabiro-agent-eval-judge-model",
        name: "Eval Judge",
        instructions:
          "You are a strict, fair QA evaluator. Compare the actual agent answer against the expected criteria. Return pass=true only if the actual answer clearly satisfies the expected requirement, score between 0.0 and 1.0, and a short 1-sentence reason in the same language as the prompt/expected criteria.",
        payload: {
          prompt: run.input?.prompt ?? input.prompt,
          expected: run.input?.expected ?? input.expected,
          actualOutput: run.output?.actualOutput ?? input.actualOutput,
        },
        schema: evalVerdictSchema,
        maxOutputTokens: 600,
        modelId: input.modelId,
        connection: input.connection,
        signal,
      }),
    )
    .generateScore(({ results }) => results.analyzeStepResult.score);

  getKabiroMastraRuntime().createHost({ scorers: { evalJudge: scorer } });
  const runResult = await scorer.run({
    input: { prompt: input.prompt, expected: input.expected },
    output: { actualOutput: input.actualOutput },
  });
  if (!runResult.analyzeStepResult) {
    throw new Error("Evaluation judge did not produce a verdict.");
  }
  return runResult.analyzeStepResult;
}

const generatedEvalSuiteSchema = z.object({
  cases: z
    .array(
      z.object({
        name: z.string().trim().min(1).max(120),
        prompt: z.string().trim().min(1).max(2000),
        expected: z.string().trim().min(1).max(2000),
      }),
    )
    .min(2)
    .max(5),
});

export async function generateAgentEvalsWithModel(input: {
  name: string;
  description: string;
  instructions: string;
  skills: readonly ProjectAgentSkill[];
  knowledgeDocs: readonly ProjectAgentKnowledgeDoc[];
  existingEvalNames: readonly string[];
  modelId: string;
  connection: ResolvedModelConnection;
  signal?: AbortSignal | undefined;
}): Promise<Array<{ name: string; prompt: string; expected: string }>> {
  const result = await runStructuredMastraAgent({
    id: "kabiro-agent-eval-generator",
    name: "Eval Suite Generator",
    instructions:
      "You create concise, realistic QA evaluation test cases for an AI agent. Write 4 distinct test cases covering: (1) core happy path, (2) concrete detail from attached knowledge/skills, (3) boundary or escalation case, and (4) refusal/guardrail against inventing facts. Match the exact language (e.g., German or English) used in the agent's instructions. Do not duplicate existing test names.",
    payload: {
      agentName: input.name,
      description: input.description,
      instructions: input.instructions.slice(0, 8_000),
      skills: input.skills.map((s) => ({ name: s.name, content: s.content.slice(0, 1_500) })),
      knowledgeDocs: input.knowledgeDocs.map((d) => ({
        name: d.name,
        excerpt: d.content.slice(0, 3_000),
      })),
      existingEvalNames: input.existingEvalNames,
    },
    schema: generatedEvalSuiteSchema,
    maxOutputTokens: 2_000,
    modelId: input.modelId,
    connection: input.connection,
    signal: timeoutSignal(input.signal, 45_000),
  });
  return result.cases;
}
