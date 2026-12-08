import { z } from "zod";
import { IGNORED_REPO_PATH, nonEmpty, nonNegInt, trimmed, trimmedOpt } from "../schema-primitives";
import {
  capabilitiesEqual,
  DEFAULT_AGENT_CAPABILITIES,
  type ProjectAgentCapabilities,
  type ProjectAgentCapabilitiesInput,
  projectAgentCapabilitiesSchema,
} from "./mastra-integrations";

export const PROJECT_AGENT_MAX_KNOWLEDGE_DOCS = 10;
export const PROJECT_AGENT_MAX_KNOWLEDGE_DOC_BYTES = 150_000;
const PROJECT_AGENT_MAX_SKILLS = 12;

const projectAgentSkillSchema = z.object({
  id: trimmed(80),
  name: trimmed(100),
  content: z.string().max(40_000),
});
export type ProjectAgentSkill = z.infer<typeof projectAgentSkillSchema>;

export type ProjectAgentKnowledgeDoc = {
  id: string;
  name: string;
  mediaType: string;
  content: string;
  bytes: number;
  addedAt: string;
};

export type ProjectAgentRevision = {
  version: number;
  savedAt: string;
  instructions: string;
  modelId: string | null;
  evalPassed?: number | undefined;
  evalTotal?: number | undefined;
};

const agentOptionalFields = {
  modelId: trimmed(160).nullable().optional(),
  temperature: z.number().min(0).max(2).nullable().optional(),
};
const uuidList20 = () => z.array(z.uuid()).max(20);
const skillsList = () => z.array(projectAgentSkillSchema).max(PROJECT_AGENT_MAX_SKILLS);

export const projectAgentCreateInput = z.strictObject({
  name: trimmed(120),
  slug: trimmed(80).optional(),
  description: trimmedOpt(500).default(""),
  instructions: z.string().max(50_000).default(""),
  ...agentOptionalFields,
  memoryEnabled: z.boolean().default(true),
  mcpConnectionIds: uuidList20().default([]),
  subAgentIds: uuidList20().default([]),
  skills: skillsList().default([]),
  capabilities: projectAgentCapabilitiesSchema.default(DEFAULT_AGENT_CAPABILITIES),
});
export type ProjectAgentCreate = z.input<typeof projectAgentCreateInput>;

export const projectAgentUpdateInput = z.strictObject({
  name: trimmed(120).optional(),
  description: trimmedOpt(500).optional(),
  instructions: z.string().max(50_000).optional(),
  ...agentOptionalFields,
  memoryEnabled: z.boolean().optional(),
  mcpConnectionIds: uuidList20().optional(),
  subAgentIds: uuidList20().optional(),
  skills: skillsList().optional(),
  capabilities: projectAgentCapabilitiesSchema.optional(),
  recordRevision: z.boolean().optional(),
});
export type ProjectAgentUpdate = z.input<typeof projectAgentUpdateInput>;

