import type { createDatabase } from "#db/client";
import type { projectAgent, projectAgentEval, projectAgentRun } from "#db/schema";
import {
  normalizeProjectAgentCapabilities,
  type ProjectAgentEvalView,
  type ProjectAgentRunView,
  type ProjectAgentView,
} from "#domain/project/agents";
import type { createForgejoClient } from "#forge/forge";
import type { projectAccessIn } from "../access/authority";
import type { createMCPConnections } from "../mcp/api";
import type { createModelConnections, createModelSettingsController } from "../models/api";
import type { ResolvedModelConnection } from "../models/inference-contracts";
import type { RuntimeHub } from "../runtime/api";
import type { createWorkspaceCommands } from "../workspace/api";
import type { createWorkspaceAgentExecutor } from "./agent-workspace-exec";
import type { createProjectAgentRepoSync } from "./repo-sync";
import type { RuntimeToolBinding } from "./runtime";
import type { createWorkspaceStepExecutor } from "./workflow-workspace-exec";

export type AgentRow = typeof projectAgent.$inferSelect;
export type EvalRow = typeof projectAgentEval.$inferSelect;
export type RunRow = typeof projectAgentRun.$inferSelect;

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
  return {
    id: row.id,
    projectId: row.projectId,
    slug: row.slug,
    name: row.name,
    description: row.description,
    instructions: row.instructions,
    modelId: row.modelId,
    temperature: row.temperature,
    memoryEnabled: row.memoryEnabled,
    mcpConnectionIds: row.mcpConnectionIds ?? [],
    subAgentIds: row.subAgentIds ?? [],
    skills: row.skills ?? [],
    knowledgeDocs: row.knowledgeDocs ?? [],
    capabilities: normalizeProjectAgentCapabilities(row.capabilities),
    revisions: row.revisions ?? [],
    publishedBranch: row.publishedBranch,
    publishedPrUrl: row.publishedPrUrl,
    publishedAt: row.publishedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function toEvalView(row: EvalRow): ProjectAgentEvalView {
  return {
    id: row.id,
    projectId: row.projectId,
    agentId: row.agentId,
    name: row.name,
    prompt: row.prompt,
    expected: row.expected,
    lastStatus: row.lastStatus,
    lastScore: row.lastScore,
    lastOutput: row.lastOutput,
    lastReason: row.lastReason,
    lastDurationMs: row.lastDurationMs,
    lastRunAt: row.lastRunAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function toRunView(row: RunRow): ProjectAgentRunView {
  return {
    id: row.id,
    projectId: row.projectId,
    agentId: row.agentId,
    threadId: row.threadId,
    source: row.source ?? "studio",
    environment: row.environment ?? null,
    promptVersion: row.promptVersion ?? null,
    feedbackScore: row.feedbackScore ?? null,
    traceId: row.traceId ?? null,
    kind: row.kind,
    entityName: row.entityName,
    status: row.status,
    inputText: row.inputText,
    outputText: row.outputText,
    errorMessage: row.errorMessage,
    modelId: row.modelId,
    durationMs: row.durationMs,
    inputTokens: row.inputTokens,
    outputTokens: row.outputTokens,
    steps: row.steps ?? [],
    createdAt: row.createdAt.toISOString(),
  };
}

export const SUPPORTED_KNOWLEDGE_MEDIA_TYPES = new Set([
  "text/plain",
  "text/markdown",
  "text/csv",
  "application/json",
  "application/pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
]);

export function normalizeKnowledgeMediaType(fileName: string, mediaType: string): string {
  const lower = fileName.toLowerCase();
  if (lower.endsWith(".md") || lower.endsWith(".markdown")) return "text/markdown";
  if (lower.endsWith(".txt")) return "text/plain";
  if (lower.endsWith(".csv")) return "text/csv";
  if (lower.endsWith(".json")) return "application/json";
  if (lower.endsWith(".pdf")) return "application/pdf";
  if (lower.endsWith(".docx"))
    return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
  return mediaType.split(";")[0]?.trim().toLowerCase() ?? "text/plain";
}
