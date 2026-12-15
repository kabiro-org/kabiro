import { z } from "zod";
import type { AgentRuntimeAdapter } from "./agents-contract";
import { IGNORED_REPO_PATH, nonEmpty, trimmed, trimmedOpt } from "./schema-primitives";

export type AgentReasoningEffort = "minimal" | "low" | "medium" | "high";

export const AGENT_STUDIO_MAX_KNOWLEDGE_DOCS = 20;
export const AGENT_STUDIO_MAX_KNOWLEDGE_DOC_BYTES = 150_000;

export type AgentMcpServerSummary = {
  id: string;
  name: string;
  url: string;
  authEnvVar?: string | undefined;
  enabled: boolean;
};

export type AgentVoiceSummary = {
  enabled: boolean;
  mode?: "realtime" | "composite" | "off" | undefined;
  provider?: string | undefined;
  speaker?: string | undefined;
  language?: string | undefined;
};

export type AgentCapabilitiesSummary = {
  tools: string[];
  toolsDeclared?: boolean | undefined;
  mcpServers: AgentMcpServerSummary[];
  memory: boolean;
  guardrails: string[];
  scorers: string[];
  voice: AgentVoiceSummary | null;
  channels: string[];
  workflows: string[];
};

export const EMPTY_AGENT_CAPABILITIES: AgentCapabilitiesSummary = {
  tools: [],
  mcpServers: [],
  memory: true,
  guardrails: [],
  scorers: [],
  voice: null,
  channels: [],
  workflows: [],
};

export type RepoKnowledgeDoc = {
  name: string;
  path: string;
  content: string;
  bytes: number;
};

export const agentEvalChecksSchema = z.object({
  expectedTools: z.array(trimmed(100)).max(12).optional(),
  anyOfTools: z.array(trimmed(100)).max(12).optional(),
  forbiddenTools: z.array(trimmed(100)).max(12).optional(),
  minSources: z.number().int().min(0).max(50).optional(),
  maxSources: z.number().int().min(0).max(50).optional(),
  mustMatch: z.array(trimmed(400)).max(16).optional(),
  mustMatchAny: z.array(trimmed(400)).max(16).optional(),
  mustNotMatch: z.array(trimmed(400)).max(16).optional(),
  maxLatencyMs: z.number().int().min(100).max(120_000).optional(),
  expectBlocked: z.boolean().optional(),
});

export type AgentEvalChecks = z.infer<typeof agentEvalChecksSchema>;

export type AgentEvalCase = {
  id: string;
  category?: string | undefined;
  name: string;
  prompt: string;
  followUps?: string[] | undefined;
  expected: string;
  checks?: AgentEvalChecks | undefined;
};

export type AgentEvalResultView = {
  agentSlug: string;
  evalKey: string;
  lastStatus: "pending" | "pass" | "fail";
  lastScore: number | null;
  lastOutput: string | null;
  lastReason: string | null;
  lastDurationMs: number | null;
  lastTools: string[];
  lastRunAt: string | null;
};

export type AgentEvalView = AgentEvalCase & {
  projectId: string;
  agentSlug: string;
  evalKey: string;
  lastStatus: "pending" | "pass" | "fail";
  lastScore: number | null;
  lastOutput: string | null;
  lastReason: string | null;
  lastDurationMs: number | null;
  lastTools: string[];
  lastRunAt: string | null;
};

type SerializableJsonValue =
  | string
  | number
  | boolean
  | null
  | SerializableJsonValue[]
  | { [key: string]: SerializableJsonValue };

export type ProjectAgentRunStep = {
  id: string;
  kind: "model" | "tool" | "sub-agent" | "workflow-step";
  name: string;
  status: "ok" | "error";
  durationMs: number;
  inputPreview?: string | undefined;
  outputPreview?: string | undefined;
  structuredContent?: { [key: string]: SerializableJsonValue } | undefined;
  uiResourceUri?: string | undefined;
  uiHtml?: string | undefined;
  error?: string | undefined;
};

