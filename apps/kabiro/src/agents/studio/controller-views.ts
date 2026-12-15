import { and, eq } from "drizzle-orm";
import { z } from "zod";
import type { createDatabase, drizzleTransaction } from "#db/client";
import { notifyInvalidation } from "#db/invalidation";
import { projectAgentEvalResult, projectAgentRun } from "#db/schema";
import type {
  AgentEvalResultView,
  AgentReasoningEffort,
  ProjectAgentChatMessage,
  ProjectAgentRunStep,
  ProjectAgentRunView,
  RepoKnowledgeDoc,
  StudioAgentSummary,
} from "#domain/project-agents";
import type { SystemContract } from "#domain/system-contract";
import type { createForgejoClient } from "#forge/forge";
import type { RuntimeHub } from "../../coding/runtime/api";
import type { createWorkspaceCommands } from "../../coding/workspace/api";
import type { projectAccessIn } from "../../platform/access/authority";
import {
  type BlobRef,
  isBlobRef,
  readJsonBlob,
  readTextBlob,
  storeJsonBlob,
  storeTextBlob,
} from "../../platform/storage/objects";
import { CommandError } from "../../shared/command-error";
import type { createModelConnections, createModelSettingsController } from "../models/api";
import { createNativeAgent } from "../models/execution-policy";
import { detectModelProvider, type ResolvedModelConnection } from "../models/inference-contracts";
import { modelProviderOptions, nativeModel } from "../models/native";
import type { WorkspaceAgentExecutor } from "./agent-workspace-exec";
import type { createProjectAgentRepoSync } from "./repo-sync";

export type EvalResultRow = typeof projectAgentEvalResult.$inferSelect;
export type RunRow = typeof projectAgentRun.$inferSelect;
type DrizzleDB = ReturnType<typeof createDatabase>["db"] | ReturnType<typeof drizzleTransaction>;

async function storeJsonColumn<T>(namespace: string, value: T): Promise<T> {
  const stored: BlobRef | T = await storeJsonBlob(namespace, value);
  return stored as unknown as T;
}

async function readJsonColumn<T>(stored: T | null | undefined, fallback: T): Promise<T> {
  if (stored === null || stored === undefined) return fallback;
  return readJsonBlob<T>(stored as BlobRef | T);
}

export async function hydrateRunRow(row: RunRow): Promise<RunRow> {
  const [outputText, steps] = await Promise.all([
    readTextBlob(row.outputText),
    readJsonColumn(row.steps, []),
  ]);
  return { ...row, outputText, steps };
}

export function summarizeRunRow(row: RunRow): RunRow {
  return {
    ...row,
    outputText: row.outputText.startsWith("s3blob:v1:") ? "" : row.outputText,
    steps: isBlobRef(row.steps) ? [] : (row.steps ?? []),
  };
}

export type ProjectAgentsControllerDependencies = {
  database: ReturnType<typeof createDatabase>;
  forge?: ReturnType<typeof createForgejoClient> | undefined;
  forgeOwner?: string | undefined;
  modelSettings?: ReturnType<typeof createModelSettingsController> | undefined;
  modelConnections?: ReturnType<typeof createModelConnections> | undefined;
  fallbackModelConnection?: (() => ResolvedModelConnection | undefined) | undefined;
  convertDocument?:
    | ((data: Uint8Array, mediaType: string) => Promise<{ text: string }>)
    | undefined;
  workspaceCommands?: ReturnType<typeof createWorkspaceCommands> | undefined;
  runtimeHub?:
    | Pick<
        RuntimeHub,
        | "connected"
        | "parentOperation"
        | "childRequest"
        | "requestBrowserApp"
        | "hasAppChannel"
        | "appChannels"
      >
    | undefined;
  environmentSecrets?: {
    readonly configured: boolean;
    read(
      key: string,
    ): Promise<{ bundle: { variables: Array<{ name: string; value: string }> } } | undefined>;
  };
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
  repoSync: ReturnType<typeof createProjectAgentRepoSync>;
  executeWorkspaceAgent: WorkspaceAgentExecutor | undefined;
};

