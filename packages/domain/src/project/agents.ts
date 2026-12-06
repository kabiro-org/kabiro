import { z } from "zod";
import {
  capabilitiesEqual,
  DEFAULT_AGENT_CAPABILITIES,
  hasActiveCapabilities,
  normalizeProjectAgentCapabilities,
  type ProjectAgentCapabilities,
  type ProjectAgentCapabilitiesInput,
  projectAgentCapabilitiesSchema,
} from "./mastra-integrations";

export {
  buildMastraWiringPrompt,
  capabilitiesEqual,
  DEFAULT_AGENT_CAPABILITIES,
  evaluateMastraIntegrationStatus,
  hasActiveCapabilities,
  MASTRA_CHANNEL_CATALOG,
  MASTRA_GUARDRAIL_PII_OPTIONS,
  MASTRA_VOICE_LANGUAGES,
  MASTRA_VOICE_PROVIDERS,
  type MastraChannelOption,
  type MastraIntegrationReadiness,
  type MastraVoiceProviderOption,
  normalizeProjectAgentCapabilities,
  type ProjectAgentCapabilities,
  type ProjectAgentCapabilitiesInput,
  type ProjectAgentChannelConfig,
  type ProjectAgentChannelKind,
  type ProjectAgentGuardrailsConfig,
  type ProjectAgentPiiRule,
  type ProjectAgentScheduleConfig,
  type ProjectAgentVoiceConfig,
  type ProjectAgentVoiceMode,
  projectAgentCapabilitiesSchema,
  projectAgentChannelConfigSchema,
  projectAgentChannelKindSchema,
  projectAgentGuardrailsConfigSchema,
  projectAgentPiiRuleSchema,
  projectAgentScheduleConfigSchema,
  projectAgentVoiceConfigSchema,
  projectAgentVoiceModeSchema,
  requiredPackagesForVoice,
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

/** Safely evaluate a simple human-readable workflow branch label against JSON input (no eval()). */
export function evaluateWorkflowBranchLabel(
  label: string | undefined,
  payload: Record<string, unknown>,
): boolean | null {
  if (!label) return null;
  const trimmed = label.trim();
  if (!trimmed || /^(?:default|fallback|else|auto-resolve)$/i.test(trimmed)) return null;

  // Numeric comparison: e.g. "amountEur > 500", "> 500 EUR", "score <= 0.8"
  const numCmp = trimmed.match(/^(?:([A-Za-z_]\w*)\s*)?(>=|<=|>|<|===?|!==?)\s*(-?\d+(?:\.\d+)?)/);
  if (numCmp) {
    const fieldHint = numCmp[1];
    const op = numCmp[2];
    const threshold = Number(numCmp[3]);
    let candidate: number | undefined;
    if (fieldHint && typeof payload[fieldHint] === "number") {
      candidate = payload[fieldHint] as number;
    } else {
      for (const value of Object.values(payload)) {
        if (typeof value === "number") {
          candidate = value;
          break;
        }
      }
    }
    if (candidate === undefined || !Number.isFinite(threshold)) return null;
    if (op === ">") return candidate > threshold;
    if (op === ">=") return candidate >= threshold;
    if (op === "<") return candidate < threshold;
    if (op === "<=") return candidate <= threshold;
    if (op === "===" || op === "==") return candidate === threshold;
    if (op === "!==" || op === "!=") return candidate !== threshold;
  }

  // String equality: e.g. "category === 'refund'" or "tier == vip"
  const strCmp = trimmed.match(/^([A-Za-z_]\w*)\s*(===?|!==?)\s*['"]?([^'"]+)['"]?$/);
  if (strCmp) {
    const field = strCmp[1] ?? "";
    const op = strCmp[2] ?? "===";
    const expected = (strCmp[3] ?? "").trim().toLowerCase();
    const actual = String(payload[field] ?? "")
      .trim()
      .toLowerCase();
    return op.startsWith("!") ? actual !== expected : actual === expected;
  }

  // Keyword match against string payload values
  const needle = trimmed.toLowerCase();
  for (const value of Object.values(payload)) {
    if (typeof value === "string" && value.toLowerCase().includes(needle)) return true;
  }
  return false;
}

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

function safeFileSlug(name: string, fallback: string): string {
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

/**
 * Generates clean, standard Mastra file-based agent files (`<mastraRoot>/agents/<slug>/...`)
 * for Fast-Path Git publishing so CI/CD builds and deploys the agent seamlessly.
 */
export function generateMastraAgentFiles(input: {
  mastraRoot?: string | undefined;
  slug: string;
  name: string;
  description: string;
  instructions: string;
  modelId: string | null;
  defaultModelId: string | null;
  temperature: number | null;
  memoryEnabled: boolean;
  skills: readonly ProjectAgentSkill[];
  knowledgeDocs: readonly ProjectAgentKnowledgeDoc[];
  evals: readonly { name: string; prompt: string; expected: string }[];
  capabilities?: ProjectAgentCapabilitiesInput | null | undefined;
  bootstrap?:
    | {
        includeTelemetry?: boolean | undefined;
        includeIndex?: boolean | undefined;
        promptVersion?: string | undefined;
      }
    | undefined;
}): Array<{ path: string; content: string }> {
  const slug = slugifyAgentName(input.slug || input.name);
  const cleanRoot =
    (input.mastraRoot ?? "src/mastra")
      .trim()
      .replace(/^\/+|\/+$/g, "")
      .replace(/\.\./g, "") || "src/mastra";
  const root = `${cleanRoot}/agents/${slug}`;
  const modelId = input.modelId || input.defaultModelId || "openai/gpt-6.1-sol";
  const normalizedModel = modelId.includes("/") ? modelId : `openai/${modelId}`;
  const camelId =
    slug.replace(/-([a-z0-9])/g, (_, ch: string) => ch.toUpperCase()).replace(/^[^a-z]/i, "a") ||
    "agent";
  const promptVersion = input.bootstrap?.promptVersion ?? "v1";

  const configLines = [
    'import { agentConfig } from "@mastra/core/agent";',
    "",
    "export default agentConfig({",
    `  id: ${JSON.stringify(slug)},`,
    `  name: ${JSON.stringify(input.name)},`,
    ...(input.description.trim()
      ? [`  description: ${JSON.stringify(input.description.trim())},`]
      : []),
    `  model: ${JSON.stringify(normalizedModel)},`,
    ...(input.temperature !== null
      ? [`  defaultOptions: { modelSettings: { temperature: ${input.temperature} } },`]
      : []),
    "});",
    "",
  ];

  const files: Array<{ path: string; content: string }> = [
    { path: `${root}/config.ts`, content: configLines.join("\n") },
    {
      path: `${root}/instructions.md`,
      content: `${input.instructions.trim() || `You are ${input.name}.`}\n`,
    },
  ];

  const normalizedCapabilities = normalizeProjectAgentCapabilities(input.capabilities);
  if (hasActiveCapabilities(normalizedCapabilities)) {
    files.push({
      path: `${root}/capabilities.json`,
      content: `${JSON.stringify(
        {
          memory: input.memoryEnabled,
          ...normalizedCapabilities,
        },
        null,
        2,
      )}\n`,
    });
  }

  const usedSkillPaths = new Set<string>();
  for (let i = 0; i < input.skills.length; i += 1) {
    const skill = input.skills[i];
    if (!skill) continue;
    let fileSlug = safeFileSlug(skill.name, `skill-${i + 1}`);
    while (usedSkillPaths.has(fileSlug)) fileSlug = `${fileSlug}-${i + 1}`;
    usedSkillPaths.add(fileSlug);
    files.push({
      path: `${root}/skills/${fileSlug}/SKILL.md`,
      content: `---\nname: ${skill.name}\n---\n\n${skill.content.trim()}\n`,
    });
  }

  const usedDocPaths = new Set<string>();
  for (let i = 0; i < input.knowledgeDocs.length; i += 1) {
    const doc = input.knowledgeDocs[i];
    if (!doc) continue;
    let fileSlug = safeFileSlug(doc.name, `doc-${i + 1}`);
    while (usedDocPaths.has(fileSlug)) fileSlug = `${fileSlug}-${i + 1}`;
    usedDocPaths.add(fileSlug);
    files.push({
      path: `${root}/knowledge/${fileSlug}.md`,
      content: `# ${doc.name}\n\n${doc.content.trim()}\n`,
    });
  }

  if (input.evals.length > 0) {
    const casesJson = JSON.stringify(
      input.evals.map((e) => ({ name: e.name, prompt: e.prompt, expected: e.expected })),
      null,
      2,
    );
    files.push({
      path: `${root}/evals.json`,
      content: `${casesJson}\n`,
    });
  }

  if (input.bootstrap?.includeTelemetry) {
    files.push({
      path: `${cleanRoot}/telemetry.ts`,
      content: [
        "/**",
        " * Kabiro OTLP/HTTP JSON trace reporter (auto-scaffolded by Kabiro Agents Studio).",
        " * Set KABIRO_OTEL_ENDPOINT (or OTEL_EXPORTER_OTLP_ENDPOINT) to your project's",
        " * Signals & Delivery OTel hook URL — never hardcode the hook URL in Git.",
        " */",
        "export type AgentTraceReport = {",
        "  agentName: string;",
        "  model?: string;",
        "  promptVersion?: string;",
        "  environment?: string;",
        "  inputText: string;",
        "  outputText?: string;",
        "  errorMessage?: string;",
        "  durationMs: number;",
        "  inputTokens?: number;",
        "  outputTokens?: number;",
        "  feedbackScore?: number;",
        "};",
        "",
        "export async function reportAgentTrace(trace: AgentTraceReport): Promise<void> {",
        '  const raw = (process.env.KABIRO_OTEL_ENDPOINT || process.env.OTEL_EXPORTER_OTLP_ENDPOINT || "").trim().replace(/\\/+$/, "");',
        "  if (!raw) return;",
        '  const url = raw.endsWith("/v1/traces") ? raw : raw + "/v1/traces";',
        "  const endNs = BigInt(Date.now()) * 1_000_000n;",
        "  const startNs = endNs - BigInt(Math.max(1, Math.round(trace.durationMs))) * 1_000_000n;",
        "  const attributes: Array<{ key: string; value: Record<string, string | number> }> = [",
        '    { key: "gen_ai.agent.name", value: { stringValue: trace.agentName } },',
        `    { key: "gen_ai.prompt.version", value: { stringValue: trace.promptVersion || ${JSON.stringify(promptVersion)} } },`,
        '    { key: "gen_ai.prompt", value: { stringValue: trace.inputText.slice(0, 4000) } },',
        "  ];",
        '  if (trace.model) attributes.push({ key: "gen_ai.request.model", value: { stringValue: trace.model } });',
        '  if (trace.outputText) attributes.push({ key: "gen_ai.completion", value: { stringValue: trace.outputText.slice(0, 4000) } });',
        '  if (trace.inputTokens !== undefined) attributes.push({ key: "gen_ai.usage.input_tokens", value: { intValue: String(trace.inputTokens) } });',
        '  if (trace.outputTokens !== undefined) attributes.push({ key: "gen_ai.usage.output_tokens", value: { intValue: String(trace.outputTokens) } });',
        '  if (trace.feedbackScore !== undefined) attributes.push({ key: "feedback.score", value: { doubleValue: trace.feedbackScore } });',
        "  await fetch(url, {",
        '    method: "POST",',
        '    headers: { "content-type": "application/json" },',
        "    body: JSON.stringify({",
        "      resourceSpans: [",
        "        {",
        "          resource: {",
        "            attributes: [",
        '              { key: "service.name", value: { stringValue: process.env.OTEL_SERVICE_NAME || trace.agentName } },',
        '              { key: "deployment.environment.name", value: { stringValue: trace.environment || process.env.NODE_ENV || "production" } },',
        "            ],",
        "          },",
        "          scopeSpans: [",
        "            {",
        "              spans: [",
        "                {",
        '                  traceId: crypto.randomUUID().replaceAll("-", ""),',
        '                  spanId: crypto.randomUUID().replaceAll("-", "").slice(0, 16),',
        '                  name: "agent." + trace.agentName,',
        "                  startTimeUnixNano: startNs.toString(),",
        "                  endTimeUnixNano: endNs.toString(),",
        "                  status: trace.errorMessage ? { code: 2, message: trace.errorMessage } : { code: 1 },",
        "                  attributes,",
        "                },",
        "              ],",
        "            },",
        "          ],",
        "        },",
        "      ],",
        "    }),",
        "    signal: AbortSignal.timeout(3_000),",
        "  }).catch(() => undefined);",
        "}",
        "",
      ].join("\n"),
    });
  }

  if (input.bootstrap?.includeIndex) {
    files.push({
      path: `${cleanRoot}/index.ts`,
      content: [
        'import { readFileSync } from "node:fs";',
        'import { Mastra } from "@mastra/core";',
        'import { Agent } from "@mastra/core/agent";',
        `import ${camelId}Config from "./agents/${slug}/config";`,
        'export { reportAgentTrace } from "./telemetry";',
        "",
        `const ${camelId}Instructions = readFileSync(new URL("./agents/${slug}/instructions.md", import.meta.url), "utf8").trim();`,
        "",
        `export const ${camelId}Agent = new Agent({`,
        `  ...${camelId}Config,`,
        `  instructions: ${camelId}Instructions,`,
        "});",
        "",
        "export const mastra = new Mastra({",
        `  agents: { ${camelId}: ${camelId}Agent },`,
        "});",
        "",
      ].join("\n"),
    });
  }

  return files;
}

function lineNumberAt(source: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < source.length; i += 1) {
    if (source.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

function extractBalancedBlock(source: string, startIndex: number, maxChars = 1400): string {
  const openBrace = source.indexOf("{", startIndex);
  if (openBrace === -1) return source.slice(startIndex, startIndex + 240);
  let depth = 0;
  let end = openBrace;
  for (let i = openBrace; i < source.length && i - openBrace < maxChars; i += 1) {
    const ch = source[i];
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        end = i + 1;
        break;
      }
    }
  }
  if (end <= openBrace) end = Math.min(source.length, openBrace + maxChars);
  return source.slice(startIndex, end).trim();
}

/**
 * Statically parses Mastra files from a project repository (`src/mastra/**`) to populate
 * the Agent-IDE views (Repo Agents, Interactive Workflow DAGs with node code, and Custom Tools)
 * in 0 seconds without booting a workspace container.
 */
export function parseMastraRepoFiles(files: readonly { path: string; content: string }[]): {
  mastraRoots: string[];
  installedMastraPackages: string[];
  repoAgents: RepoAgentSummary[];
  repoWorkflows: RepoWorkflowSummary[];
  repoTools: RepoToolSummary[];
  repoProcessors: RepoProcessorSummary[];
  repoScorers: RepoScorerSummary[];
} {
  const mastraRootSet = new Set<string>();
  const installedPkgSet = new Set<string>();
  const repoAgents: RepoAgentSummary[] = [];
  const repoWorkflows: RepoWorkflowSummary[] = [];
  const repoTools: RepoToolSummary[] = [];
  const repoProcessors: RepoProcessorSummary[] = [];
  const repoScorers: RepoScorerSummary[] = [];
  const explicitCapabilitiesAgentIds = new Set<string>();

  const fileMap = new Map(files.map((f) => [f.path, f.content]));

  // 0. Inspect package.json files for installed @mastra/* & @chat-adapter/* packages
  for (const file of files) {
    if (!/(?:^|\/)package\.json$/i.test(file.path)) continue;
    try {
      const parsed = JSON.parse(file.content) as {
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      for (const deps of [parsed.dependencies, parsed.devDependencies]) {
        if (!deps || typeof deps !== "object") continue;
        for (const pkg of Object.keys(deps)) {
          if (pkg.startsWith("@mastra/") || pkg.startsWith("@chat-adapter/")) {
            installedPkgSet.add(pkg);
          }
        }
      }
    } catch {
      /* Ignore malformed package.json during static scan. */
    }
  }

  // 1. File-based agents, tools, processors, scorers & workflows under mastra/**
  for (const file of files) {
    if (!isMastraCandidatePath(file.path)) continue;
    const mastraRoot = extractMastraRoot(file.path);
    mastraRootSet.add(mastraRoot);

    const configMatch = file.path.match(
      /(?:^|\/)(?:src\/)?mastra\/agents\/([^/]+)\/config\.(?:ts|js|mjs)$/,
    );
    if (configMatch) {
      const folder = configMatch[1] ?? "agent";
      const folderPrefix = file.path.replace(/config\.(?:ts|js|mjs)$/, "");
      const idMatch = file.content.match(/\bid\s*:\s*["'`]([^"'`]+)["'`]/);
      const nameMatch = file.content.match(/\bname\s*:\s*["'`]([^"'`]+)["'`]/);
      const descMatch = file.content.match(/\bdescription\s*:\s*["'`]([^"'`]+)["'`]/);
      const modelMatch = file.content.match(/\bmodel\s*:\s*["'`]([^"'`]+)["'`]/);
      const tempMatch = file.content.match(/\btemperature\s*:\s*(-?\d+(?:\.\d+)?)/);
      const parsedTemp = tempMatch?.[1] !== undefined ? Number(tempMatch[1]) : null;
      const temperature =
        parsedTemp !== null && Number.isFinite(parsedTemp) && parsedTemp >= 0 && parsedTemp <= 2
          ? parsedTemp
          : null;
      const instructions = (fileMap.get(`${folderPrefix}instructions.md`) ?? "").trim();

      const skills: ProjectAgentSkill[] = [];
      const knowledgeDocs: ProjectAgentKnowledgeDoc[] = [];
      let evals: Array<{ name: string; prompt: string; expected: string }> = [];
      let capabilities: ProjectAgentCapabilities = { ...DEFAULT_AGENT_CAPABILITIES };

      for (const candidate of files) {
        if (!candidate.path.startsWith(folderPrefix)) continue;
        const rel = candidate.path.slice(folderPrefix.length);
        const skillMatch = rel.match(/^skills\/([^/]+)\/SKILL\.md$/i);
        if (skillMatch?.[1]) {
          const rawSkill = candidate.content.trim();
          const fmName = rawSkill.match(/^---\s*\n[\s\S]*?\bname\s*:\s*(.+)\n[\s\S]*?---/);
          const body = rawSkill.replace(/^---\s*\n[\s\S]*?---\s*\n?/, "").trim();
          skills.push({
            id: `repo-skill-${skillMatch[1]}`,
            name: fmName?.[1]?.trim() || skillMatch[1],
            content: body,
          });
          continue;
        }
        const docMatch = rel.match(/^knowledge\/([^/]+\.md)$/i);
        if (docMatch?.[1]) {
          const content = candidate.content.trim();
          knowledgeDocs.push({
            id: `repo-doc-${docMatch[1]}`,
            name: docMatch[1],
            mediaType: "text/markdown",
            content: content.slice(0, PROJECT_AGENT_MAX_KNOWLEDGE_DOC_BYTES),
            bytes: content.length,
            addedAt: new Date(0).toISOString(),
          });
          continue;
        }
        if (rel === "evals.json") {
          try {
            const parsed = JSON.parse(candidate.content);
            if (Array.isArray(parsed)) {
              evals = parsed.filter(
                (item): item is { name: string; prompt: string; expected: string } =>
                  Boolean(
                    item &&
                      typeof item === "object" &&
                      typeof item.name === "string" &&
                      typeof item.prompt === "string" &&
                      typeof item.expected === "string",
                  ),
              );
            }
          } catch {
            /* Ignore malformed evals.json in preview parse. */
          }
          continue;
        }
        if (rel === "capabilities.json") {
          try {
            const parsed = JSON.parse(candidate.content);
            capabilities = normalizeProjectAgentCapabilities(parsed);
            explicitCapabilitiesAgentIds.add(idMatch?.[1] ?? folder);
          } catch {
            /* Ignore malformed capabilities.json in preview parse. */
          }
        }
      }

      repoAgents.push({
        id: idMatch?.[1] ?? folder,
        name: nameMatch?.[1] ?? folder,
        description: descMatch?.[1] ?? "",
        path: file.path,
        mastraRoot,
        model: modelMatch?.[1] ?? null,
        temperature,
        instructionsPreview: instructions.slice(0, 400),
        instructions,
        skills,
        knowledgeDocs,
        capabilities,
        evals,
        sourceCode: file.content,
      });
      continue;
    }

    // Classic `new Agent({ name: ..., instructions: ..., model: ... })`
    if (/new\s+Agent\s*\(/.test(file.content) && /\.(?:ts|tsx|js|mjs)$/.test(file.path)) {
      const agentRegex = /new\s+Agent\s*\(\s*\{/g;
      for (const match of file.content.matchAll(agentRegex)) {
        const idx = match.index ?? 0;
        const snippet = extractBalancedBlock(file.content, idx);
        const idMatch = snippet.match(/\bid\s*:\s*["'`]([^"'`]+)["'`]/);
        const nameMatch = snippet.match(/\bname\s*:\s*["'`]([^"'`]+)["'`]/);
        const descMatch = snippet.match(/\bdescription\s*:\s*["'`]([^"'`]+)["'`]/);
        const modelMatch = snippet.match(/\bmodel\s*:\s*["'`]([^"'`]+)["'`]/);
        const instrMatch = snippet.match(/\binstructions\s*:\s*["'`]([\s\S]{1,1200}?)["'`]/);
        const name = nameMatch?.[1] ?? idMatch?.[1] ?? file.path.split("/").pop() ?? "Agent";
        const instr = instrMatch?.[1]?.trim() ?? "";
        repoAgents.push({
          id: idMatch?.[1] ?? slugifyAgentName(name),
          name,
          description: descMatch?.[1] ?? "",
          path: file.path,
          mastraRoot,
          model: modelMatch?.[1] ?? null,
          temperature: null,
          instructionsPreview: instr.slice(0, 400),
          instructions: instr,
          skills: [],
          knowledgeDocs: [],
          capabilities: { ...DEFAULT_AGENT_CAPABILITIES },
          evals: [],
          sourceCode: snippet,
        });
      }
    }

    // 1b. Processors / Guardrails: `processors/*.ts` or `satisfies Processor`
    if (
      /\.(?:ts|tsx|js|mjs)$/.test(file.path) &&
      (/(?:^|\/)processors\//i.test(file.path) ||
        /\bsatisfies\s+Processor\b/.test(file.content) ||
        /\bprocessInput\s*\(|\bprocessOutputResult\s*\(/.test(file.content))
    ) {
      const procRegex = /(?:const|export\s+const)\s+(\w+)\s*=\s*\{/g;
      for (const match of file.content.matchAll(procRegex)) {
        const idx = match.index ?? 0;
        const varName = match[1] ?? "processor";
        const snippet = extractBalancedBlock(file.content, idx);
        if (!/\b(?:processInput|processOutputResult|processOutputStream)\b/.test(snippet)) continue;
        const idMatch = snippet.match(/\bid\s*:\s*["'`]([^"'`]+)["'`]/);
        const nameMatch = snippet.match(/\bname\s*:\s*["'`]([^"'`]+)["'`]/);
        const descMatch = snippet.match(/\bdescription\s*:\s*["'`]([^"'`]+)["'`]/);
        const id = idMatch?.[1] ?? slugifyAgentName(varName);
        if (!repoProcessors.some((p) => p.id === id && p.mastraRoot === mastraRoot)) {
          repoProcessors.push({
            id,
            name: nameMatch?.[1] ?? id,
            description: descMatch?.[1] ?? "",
            path: file.path,
            mastraRoot,
            sourceCode: snippet,
          });
        }
      }
    }

    // 1c. Scorers: `createScorer({ id: ..., description: ... })`
    if (/createScorer\s*\(/.test(file.content) && /\.(?:ts|tsx|js|mjs)$/.test(file.path)) {
      const scorerRegex = /(?:const|export\s+const)\s+(\w+)\s*=\s*createScorer\s*\(/g;
      for (const match of file.content.matchAll(scorerRegex)) {
        const idx = match.index ?? 0;
        const varName = match[1] ?? "scorer";
        const snippet = extractBalancedBlock(file.content, idx);
        const idMatch = snippet.match(/\bid\s*:\s*["'`]([^"'`]+)["'`]/);
        const nameMatch = snippet.match(/\bname\s*:\s*["'`]([^"'`]+)["'`]/);
        const descMatch = snippet.match(/\bdescription\s*:\s*["'`]([^"'`]+)["'`]/);
        const id = idMatch?.[1] ?? slugifyAgentName(varName);
        if (!repoScorers.some((s) => s.id === id && s.mastraRoot === mastraRoot)) {
          repoScorers.push({
            id,
            name: nameMatch?.[1] ?? id,
            description: descMatch?.[1] ?? "",
            path: file.path,
            mastraRoot,
            sourceCode: snippet,
          });
        }
      }
    }

    // 2. Tools: `createTool({ id: ..., description: ... })`
    if (/createTool\s*\(/.test(file.content) && /\.(?:ts|tsx|js|mjs)$/.test(file.path)) {
      const toolRegex = /(?:const|export\s+const)\s+(\w+)\s*=\s*createTool\s*\(/g;
      let foundNamed = false;
      for (const match of file.content.matchAll(toolRegex)) {
        foundNamed = true;
        const idx = match.index ?? 0;
        const varName = match[1] ?? "tool";
        const snippet = extractBalancedBlock(file.content, idx);
        const idMatch = snippet.match(/\bid\s*:\s*["'`]([^"'`]+)["'`]/);
        const descMatch = snippet.match(/\bdescription\s*:\s*["'`]([^"'`]+)["'`]/);
        repoTools.push({
          id: idMatch?.[1] ?? varName,
          name: idMatch?.[1] ?? varName,
          description: descMatch?.[1] ?? "",
          path: file.path,
          mastraRoot,
          sourceCode: snippet,
        });
      }
      if (!foundNamed) {
        for (const match of file.content.matchAll(/createTool\s*\(/g)) {
          const idx = match.index ?? 0;
          const snippet = extractBalancedBlock(file.content, idx);
          const idMatch = snippet.match(/\bid\s*:\s*["'`]([^"'`]+)["'`]/);
          const descMatch = snippet.match(/\bdescription\s*:\s*["'`]([^"'`]+)["'`]/);
          const id =
            idMatch?.[1] ??
            file.path
              .split("/")
              .pop()
              ?.replace(/\.\w+$/, "") ??
            "tool";
          repoTools.push({
            id,
            name: id,
            description: descMatch?.[1] ?? "",
            path: file.path,
            mastraRoot,
            sourceCode: snippet,
          });
        }
      }
    }

    // 3. Workflows: `createWorkflow({ id: ... })` + `createStep({ id: ... })` + `.then/.parallel/.branch`
    if (/createWorkflow\s*\(/.test(file.content) && /\.(?:ts|tsx|js|mjs)$/.test(file.path)) {
      // Collect step definitions in this file by variable name & step id
      const stepDefs = new Map<
        string,
        {
          id: string;
          label: string;
          description?: string | undefined;
          kind: RepoWorkflowNode["kind"];
          line: number;
          snippet: string;
          referencedAgentId?: string | undefined;
        }
      >();
      const stepRegex = /(?:const|export\s+const)\s+(\w+)\s*=\s*createStep\s*\(/g;
      for (const match of file.content.matchAll(stepRegex)) {
        const idx = match.index ?? 0;
        const varName = match[1] ?? "step";
        const snippet = extractBalancedBlock(file.content, idx);
        const idMatch = snippet.match(/\bid\s*:\s*["'`]([^"'`]+)["'`]/);
        const descMatch = snippet.match(/\bdescription\s*:\s*["'`]([^"'`]+)["'`]/);
        const agentRefMatch = snippet.match(/\bgetAgent\s*\(\s*["'`]([^"'`]+)["'`]\s*\)/);
        const stepKind: RepoWorkflowNode["kind"] = /\bsuspend\s*\(/.test(snippet)
          ? "suspend"
          : /\.generate\s*\(|\.stream\s*\(|getAgent\s*\(/.test(snippet)
            ? "agent"
            : /\bexecute\s*:/.test(snippet) && /fetch\s*\(|tool/i.test(snippet)
              ? "tool"
              : "step";
        const stepId = idMatch?.[1] ?? varName;
        stepDefs.set(varName, {
          id: stepId,
          label: stepId,
          ...(descMatch?.[1] ? { description: descMatch[1] } : {}),
          kind: stepKind,
          line: lineNumberAt(file.content, idx),
          snippet,
          ...(agentRefMatch?.[1] ? { referencedAgentId: agentRefMatch[1] } : {}),
        });
      }

      const wfRegex = /(?<!function\s+)\bcreateWorkflow\s*\(\s*\{/g;
      for (const wfMatch of file.content.matchAll(wfRegex)) {
        const wfIdx = wfMatch.index ?? 0;
        const wfTail = file.content.slice(wfIdx, wfIdx + 4000);
        const idMatch = wfTail.match(/\bid\s*:\s*["'`]([^"'`]+)["'`]/);
        const nameMatch = wfTail.match(/\bdescription\s*:\s*["'`]([^"'`]+)["'`]/);
        const wfId =
          idMatch?.[1] ??
          file.path
            .split("/")
            .pop()
            ?.replace(/\.\w+$/, "") ??
          "workflow";

        const nodes: RepoWorkflowNode[] = [
          {
            id: "__start__",
            label: "Trigger / Input",
            kind: "start",
            nextIds: [],
            line: lineNumberAt(file.content, wfIdx),
            codeSnippet: extractBalancedBlock(file.content, wfIdx, 500),
          },
        ];

        // Parse chain calls up to `.commit()`
        const commitIdx = wfTail.indexOf(".commit()");
        const chainSource = commitIdx === -1 ? wfTail : wfTail.slice(0, commitIdx + 9);
        const chainOps = [
          ...chainSource.matchAll(
            /\.(then|parallel|branch|dowhile|dountil)\s*\(([\s\S]*?)\)(?=\s*\.|\s*;|\s*$)/g,
          ),
        ];

        let prevIds = ["__start__"];
        const link = (fromIds: string[], toId: string) => {
          for (const fid of fromIds) {
            const node = nodes.find((n) => n.id === fid);
            if (node && !node.nextIds.includes(toId)) node.nextIds.push(toId);
          }
        };

        for (let i = 0; i < chainOps.length; i += 1) {
          const op = chainOps[i];
          if (!op) continue;
          const method = op[1];
          const arg = (op[2] ?? "").trim();
          const opLine = lineNumberAt(file.content, wfIdx + (op.index ?? 0));

          if (method === "then") {
            const varName = arg.match(/^([A-Za-z_]\w*)/)?.[1];
            const def = varName ? stepDefs.get(varName) : undefined;
            const nodeId = def?.id ?? varName ?? `step-${i + 1}`;
            if (!nodes.some((n) => n.id === nodeId)) {
              nodes.push({
                id: nodeId,
                label: def?.label ?? nodeId,
                ...(def?.description ? { description: def.description } : {}),
                kind: def?.kind ?? "step",
                nextIds: [],
                line: def?.line ?? opLine,
                codeSnippet: def?.snippet ?? `.then(${arg})`,
                ...(def?.referencedAgentId ? { referencedAgentId: def.referencedAgentId } : {}),
              });
            }
            link(prevIds, nodeId);
            prevIds = [nodeId];
          } else if (method === "parallel") {
            const refs = [...arg.matchAll(/\b([A-Za-z_]\w*)\b/g)]
              .map((m) => m[1] ?? "")
              .filter((v) => v.length > 0 && stepDefs.has(v));
            const nextPrev: string[] = [];
            const parallelItems = refs.length ? refs : [`parallel-${i + 1}`];
            for (const varName of parallelItems) {
              const def = stepDefs.get(varName);
              const nodeId = def?.id ?? varName;
              if (!nodes.some((n) => n.id === nodeId)) {
                nodes.push({
                  id: nodeId,
                  label: def?.label ?? nodeId,
                  ...(def?.description ? { description: def.description } : {}),
                  kind: def?.kind ?? "parallel",
                  nextIds: [],
                  line: def?.line ?? opLine,
                  codeSnippet: def?.snippet ?? `.parallel(${arg})`,
                  ...(def?.referencedAgentId ? { referencedAgentId: def.referencedAgentId } : {}),
                });
              }
              link(prevIds, nodeId);
              nextPrev.push(nodeId);
            }
            prevIds = nextPrev;
          } else if (method === "branch") {
            const branchId = `branch-${i + 1}`;
            const edgeLabels: Record<string, string> = {};
            const branchNode: RepoWorkflowNode = {
              id: branchId,
              label: "Condition / Branch",
              kind: "branch",
              nextIds: [],
              line: opLine,
              codeSnippet: `.branch(${arg.slice(0, 600)})`,
            };
            nodes.push(branchNode);
            link(prevIds, branchId);
            const refs = [...arg.matchAll(/\b([A-Za-z_]\w*)\b/g)]
              .map((m) => m[1] ?? "")
              .filter((v) => v.length > 0 && stepDefs.has(v));
            if (refs.length > 0) {
              const branchTargets: string[] = [];
              for (const varName of new Set(refs)) {
                const def = stepDefs.get(varName);
                if (!def) continue;
                // Best-effort extraction of human-readable branch condition right before `, varName`
                const pairMatch = arg.match(new RegExp(`=>\\s*([^,\\]]{1,60}),\\s*${varName}\\b`));
                const rawCond = pairMatch?.[1]?.replace(/\s+/g, " ").trim();
                if (rawCond) {
                  const cleanCond =
                    rawCond === "true"
                      ? "Default"
                      : rawCond.replace(/\b(?:inputData|getInitData\(\))\./g, "").slice(0, 28);
                  if (cleanCond) edgeLabels[def.id] = cleanCond;
                }
                if (!nodes.some((n) => n.id === def.id)) {
                  nodes.push({
                    id: def.id,
                    label: def.label,
                    ...(def.description ? { description: def.description } : {}),
                    kind: def.kind,
                    nextIds: [],
                    line: def.line,
                    codeSnippet: def.snippet,
                    ...(def.referencedAgentId ? { referencedAgentId: def.referencedAgentId } : {}),
                  });
                }
                link([branchId], def.id);
                branchTargets.push(def.id);
              }
              if (Object.keys(edgeLabels).length > 0) {
                branchNode.edgeLabels = edgeLabels;
              }
              prevIds = branchTargets;
            } else {
              prevIds = [branchId];
            }
          }
        }

        // If no chain ops matched but stepDefs exist, chain them linearly as fallback
        if (nodes.length === 1 && stepDefs.size > 0) {
          for (const def of stepDefs.values()) {
            nodes.push({
              id: def.id,
              label: def.label,
              kind: def.kind,
              nextIds: [],
              line: def.line,
              codeSnippet: def.snippet,
            });
            link(prevIds, def.id);
            prevIds = [def.id];
          }
        }

        nodes.push({
          id: "__end__",
          label: "Output",
          kind: "end",
          nextIds: [],
        });
        link(prevIds, "__end__");

        repoWorkflows.push({
          id: wfId,
          name: nameMatch?.[1] || wfId,
          path: file.path,
          mastraRoot,
          nodes,
          sourceCode: file.content,
        });
      }
    }
  }

  // 4. Infer wired Mastra capabilities from `<mastraRoot>/index.ts` for agents without explicit capabilities.json
  for (const agent of repoAgents) {
    if (explicitCapabilitiesAgentIds.has(agent.id)) continue;
    const indexSource =
      fileMap.get(`${agent.mastraRoot}/index.ts`) ??
      fileMap.get(`${agent.mastraRoot}/index.js`) ??
      "";
    if (!indexSource) continue;

    const rootTools = repoTools.filter((t) => t.mastraRoot === agent.mastraRoot);
    const rootProcessors = repoProcessors.filter((p) => p.mastraRoot === agent.mastraRoot);
    const rootScorers = repoScorers.filter((s) => s.mastraRoot === agent.mastraRoot);

    const matchedTools = rootTools
      .filter((t) => {
        const camel = t.id.replace(/-([a-z0-9])/g, (_, ch: string) => ch.toUpperCase());
        return (
          indexSource.includes(t.id) ||
          indexSource.includes(`${camel}Tool`) ||
          indexSource.includes(camel)
        );
      })
      .map((t) => t.id);

    const matchedProcessors = rootProcessors
      .filter((p) => {
        const camel = p.id.replace(/-([a-z0-9])/g, (_, ch: string) => ch.toUpperCase());
        return (
          indexSource.includes(p.id) ||
          indexSource.includes(`${camel}Processor`) ||
          indexSource.includes(camel)
        );
      })
      .map((p) => p.id);

    const matchedScorers = rootScorers
      .filter((s) => {
        const camel = s.id.replace(/-([a-z0-9])/g, (_, ch: string) => ch.toUpperCase());
        return (
          indexSource.includes(s.id) ||
          indexSource.includes(`${camel}Scorer`) ||
          indexSource.includes(camel)
        );
      })
      .map((s) => s.id);

    let voice: ProjectAgentCapabilities["voice"] = null;
    if (/@mastra\/voice-google-gemini-live/.test(indexSource)) {
      voice = { mode: "realtime", provider: "google-gemini-live" };
    } else if (/@mastra\/voice-openai-realtime/.test(indexSource)) {
      voice = { mode: "realtime", provider: "openai-realtime" };
    } else if (/CompositeVoice|@mastra\/core\/voice|@mastra\/voice-/.test(indexSource)) {
      voice = {
        mode: "composite",
        inputProvider: /voice-deepgram/.test(indexSource)
          ? "deepgram"
          : /voice-openai/.test(indexSource)
            ? "openai"
            : "in-cluster-whisper",
        outputProvider: /voice-elevenlabs/.test(indexSource)
          ? "elevenlabs"
          : /voice-cartesia/.test(indexSource)
            ? "cartesia"
            : "openai",
      };
    }

    const channels: ProjectAgentCapabilities["channels"] = [];
    if (/@chat-adapter\/slack/.test(indexSource)) channels.push({ kind: "slack", enabled: true });
    if (/@chat-adapter\/teams/.test(indexSource)) channels.push({ kind: "teams", enabled: true });
    if (/@chat-adapter\/discord/.test(indexSource))
      channels.push({ kind: "discord", enabled: true });

    const a2aEnabled = /@mastra\/core\/a2a/.test(indexSource);

    agent.capabilities = normalizeProjectAgentCapabilities({
      tools: matchedTools,
      voice,
      channels,
      guardrails: {
        pii: [],
        promptInjection: false,
        customProcessors: matchedProcessors,
      },
      scorers: matchedScorers,
      schedules: [],
      a2a: { enabled: a2aEnabled },
    });
  }

  return {
    mastraRoots: [...mastraRootSet].sort(),
    installedMastraPackages: [...installedPkgSet].sort(),
    repoAgents,
    repoWorkflows,
    repoTools,
    repoProcessors,
    repoScorers,
  };
}