export type ProjectAgentRunView = {
  id: string;
  projectId: string;
  agentSlug: string;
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

type RepoWorkflowNodeKind =
  | "start"
  | "step"
  | "agent"
  | "tool"
  | "branch"
  | "parallel"
  | "suspend"
  | "end";

export type RepoWorkflowNode = {
  id: string;
  label: string;
  description?: string | undefined;
  kind: RepoWorkflowNodeKind;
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

export type StudioAgentSummary = {
  slug: string;
  id: string;
  name: string;
  description: string;
  path: string;
  source: "manifest" | "mastra";
  mastraRoot?: string | undefined;
  model: string | null;
  reasoningEffort: AgentReasoningEffort | null;
  instructionsPath: string | null;
  instructions: string;
  knowledgeDir: string | null;
  knowledgeDocs: RepoKnowledgeDoc[];
  evalsPath: string | null;
  evals: AgentEvalCase[];
  subAgents: string[];
  capabilities: AgentCapabilitiesSummary;
  runtime?: AgentRuntimeAdapter | undefined;
  evalCommand?: string[] | undefined;
  hasWorkspaceChanges: boolean;
  existsOnMain?: boolean | undefined;
  sourceCode: string;
};

export type ProjectAgentsStudioSnapshot = {
  projectId: string;
  hasAgentsManifest: boolean;
  defaultModelId: string | null;
  availableModels: string[];
  canDevelop: boolean;
  canContribute: boolean;
  hasMonitoringHook: boolean;
  workspaceAwake: boolean;
  activeAppChannels: string[];
  agents: StudioAgentSummary[];
  evals: AgentEvalView[];
  runs: ProjectAgentRunView[];
  mastraRoots: string[];
  repoTargetFolders: string[];
  installedMastraPackages: string[];
  configuredEnvKeys: string[];
  repoWorkflows: RepoWorkflowSummary[];
  repoTools: RepoToolSummary[];
  repoProcessors: RepoProcessorSummary[];
  repoScorers: RepoScorerSummary[];
};

export type ContentWriteOutcome = {
  mode: "workspace" | "pull-request";
  filesWritten: string[];
  branch?: string | undefined;
  prUrl?: string | undefined;
};

// --- Command Input Schemas ---

const agentSlugInput = z
  .string()
  .trim()
  .regex(/^[a-z0-9][a-z0-9-]{0,79}$/, "Invalid agent slug");

export const studioAgentSlugInput = agentSlugInput;

export const studioSaveInstructionsInput = z.strictObject({
  instructions: z.string().max(50_000),
});

export const studioKnowledgeUploadInput = z.strictObject({
  fileName: trimmed(180),
  mediaType: trimmed(160),
  base64: nonEmpty(14_000_000),
});

export const studioEvalUpsertInput = z.strictObject({
  id: trimmedOpt(100).optional(),
  category: trimmedOpt(80).optional(),
  name: trimmed(120),
  prompt: trimmed(4_000),
  followUps: z.array(trimmed(2_000)).max(6).optional(),
  expected: trimmed(4_000),
  checks: agentEvalChecksSchema.optional(),
});

export type StudioEvalUpsert = z.input<typeof studioEvalUpsertInput>;

export const studioEvalBatchUpsertInput = z.array(studioEvalUpsertInput).min(1).max(100);

export const studioScaffoldAgentInput = z.strictObject({
  name: trimmed(120),
  description: trimmedOpt(500).default(""),
  instructions: z.string().max(50_000).default(""),
  targetFolder: trimmedOpt(160).optional(),
  model: trimmedOpt(160).optional(),
});

export type StudioScaffoldAgent = z.input<typeof studioScaffoldAgentInput>;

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

// --- Pure Helpers ---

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

export const safeFileSlug = (name: string, fallback: string): string =>
  slugify(name, 50, fallback, true);

export const projectAgentSuggestionBranch = (slugOrName: string): string =>
  `kabiro/agent-${slugifyAgentName(slugOrName)}`;

export const isAgentsManifestPath = (path: string): boolean =>
  path === ".kabiro/agents.json" || path === ".kabiro/system.json";

export const isMastraCandidatePath = (path: string): boolean =>
  !IGNORED_REPO_PATH.test(path) &&
  /(?:^|\/)(?:src\/)?mastra\/.+\.(?:ts|tsx|js|mjs|md|markdown|txt|csv|json)$/i.test(path);

const isMastraPackageManifestPath = (path: string): boolean =>
  !IGNORED_REPO_PATH.test(path) &&
  (path === "package.json" || /^(?:apps|packages|services)\/[^/]+\/package\.json$/.test(path));

export const isAgentStudioRepoPath = (path: string): boolean =>
  isAgentsManifestPath(path) || isMastraCandidatePath(path) || isMastraPackageManifestPath(path);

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