export function toEvalResultView(row: EvalResultRow): AgentEvalResultView {
  return {
    agentSlug: row.agentSlug,
    evalKey: row.evalKey,
    lastStatus: row.lastStatus,
    lastScore: row.lastScore ?? null,
    lastOutput: row.lastOutput ?? null,
    lastReason: row.lastReason ?? null,
    lastDurationMs: row.lastDurationMs ?? null,
    lastTools: row.lastTools ?? [],
    lastRunAt: row.lastRunAt?.toISOString() ?? null,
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

function stripModelProvider(model: string | null | undefined): string | null {
  if (!model) return null;
  return model.includes("/") ? model.split("/").slice(1).join("/") : model;
}

function modelMatchesProvider(modelId: string, provider: string): boolean {
  const lower = modelId.trim().toLowerCase();
  const normalizedProvider = provider.toLowerCase();
  if (lower.includes("/")) return lower.startsWith(`${normalizedProvider}/`);
  const detected = detectModelProvider(lower);
  return detected === "custom" || detected === normalizedProvider;
}

export function resolveCompatibleModelId(
  preferredModelId: string | null | undefined,
  provider: string,
  fallbackModelId: string | null | undefined,
): string | null {
  for (const candidate of [preferredModelId, fallbackModelId]) {
    const trimmed = candidate?.trim();
    if (trimmed && modelMatchesProvider(trimmed, provider)) {
      return stripModelProvider(trimmed);
    }
  }
  return null;
}

export async function upsertEvalResultRow(
  db: DrizzleDB,
  values: {
    projectId: string;
    agentSlug: string;
    evalKey: string;
    lastStatus: "pending" | "pass" | "fail";
    lastScore: number | null;
    lastOutput: string | null;
    lastReason: string | null;
    lastDurationMs: number | null;
    lastTools: string[];
    now?: Date;
  },
): Promise<EvalResultRow | undefined> {
  const now = values.now ?? new Date();
  const [saved] = await db
    .insert(projectAgentEvalResult)
    .values({
      id: crypto.randomUUID(),
      projectId: values.projectId,
      agentSlug: values.agentSlug,
      evalKey: values.evalKey,
      lastStatus: values.lastStatus,
      lastScore: values.lastScore,
      lastOutput: values.lastOutput,
      lastReason: values.lastReason,
      lastDurationMs: values.lastDurationMs,
      lastTools: values.lastTools,
      lastRunAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: [
        projectAgentEvalResult.projectId,
        projectAgentEvalResult.agentSlug,
        projectAgentEvalResult.evalKey,
      ],
      set: {
        lastStatus: values.lastStatus,
        lastScore: values.lastScore,
        lastOutput: values.lastOutput,
        lastReason: values.lastReason,
        lastDurationMs: values.lastDurationMs,
        lastTools: values.lastTools,
        lastRunAt: now,
        updatedAt: now,
      },
    })
    .returning();
  if (saved) {
    await notifyInvalidation(db, { projectId: values.projectId, scope: "agents" });
  }
  return saved;
}

export async function deleteEvalResultRow(
  db: DrizzleDB,
  projectId: string,
  agentSlug: string,
  evalKey: string,
): Promise<void> {
  await db
    .delete(projectAgentEvalResult)
    .where(
      and(
        eq(projectAgentEvalResult.projectId, projectId),
        eq(projectAgentEvalResult.agentSlug, agentSlug),
        eq(projectAgentEvalResult.evalKey, evalKey),
      ),
    );
}

export async function executeAgentTurn(
  ctx: ProjectAgentsContext,
  input: {
    userID: string;
    projectID: string;
    agent: StudioAgentSummary;
    systemContract?: SystemContract | null | undefined;
    sessionId?: string | undefined;
    message: string;
    history: readonly ProjectAgentChatMessage[];
    modelId?: string | undefined;
    connection?: ResolvedModelConnection | undefined;
    stream?:
      | {
          signal?: AbortSignal | undefined;
          onDelta?: ((text: string) => void) | undefined;
          onStep?: ((step: ProjectAgentRunStep) => void) | undefined;
        }
      | undefined;
  },
) {
  if (ctx.executeWorkspaceAgent) {
    const wsRes = await ctx.executeWorkspaceAgent.runTurn({
      userID: input.userID,
      projectID: input.projectID,
      agentSlug: input.agent.id || input.agent.slug,
      mastraRoot: input.agent.mastraRoot,
      runtime: input.agent.runtime,
      systemContract: input.systemContract,
      sessionId: input.sessionId,
      message: input.message,
      history: input.agent.capabilities.memory ? input.history : [],
      scorerIds: input.agent.capabilities.scorers,
      signal: input.stream?.signal,
      onDelta: input.stream?.onDelta,
      onStep: input.stream?.onStep,
    });
    if (wsRes.executed) {
      const {
        executed: _,
        runtimeKind: __,
        scorerResults,
        sourcesCount,
        blocked,
        ...execution
      } = wsRes;
      return { execution, scorerResults, sourcesCount, blocked };
    }
    if (wsRes.reason === "compile-error" || wsRes.reason === "adapter-error") {
      throw new CommandError(
        "conflict",
        `Workspace agent failed (${input.agent.slug}): ${wsRes.error || "Unknown runtime error."}`,
      );
    }
  }
  const resolved =
    input.modelId && input.connection
      ? { modelId: input.modelId, connection: input.connection }
      : await ctx.resolveProjectModel(input.projectID, input.userID, input.agent.model);
  const execution = await executeProjectAgentChat({
    agentSlug: input.agent.slug,
    name: input.agent.name,
    instructions: input.agent.instructions,
    knowledgeDocs: input.agent.knowledgeDocs,
    modelId: resolved.modelId,
    reasoningEffort: input.agent.reasoningEffort,
    memoryEnabled: input.agent.capabilities.memory,
    connection: resolved.connection,
    message: input.message,
    history: input.history,
    ...(input.stream?.signal ? { signal: input.stream.signal } : {}),
    ...(input.stream?.onDelta ? { onDelta: input.stream.onDelta } : {}),
    ...(input.stream?.onStep ? { onStep: input.stream.onStep } : {}),
  });
  return { execution, scorerResults: undefined, sourcesCount: undefined, blocked: undefined };
}

export async function recordAgentRun(
  db: ReturnType<typeof createDatabase>["db"],
  values: {
    projectId: string;
    agentSlug: string;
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
    storeTextBlob("agent-run-output", values.outputText),
    storeJsonColumn("agent-run-steps", values.steps),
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
  if (saved) {
    await notifyInvalidation(db, [{ projectId: values.projectId, scope: "agents" }]);
  }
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

export type ProjectAgentChatExecutionInput = {
  agentSlug: string;
  name: string;
  instructions: string;
  knowledgeDocs: readonly RepoKnowledgeDoc[];
  modelId: string;
  reasoningEffort: AgentReasoningEffort | null;
  memoryEnabled: boolean;
  connection: ResolvedModelConnection;
  message: string;
  history: readonly ProjectAgentChatMessage[];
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
  knowledgeDocs: readonly RepoKnowledgeDoc[];
}): string {
  const sections: string[] = [
    input.instructions.trim() || `You are ${input.name}, a helpful project agent.`,
  ];
  if (input.knowledgeDocs.length > 0) {
    sections.push(
      [
        "## Reference Knowledge Documents",
        "Use the following repository reference documents to ground your answers. Cite document names when relevant. Do not invent facts that contradict these documents.",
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

function resolveChatProviderOptions(
  connection: ResolvedModelConnection,
  modelId: string,
  reasoningEffort: AgentReasoningEffort | null,
) {
  const base = modelProviderOptions(connection, modelId);
  if (!reasoningEffort) return base;
  const provider = connection.provider ?? "openai";
  if (provider === "openai") {
    const effort = reasoningEffort === "minimal" ? "low" : reasoningEffort;
    return { ...base, openai: { ...(base?.openai ?? {}), reasoningEffort: effort } };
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

  const agent = createNativeAgent({
    id: `kabiro-sandbox-${input.agentSlug}`,
    name: input.name,
    model: await nativeModel(input.connection, input.modelId),
    instructions: composeAgentSystemInstructions(input),
  });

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
    maxSteps: 1,
    modelSettings: { maxRetries: 0, maxOutputTokens: 4_000 },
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
    const stream = await agent.stream(messages, runOptions);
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
    const response = await agent.generate(messages, runOptions);
    if (response.error) throw response.error;
    outputText = (response.text ?? "").trim();
    usage = response.usage as typeof usage;
  }

  const pickToken = (a?: number, b?: number) =>
    typeof a === "number" ? a : typeof b === "number" ? b : null;

  const modelStep: ProjectAgentRunStep = {
    id: crypto.randomUUID(),
    kind: "model",
    name: input.modelId,
    status: "ok",
    durationMs: Math.max(1, Date.now() - modelStepStart),
    inputPreview: previewText(input.message, 300),
    outputPreview: previewText(outputText, 500),
  };
  steps.push(modelStep);
  input.onStep?.(modelStep);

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
  const agent = createNativeAgent({
    id: "kabiro-agent-eval-judge-model",
    name: "Eval Judge",
    model: await nativeModel(input.connection, input.modelId),
    instructions:
      "You are a strict, fair QA evaluator. Compare the actual agent answer against the expected criteria. Return pass=true only if the actual answer clearly satisfies the expected requirement, score between 0.0 and 1.0, and a short 1-sentence reason in the same language as the prompt/expected criteria.",
  });
  const providerOptions = modelProviderOptions(input.connection, input.modelId);
  const response = await agent.generate(
    JSON.stringify({
      prompt: input.prompt,
      expected: input.expected,
      actualOutput: input.actualOutput,
    }),
    {
      abortSignal: timeoutSignal(input.signal, 45_000),
      maxSteps: 1,
      modelSettings: { maxRetries: 0, maxOutputTokens: 600 },
      ...(providerOptions ? { providerOptions } : {}),
      structuredOutput: { schema: evalVerdictSchema, jsonPromptInjection: "auto" },
    },
  );
  if (response.error) throw response.error;
  return evalVerdictSchema.parse(response.object);
}
