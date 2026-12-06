import { z } from "zod";
import {
  capabilitiesEqual,
  DEFAULT_AGENT_CAPABILITIES,
  type ProjectAgentCapabilitiesInput,
  projectAgentCapabilitiesSchema,
} from "./mastra-integrations";

export const PROJECT_AGENT_MAX_KNOWLEDGE_DOCS = 10;
export const PROJECT_AGENT_MAX_KNOWLEDGE_DOC_BYTES = 150_000;
export const PROJECT_AGENT_MAX_SKILLS = 12;

export const projectAgentSkillSchema = z.object({
  id: z.string().trim().min(1).max(80),
  name: z.string().trim().min(1).max(100),
  content: z.string().max(40_000),
});
export type ProjectAgentSkill = z.infer<typeof projectAgentSkillSchema>;

export const projectAgentKnowledgeDocSchema = z.object({
  id: z.string().trim().min(1).max(80),
  name: z.string().trim().min(1).max(180),
  mediaType: z.string().trim().min(1).max(160),
  content: z.string().max(PROJECT_AGENT_MAX_KNOWLEDGE_DOC_BYTES),
  bytes: z.number().int().nonnegative(),
  addedAt: z.string(),
});
export type ProjectAgentKnowledgeDoc = z.infer<typeof projectAgentKnowledgeDocSchema>;

export const projectAgentRevisionSchema = z.object({
  version: z.number().int().positive(),
  savedAt: z.string(),
  instructions: z.string().max(50_000),
  modelId: z.string().nullable(),
  evalPassed: z.number().int().nonnegative().optional(),
  evalTotal: z.number().int().nonnegative().optional(),
});
export type ProjectAgentRevision = z.infer<typeof projectAgentRevisionSchema>;

export const projectAgentCreateInput = z.object({
  name: z.string().trim().min(1).max(120),
  slug: z.string().trim().min(1).max(80).optional(),
  description: z.string().trim().max(500).default(""),
  instructions: z.string().max(50_000).default(""),
  modelId: z.string().trim().min(1).max(160).nullable().optional(),
  temperature: z.number().min(0).max(2).nullable().optional(),
  memoryEnabled: z.boolean().default(true),
  mcpConnectionIds: z.array(z.uuid()).max(20).default([]),
  subAgentIds: z.array(z.uuid()).max(20).default([]),
  skills: z.array(projectAgentSkillSchema).max(PROJECT_AGENT_MAX_SKILLS).default([]),
  capabilities: projectAgentCapabilitiesSchema.default(DEFAULT_AGENT_CAPABILITIES),
});
export type ProjectAgentCreate = z.input<typeof projectAgentCreateInput>;

export const projectAgentUpdateInput = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  description: z.string().trim().max(500).optional(),
  instructions: z.string().max(50_000).optional(),
  modelId: z.string().trim().min(1).max(160).nullable().optional(),
  temperature: z.number().min(0).max(2).nullable().optional(),
  memoryEnabled: z.boolean().optional(),
  mcpConnectionIds: z.array(z.uuid()).max(20).optional(),
  subAgentIds: z.array(z.uuid()).max(20).optional(),
  skills: z.array(projectAgentSkillSchema).max(PROJECT_AGENT_MAX_SKILLS).optional(),
  capabilities: projectAgentCapabilitiesSchema.optional(),
  recordRevision: z.boolean().optional(),
});
export type ProjectAgentUpdate = z.input<typeof projectAgentUpdateInput>;