export type ProjectAgentView = {
  id: string;
  projectId: string;
  slug: string;
  name: string;
  description: string;
  instructions: string;
  modelId: string | null;
  temperature: number | null;
  memoryEnabled: boolean;
  mcpConnectionIds: string[];
  subAgentIds: string[];
  skills: ProjectAgentSkill[];
  knowledgeDocs: ProjectAgentKnowledgeDoc[];
  capabilities: ProjectAgentCapabilities;
  revisions: ProjectAgentRevision[];
  publishedBranch: string | null;
  publishedPrUrl: string | null;
  publishedAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export const projectAgentEvalCreateInput = z.strictObject({
  name: trimmed(120),
  prompt: trimmed(4000),
  expected: trimmed(4000),
});
export type ProjectAgentEvalCreate = z.input<typeof projectAgentEvalCreateInput>;

export type ProjectAgentEvalView = {
  id: string;
  projectId: string;
  agentId: string;
  name: string;
  prompt: string;
  expected: string;
  lastStatus: "pending" | "pass" | "fail";
  lastScore: number | null;
  lastOutput: string | null;
  lastReason: string | null;
  lastDurationMs: number | null;
  lastRunAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export type ProjectAgentRunStep = {
  id: string;
  kind: "model" | "tool" | "sub-agent" | "workflow-step";
  name: string;
  status: "ok" | "error";
  durationMs: number;
  inputPreview?: string | undefined;
  outputPreview?: string | undefined;
  error?: string | undefined;
};

export type ProjectAgentRunView = {
  id: string;
  projectId: string;
  agentId: string | null;
  threadId: string | null;
  source: "studio" | "production";
  environment: string | null;
  promptVersion: string | null;
  feedbackScore: number | null;
  traceId: string | null;
  kind: "chat" | "eval" | "workflow";
  entityName: string;
  status: "ok" | "error";
  inputText: string;
  outputText: string;
  errorMessage: string | null;
  modelId: string | null;
  durationMs: number;
  inputTokens: number | null;
  outputTokens: number | null;
  steps: ProjectAgentRunStep[];
  createdAt: string;
};

const projectAgentChatMessageInput = z.object({
  role: z.enum(["user", "assistant"]),
  content: z.string().max(40_000),
});
export type ProjectAgentChatMessage = z.infer<typeof projectAgentChatMessageInput>;

export const projectAgentChatRequestInput = z.strictObject({
  threadId: trimmed(120).optional(),
  message: trimmed(20_000),
  history: z.array(projectAgentChatMessageInput).max(40).default([]),
});
export type ProjectAgentChatRequest = z.input<typeof projectAgentChatRequestInput>;

export const projectAgentKnowledgeUploadInput = z.strictObject({
  fileName: trimmed(180),
  mediaType: trimmed(160),
  base64: nonEmpty(14_000_000),
});
export type ProjectAgentKnowledgeUpload = z.input<typeof projectAgentKnowledgeUploadInput>;

const workflowNodeKindSchema = z.enum([
  "start",
  "step",
  "agent",
  "tool",
  "branch",
  "parallel",
  "suspend",
  "end",
]);
export type RepoWorkflowNode = {
  id: string;
  label: string;
  description?: string | undefined;
  kind: z.infer<typeof workflowNodeKindSchema>;
  nextIds: string[];
  edgeLabels?: Record<string, string> | undefined;
  line?: number | undefined;
  codeSnippet?: string | undefined;
  referencedAgentId?: string | undefined;
};
export type RepoWorkflowSummary = {
  id: string;
  name: string;
  path: string;
  mastraRoot: string;
  nodes: RepoWorkflowNode[];
  sourceCode: string;
};
type RepoComponentSummary = {
  id: string;
  name: string;
  description: string;
  path: string;
  mastraRoot: string;
  sourceCode: string;
};
export type RepoToolSummary = RepoComponentSummary;
export type RepoProcessorSummary = RepoComponentSummary;
export type RepoScorerSummary = RepoComponentSummary;

export type RepoAgentSummary = {
  id: string;
  name: string;
  description: string;
  path: string;
  mastraRoot: string;
  model: string | null;
  temperature: number | null;
  instructionsPreview: string;
  instructions: string;
  skills: ProjectAgentSkill[];
  knowledgeDocs: ProjectAgentKnowledgeDoc[];
  capabilities: ProjectAgentCapabilities;
  evals: Array<{ name: string; prompt: string; expected: string }>;
  sourceCode: string;
};
export type ProjectMcpOption = {
  id: string;
  name: string;
  description: string;
  connected: boolean;
  toolNames: string[];
};

const projectAgentWorkflowStepStateSchema = z.object({
  nodeId: z.string(),
  label: z.string(),
  kind: workflowNodeKindSchema,
  status: z.enum(["pending", "running", "ok", "suspended", "skipped", "error"]),
  durationMs: nonNegInt.optional(),
  outputPreview: z.string().optional(),
  suspendReason: z.string().optional(),
});
export type ProjectAgentWorkflowStepState = z.infer<typeof projectAgentWorkflowStepStateSchema>;

export const projectAgentWorkflowRunInput = z.object({
  workflowId: trimmed(160),
  inputJson: z.string().max(16_000).default("{}"),
  resumeNodeId: z.string().max(160).optional(),
  resumeDecision: z.enum(["approve", "reject"]).optional(),
  resumeNote: z.string().max(1000).optional(),
  priorSteps: z.array(projectAgentWorkflowStepStateSchema).max(60).optional(),
});
export type ProjectAgentWorkflowRunInput = z.input<typeof projectAgentWorkflowRunInput>;

export type ProjectAgentWorkflowRunResult = {
  runId: string;
  workflowId: string;
  status: "ok" | "suspended" | "error";
  suspendedNodeId: string | null;
  steps: ProjectAgentWorkflowStepState[];
  outputText: string;
  durationMs: number;
};
export type ProjectAgentEvalSummary = {
  total: number;
  passed: number;
  failed: number;
  pending: number;
};
export type ProjectAgentsStudioSnapshot = {
  projectId: string;
  defaultModelId: string | null;
  availableModels: string[];
  canPublishToRepo: boolean;
  hasMonitoringHook: boolean;
  workspaceAwake: boolean;
  agents: ProjectAgentView[];
  evals: ProjectAgentEvalView[];
  runs: ProjectAgentRunView[];
  mcpConnections: ProjectMcpOption[];
  mastraRoots: string[];
  repoTargetFolders: string[];
  installedMastraPackages: string[];
  configuredEnvKeys: string[];
  repoAgents: RepoAgentSummary[];
  repoWorkflows: RepoWorkflowSummary[];
  repoTools: RepoToolSummary[];
  repoProcessors: RepoProcessorSummary[];
  repoScorers: RepoScorerSummary[];
};

function slugify(name: string, maxLen: number, fallback: string, stripExt = false): string {
  let base = name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
  if (stripExt) base = base.replace(/\.[a-z0-9]{1,8}$/i, "");
  return (
    base
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, maxLen) || fallback
  );
}

export const slugifyAgentName = (name: string): string => slugify(name, 60, "agent");
export const projectAgentPublishBranch = (slugOrName: string): string =>
  `kabiro/agent-${slugifyAgentName(slugOrName)}`;
export const safeFileSlug = (name: string, fallback: string): string =>
  slugify(name, 50, fallback, true);

export const isMastraCandidatePath = (path: string): boolean =>
  !IGNORED_REPO_PATH.test(path) &&
  /(?:^|\/)(?:src\/)?mastra\/.+\.(?:ts|tsx|js|mjs|md|json)$/i.test(path);

export const isMastraPackageManifestPath = (path: string): boolean =>
  !IGNORED_REPO_PATH.test(path) &&
  (path === "package.json" || /^(?:apps|packages|services)\/[^/]+\/package\.json$/.test(path));

export const extractMastraRoot = (path: string): string =>
  path.match(/^((?:.*\/)?(?:src\/)?mastra)\//i)?.[1] ?? "src/mastra";

export function discoverRepoTargetFolders(paths: readonly string[]): string[] {
  const folders = new Set<string>();
  for (const path of paths) {
    if (IGNORED_REPO_PATH.test(path)) continue;
    const match = path.match(/^((?:apps|packages|services)\/[^/]+)\/package\.json$/);
    if (match?.[1]) folders.add(match[1]);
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
  if (
    agent.instructions.trim() !== repoAgent.instructions.trim() ||
    agent.skills.length !== repoAgent.skills.length ||
    agent.knowledgeDocs.length !== repoAgent.knowledgeDocs.length
  )
    return false;
  if (agent.skills.some((s, i) => s.content.trim() !== repoAgent.skills[i]?.content.trim()))
    return false;
  return (
    agent.capabilities === undefined ||
    repoAgent.capabilities === undefined ||
    capabilitiesEqual(agent.capabilities, repoAgent.capabilities)
  );
}
