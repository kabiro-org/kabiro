import { and, eq } from "drizzle-orm";
import type { createDatabase, drizzleTransaction } from "#db/client";
import { projectAgent, projectAgentEval, projectAgentRun } from "#db/schema";
import {
  normalizeProjectAgentCapabilities,
  type ProjectAgentEvalView,
  type ProjectAgentRevision,
  type ProjectAgentRunStep,
  type ProjectAgentRunView,
  type ProjectAgentView,
  type RepoAgentSummary,
  slugifyAgentName,
} from "#domain/project/agents";
import type { createForgejoClient } from "#forge/forge";
import type { projectAccessIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";
import type { createMCPConnections } from "../../integrations/mcp/api";
import type { createModelConnections, createModelSettingsController } from "../models/api";
import type { ResolvedModelConnection } from "../models/inference-contracts";
import type { RuntimeHub } from "../../coding/runtime/api";
import {
  type BlobRef,
  readJsonBlob,
  readTextBlob,
  storeJsonBlob,
  storeTextBlob,
} from "../../platform/storage/objects";
import type { createWorkspaceCommands } from "../../coding/workspace/api";
import type { createWorkspaceAgentExecutor } from "./agent-workspace-exec";
import type { createProjectAgentRepoSync } from "./repo-sync";
import { executeProjectAgentChat, type RuntimeToolBinding } from "./runtime";
import type { createWorkspaceStepExecutor } from "./workflow-workspace-exec";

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
    temperature: input.agentRow.temperature,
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