export const projectAgentViewSchema = z.object({
  id: z.uuid(),
  projectId: z.uuid(),
  slug: z.string(),
  name: z.string(),
  description: z.string(),
  instructions: z.string(),
  modelId: z.string().nullable(),
  temperature: z.number().nullable(),
  memoryEnabled: z.boolean(),
  mcpConnectionIds: z.array(z.string()),
  subAgentIds: z.array(z.string()),
  skills: z.array(projectAgentSkillSchema),
  knowledgeDocs: z.array(projectAgentKnowledgeDocSchema),
  capabilities: projectAgentCapabilitiesSchema.default(DEFAULT_AGENT_CAPABILITIES),
  revisions: z.array(projectAgentRevisionSchema),
  publishedBranch: z.string().nullable(),
  publishedPrUrl: z.string().nullable(),
  publishedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ProjectAgentView = z.infer<typeof projectAgentViewSchema>;

export const projectAgentEvalCreateInput = z.object({
  name: z.string().trim().min(1).max(120),
  prompt: z.string().trim().min(1).max(4000),
  expected: z.string().trim().min(1).max(4000),
});
export type ProjectAgentEvalCreate = z.input<typeof projectAgentEvalCreateInput>;

export const projectAgentEvalViewSchema = z.object({
  id: z.uuid(),
  projectId: z.uuid(),
  agentId: z.uuid(),
  name: z.string(),
  prompt: z.string(),
  expected: z.string(),
  lastStatus: z.enum(["pending", "pass", "fail"]),
  lastScore: z.number().nullable(),
  lastOutput: z.string().nullable(),
  lastReason: z.string().nullable(),
  lastDurationMs: z.number().int().nullable(),
  lastRunAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ProjectAgentEvalView = z.infer<typeof projectAgentEvalViewSchema>;

export const projectAgentRunStepSchema = z.object({
  id: z.string(),
  kind: z.enum(["model", "tool", "sub-agent", "workflow-step"]),
  name: z.string(),
  status: z.enum(["ok", "error"]),
  durationMs: z.number().int().nonnegative(),
  inputPreview: z.string().optional(),
  outputPreview: z.string().optional(),
  error: z.string().optional(),
});
export type ProjectAgentRunStep = z.infer<typeof projectAgentRunStepSchema>;

export const projectAgentRunViewSchema = z.object({
  id: z.uuid(),
  projectId: z.uuid(),
  agentId: z.uuid().nullable(),
  threadId: z.string().nullable(),
  source: z.enum(["studio", "production"]).default("studio"),
  environment: z.string().nullable().default(null),
  promptVersion: z.string().nullable().default(null),
  feedbackScore: z.number().nullable().default(null),
  traceId: z.string().nullable().default(null),
  kind: z.enum(["chat", "eval", "workflow"]),
  entityName: z.string(),
  status: z.enum(["ok", "error"]),
  inputText: z.string(),
  outputText: z.string(),
  errorMessage: z.string().nullable(),
  modelId: z.string().nullable(),
  durationMs: z.number().int().nonnegative(),
  inputTokens: z.number().int().nullable(),
  outputTokens: z.number().int().nullable(),
  steps: z.array(projectAgentRunStepSchema),
  createdAt: z.string(),
});
export type ProjectAgentRunView = z.infer<typeof projectAgentRunViewSchema>;

export const projectAgentChatMessageInput = z.object({
  role: z.enum(["user", "assistant"]),
  content: z.string().max(40_000),
});
export type ProjectAgentChatMessage = z.infer<typeof projectAgentChatMessageInput>;

export const projectAgentChatRequestInput = z.object({
  threadId: z.string().trim().min(1).max(120).optional(),
  message: z.string().trim().min(1).max(20_000),
  history: z.array(projectAgentChatMessageInput).max(40).default([]),
});
export type ProjectAgentChatRequest = z.input<typeof projectAgentChatRequestInput>;

export const projectAgentKnowledgeUploadInput = z.object({
  fileName: z.string().trim().min(1).max(180),
  mediaType: z.string().trim().min(1).max(160),
  base64: z.string().min(1).max(14_000_000),
});
export type ProjectAgentKnowledgeUpload = z.input<typeof projectAgentKnowledgeUploadInput>;

export const repoWorkflowNodeSchema = z.object({
  id: z.string(),
  label: z.string(),
  description: z.string().optional(),
  kind: z.enum(["start", "step", "agent", "tool", "branch", "parallel", "suspend", "end"]),
  nextIds: z.array(z.string()),
  edgeLabels: z.record(z.string(), z.string()).optional(),
  line: z.number().int().positive().optional(),
  codeSnippet: z.string().optional(),
  referencedAgentId: z.string().optional(),
});
export type RepoWorkflowNode = z.infer<typeof repoWorkflowNodeSchema>;

export const repoWorkflowSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  path: z.string(),
  mastraRoot: z.string().default("src/mastra"),
  nodes: z.array(repoWorkflowNodeSchema),
  sourceCode: z.string(),
});
export type RepoWorkflowSummary = z.infer<typeof repoWorkflowSummarySchema>;

export const repoToolSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  path: z.string(),
  mastraRoot: z.string().default("src/mastra"),
  sourceCode: z.string(),
});
export type RepoToolSummary = z.infer<typeof repoToolSummarySchema>;

export const repoProcessorSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  path: z.string(),
  mastraRoot: z.string().default("src/mastra"),
  sourceCode: z.string(),
});
export type RepoProcessorSummary = z.infer<typeof repoProcessorSummarySchema>;

export const repoScorerSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  path: z.string(),
  mastraRoot: z.string().default("src/mastra"),
  sourceCode: z.string(),
});
export type RepoScorerSummary = z.infer<typeof repoScorerSummarySchema>;

export const repoAgentSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().default(""),
  path: z.string(),
  mastraRoot: z.string().default("src/mastra"),
  model: z.string().nullable(),
  temperature: z.number().nullable().default(null),
  instructionsPreview: z.string(),
  instructions: z.string().default(""),
  skills: z.array(projectAgentSkillSchema).default([]),
  knowledgeDocs: z.array(projectAgentKnowledgeDocSchema).default([]),
  capabilities: projectAgentCapabilitiesSchema.default(DEFAULT_AGENT_CAPABILITIES),
  evals: z
    .array(z.object({ name: z.string(), prompt: z.string(), expected: z.string() }))
    .default([]),
  sourceCode: z.string(),
});
export type RepoAgentSummary = z.infer<typeof repoAgentSummarySchema>;

export const projectMcpOptionSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  connected: z.boolean(),
  toolNames: z.array(z.string()),
});
export type ProjectMcpOption = z.infer<typeof projectMcpOptionSchema>;

export const projectAgentWorkflowStepStateSchema = z.object({
  nodeId: z.string(),
  label: z.string(),
  kind: repoWorkflowNodeSchema.shape.kind,
  status: z.enum(["pending", "running", "ok", "suspended", "skipped", "error"]),
  durationMs: z.number().int().nonnegative().optional(),
  outputPreview: z.string().optional(),
  suspendReason: z.string().optional(),
});
export type ProjectAgentWorkflowStepState = z.infer<typeof projectAgentWorkflowStepStateSchema>;

export const projectAgentWorkflowRunInput = z.object({
  workflowId: z.string().trim().min(1).max(160),
  inputJson: z.string().max(16_000).default("{}"),
  resumeNodeId: z.string().max(160).optional(),
  resumeDecision: z.enum(["approve", "reject"]).optional(),
  resumeNote: z.string().max(1000).optional(),
  priorSteps: z.array(projectAgentWorkflowStepStateSchema).max(60).optional(),
});
export type ProjectAgentWorkflowRunInput = z.input<typeof projectAgentWorkflowRunInput>;

export const projectAgentWorkflowRunResultSchema = z.object({
  runId: z.string(),
  workflowId: z.string(),
  status: z.enum(["ok", "suspended", "error"]),
  suspendedNodeId: z.string().nullable(),
  steps: z.array(projectAgentWorkflowStepStateSchema),
  outputText: z.string(),
  durationMs: z.number().int().nonnegative(),
});
export type ProjectAgentWorkflowRunResult = z.infer<typeof projectAgentWorkflowRunResultSchema>;

export const projectAgentEvalSummarySchema = z.object({
  total: z.number().int().nonnegative(),
  passed: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  pending: z.number().int().nonnegative(),
});
export type ProjectAgentEvalSummary = z.infer<typeof projectAgentEvalSummarySchema>;

export const projectAgentsStudioSnapshotSchema = z.object({
  projectId: z.uuid(),
  defaultModelId: z.string().nullable(),
  availableModels: z.array(z.string()),
  canPublishToRepo: z.boolean(),
  hasMonitoringHook: z.boolean().default(false),
  workspaceAwake: z.boolean().default(false),
  agents: z.array(projectAgentViewSchema),
  evals: z.array(projectAgentEvalViewSchema),
  runs: z.array(projectAgentRunViewSchema),
  mcpConnections: z.array(projectMcpOptionSchema),
  mastraRoots: z.array(z.string()).default([]),
  repoTargetFolders: z.array(z.string()).default([]),
  installedMastraPackages: z.array(z.string()).default([]),
  configuredEnvKeys: z.array(z.string()).default([]),
  repoAgents: z.array(repoAgentSummarySchema),
  repoWorkflows: z.array(repoWorkflowSummarySchema),
  repoTools: z.array(repoToolSummarySchema),
  repoProcessors: z.array(repoProcessorSummarySchema).default([]),
  repoScorers: z.array(repoScorerSummarySchema).default([]),
});
export type ProjectAgentsStudioSnapshot = z.infer<typeof projectAgentsStudioSnapshotSchema>;

export function slugifyAgentName(name: string): string {
  const base = name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  return base || "agent";
}

export function projectAgentPublishBranch(slugOrName: string): string {
  return `kabiro/agent-${slugifyAgentName(slugOrName)}`;
}

export function safeFileSlug(name: string, fallback: string): string {
  const cleaned = name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\.[a-z0-9]{1,8}$/i, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 50);
  return cleaned || fallback;
}

const IGNORED_PATH_SEGMENTS =
  /(?:^|\/)(?:node_modules|dist|build|\.git|\.next|\.astro|coverage)(?:\/|$)/i;

export function isMastraCandidatePath(path: string): boolean {
  if (IGNORED_PATH_SEGMENTS.test(path)) return false;
  return /(?:^|\/)(?:src\/)?mastra\/.+\.(?:ts|tsx|js|mjs|md|json)$/i.test(path);
}

export function isMastraPackageManifestPath(path: string): boolean {
  if (IGNORED_PATH_SEGMENTS.test(path)) return false;
  return path === "package.json" || /^(?:apps|packages|services)\/[^/]+\/package\.json$/.test(path);
}

export function extractMastraRoot(path: string): string {
  const match = path.match(/^((?:.*\/)?(?:src\/)?mastra)\//i);
  return match?.[1] ?? "src/mastra";
}

export function discoverRepoTargetFolders(paths: readonly string[]): string[] {
  const folders = new Set<string>();
  for (const path of paths) {
    if (IGNORED_PATH_SEGMENTS.test(path)) continue;
    const pkgMatch = path.match(/^((?:apps|packages|services)\/[^/]+)\/package\.json$/);
    if (pkgMatch?.[1]) folders.add(pkgMatch[1]);
  }
  return [...folders].sort().slice(0, 12);
}

export function isAgentSyncedWithRepo(
  agent: Pick<ProjectAgentView, "instructions" | "description" | "skills" | "knowledgeDocs"> & {
    capabilities?: ProjectAgentCapabilitiesInput | null | undefined;
  },
  repoAgent: Pick<RepoAgentSummary, "instructions" | "description" | "skills" | "knowledgeDocs"> & {
    capabilities?: ProjectAgentCapabilitiesInput | null | undefined;
  },
): boolean {
  if (agent.instructions.trim() !== repoAgent.instructions.trim()) return false;
  if (agent.skills.length !== repoAgent.skills.length) return false;
  if (agent.knowledgeDocs.length !== repoAgent.knowledgeDocs.length) return false;
  for (let i = 0; i < agent.skills.length; i += 1) {
    if (agent.skills[i]?.content.trim() !== repoAgent.skills[i]?.content.trim()) return false;
  }
  if (agent.capabilities !== undefined && repoAgent.capabilities !== undefined) {
    if (!capabilitiesEqual(agent.capabilities, repoAgent.capabilities)) return false;
  }
  return true;
}
