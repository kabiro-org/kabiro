import { IGNORED_REPO_PATH, nonEmpty, nonNegInt, trimmed, trimmedOpt } from "./schema-primitives";
import { z } from "zod";

const projectAgentVoiceConfigSchema = z.object({
  mode: z.enum(["off", "composite", "realtime"]).default("off"),
  provider: trimmedOpt(80).optional(),
  inputProvider: trimmedOpt(80).optional(),
  outputProvider: trimmedOpt(80).optional(),
  model: trimmedOpt(120).optional(),
  speaker: trimmedOpt(80).optional(),
  language: trimmedOpt(24).optional(),
});

export type ProjectAgentVoiceConfig = z.infer<typeof projectAgentVoiceConfigSchema>;

const projectAgentChannelKindSchema = z.enum(["web", "voice-ws", "slack", "teams", "discord"]);

export type ProjectAgentChannelKind = z.infer<typeof projectAgentChannelKindSchema>;

const projectAgentPiiRuleSchema = z.enum(["iban", "email", "phone", "secrets"]);

export type ProjectAgentPiiRule = z.infer<typeof projectAgentPiiRuleSchema>;

const projectAgentMcpServerSchema = z.object({
  id: trimmed(80),
  name: trimmed(100),
  url: trimmed(500).refine((v) => /^https?:\/\//i.test(v), "MCP URL must use http(s)"),
  authEnvVar: trimmedOpt(80)
    .refine((v) => !v || /^[A-Z][A-Z0-9_]{0,79}$/.test(v), "Auth env var must be UPPER_SNAKE_CASE")
    .optional(),
  enabled: z.boolean().default(true),
});

export type ProjectAgentMcpServer = z.infer<typeof projectAgentMcpServerSchema>;

const projectAgentCapabilitiesSchema = z.object({
  tools: z.array(trimmed(100)).max(40).default([]),
  mcpServers: z.array(projectAgentMcpServerSchema).max(16).default([]),
  voice: projectAgentVoiceConfigSchema.nullable().default(null),
  channels: z
    .array(z.object({ kind: projectAgentChannelKindSchema, enabled: z.boolean().default(true) }))
    .max(12)
    .default([]),
  guardrails: z
    .object({
      pii: z.array(projectAgentPiiRuleSchema).max(10).default([]),
      promptInjection: z.boolean().default(false),
      customProcessors: z.array(trimmed(100)).max(20).default([]),
    })
    .default({ pii: [], promptInjection: false, customProcessors: [] }),
  scorers: z.array(trimmed(100)).max(20).default([]),
  schedules: z
    .array(
      z.object({
        id: trimmed(80),
        cron: trimmed(80),
        prompt: trimmed(1000),
        enabled: z.boolean().default(true),
      }),
    )
    .max(12)
    .default([]),
  a2a: z.object({ enabled: z.boolean().default(false) }).default({ enabled: false }),
});

export type ProjectAgentCapabilities = z.infer<typeof projectAgentCapabilitiesSchema>;

export type ProjectAgentCapabilitiesInput = z.input<typeof projectAgentCapabilitiesSchema>;

export const DEFAULT_AGENT_CAPABILITIES: ProjectAgentCapabilities = {
  tools: [],
  mcpServers: [],
  voice: null,
  channels: [],
  guardrails: { pii: [], promptInjection: false, customProcessors: [] },
  scorers: [],
  schedules: [],
  a2a: { enabled: false },
};

const VOICE_OPTIONAL_KEYS = [
  "provider",
  "inputProvider",
  "outputProvider",
  "model",
  "speaker",
  "language",
] as const;

export function normalizeProjectAgentCapabilities(
  raw: ProjectAgentCapabilitiesInput | null | undefined,
): ProjectAgentCapabilities {
  const parsed = projectAgentCapabilitiesSchema.safeParse(raw ?? {});
  if (!parsed.success) return { ...DEFAULT_AGENT_CAPABILITIES };
  const cap = parsed.data;
  const dedup = <T>(items: readonly T[]) => [...new Set(items)];
  let voice: ProjectAgentVoiceConfig | null = null;
  if (cap.voice && cap.voice.mode !== "off") {
    const next: ProjectAgentVoiceConfig = { mode: cap.voice.mode };
    for (const key of VOICE_OPTIONAL_KEYS) {
      if (cap.voice[key]) next[key] = cap.voice[key];
    }
    voice = next;
  }
  const seen = new Set<ProjectAgentChannelKind>();
  const channels = cap.channels
    .filter((ch) => !seen.has(ch.kind) && Boolean(seen.add(ch.kind)))
    .map(({ kind, enabled }) => ({ kind, enabled }));

  const seenMcp = new Set<string>();
  const mcpServers = cap.mcpServers
    .filter((srv) => !seenMcp.has(srv.id) && Boolean(seenMcp.add(srv.id)))
    .map(({ id, name, url, authEnvVar, enabled }) => ({
      id,
      name,
      url,
      ...(authEnvVar ? { authEnvVar } : {}),
      enabled,
    }));

  return {
    tools: dedup(cap.tools),
    mcpServers,
    voice,
    channels,
    guardrails: {
      pii: dedup(cap.guardrails.pii),
      promptInjection: cap.guardrails.promptInjection,
      customProcessors: dedup(cap.guardrails.customProcessors),
    },
    scorers: dedup(cap.scorers),
    schedules: cap.schedules.map(({ id, cron, prompt, enabled }) => ({
      id,
      cron,
      prompt,
      enabled,
    })),
    a2a: { enabled: cap.a2a.enabled },
  };
}

export function hasActiveCapabilities(
  raw: ProjectAgentCapabilitiesInput | null | undefined,
): boolean {
  const cap = normalizeProjectAgentCapabilities(raw);
  return (
    cap.tools.length > 0 ||
    cap.mcpServers.some((s) => s.enabled) ||
    (cap.voice !== null && cap.voice.mode !== "off") ||
    cap.channels.some((c) => c.enabled) ||
    cap.guardrails.pii.length > 0 ||
    cap.guardrails.promptInjection ||
    cap.guardrails.customProcessors.length > 0 ||
    cap.scorers.length > 0 ||
    cap.schedules.length > 0 ||
    cap.a2a.enabled
  );
}

const capabilitiesEqual = (
  a: ProjectAgentCapabilitiesInput | null | undefined,
  b: ProjectAgentCapabilitiesInput | null | undefined,
): boolean =>
  JSON.stringify(normalizeProjectAgentCapabilities(a)) ===
  JSON.stringify(normalizeProjectAgentCapabilities(b));

export type MastraVoiceProviderOption = {
  id: string;
  label: string;
  roles: readonly ("realtime" | "stt" | "tts")[];
  mastraPackage: string;
  requiredEnvVars: readonly string[];
  defaultSpeaker?: string | undefined;
  defaultModel?: string | undefined;
};

export const MASTRA_VOICE_PROVIDERS: readonly MastraVoiceProviderOption[] = [
  {
    id: "google-gemini-live",
    label: "Google Gemini Live",
    roles: ["realtime"],
    mastraPackage: "@mastra/voice-google-gemini-live",
    requiredEnvVars: ["GOOGLE_GENERATIVE_AI_API_KEY"],
    defaultSpeaker: "Puck",
    defaultModel: "gemini-2.5-flash-native-audio",
  },
  {
    id: "openai-realtime",
    label: "OpenAI Realtime",
    roles: ["realtime"],
    mastraPackage: "@mastra/voice-openai-realtime",
    requiredEnvVars: ["OPENAI_API_KEY"],
    defaultSpeaker: "alloy",
    defaultModel: "gpt-4o-realtime-preview",
  },
  {
    id: "elevenlabs",
    label: "ElevenLabs",
    roles: ["tts", "stt"],
    mastraPackage: "@mastra/voice-elevenlabs",
    requiredEnvVars: ["ELEVENLABS_API_KEY"],
    defaultSpeaker: "Rachel",
  },
  {
    id: "deepgram",
    label: "Deepgram",
    roles: ["stt", "tts"],
    mastraPackage: "@mastra/voice-deepgram",
    requiredEnvVars: ["DEEPGRAM_API_KEY"],
    defaultSpeaker: "aura-asteria-en",
  },
  {
    id: "openai",
    label: "OpenAI Voice (Whisper / TTS)",
    roles: ["stt", "tts"],
    mastraPackage: "@mastra/voice-openai",
    requiredEnvVars: ["OPENAI_API_KEY"],
    defaultSpeaker: "alloy",
  },
  {
    id: "cartesia",
    label: "Cartesia Sonic",
    roles: ["tts"],
    mastraPackage: "@mastra/voice-cartesia",
    requiredEnvVars: ["CARTESIA_API_KEY"],
    defaultSpeaker: "Sonic",
  },
  {
    id: "in-cluster-whisper",
    label: "In-cluster Whisper (STT)",
    roles: ["stt"],
    mastraPackage: "@mastra/core",
    requiredEnvVars: [],
  },
];

export type MastraChannelOption = {
  kind: ProjectAgentChannelKind;
  label: string;
  description: string;
  mastraModule: string;
  mastraPackage: string;
  requiredEnvVars: readonly string[];
};

export const MASTRA_CHANNEL_CATALOG: readonly MastraChannelOption[] = [
  {
    kind: "web",
    label: "Web API / Chat",
    description: "HTTP / streaming endpoint backed by Mastra",
    mastraModule: "@mastra/core/agent",
    mastraPackage: "@mastra/core",
    requiredEnvVars: [],
  },
  {
    kind: "voice-ws",
    label: "Voice WebSocket / WebRTC",
    description: "Live bidirectional audio gateway for browser or telephony",
    mastraModule: "@mastra/core/voice",
    mastraPackage: "@mastra/core",
    requiredEnvVars: [],
  },
  {
    kind: "slack",
    label: "Slack",
    description: "Thread replies, slash commands & interactive tool approvals",
    mastraModule: "@mastra/core/channels",
    mastraPackage: "@chat-adapter/slack",
    requiredEnvVars: ["SLACK_BOT_TOKEN", "SLACK_SIGNING_SECRET"],
  },
  {
    kind: "teams",
    label: "Microsoft Teams",
    description: "Teams Bot threads & adaptive cards",
    mastraModule: "@mastra/core/channels",
    mastraPackage: "@chat-adapter/teams",
    requiredEnvVars: ["TEAMS_APP_ID", "TEAMS_APP_PASSWORD"],
  },
  {
    kind: "discord",
    label: "Discord",
    description: "Channel mentions & thread replies",
    mastraModule: "@mastra/core/channels",
    mastraPackage: "@chat-adapter/discord",
    requiredEnvVars: ["DISCORD_BOT_TOKEN", "DISCORD_PUBLIC_KEY"],
  },
];

export const MASTRA_GUARDRAIL_PII_OPTIONS: readonly {
  id: ProjectAgentPiiRule;
  label: string;
}[] = [
  { id: "iban", label: "IBAN" },
  { id: "email", label: "Email" },
  { id: "phone", label: "Phone" },
  { id: "secrets", label: "API keys & tokens" },
];

export const MASTRA_VOICE_LANGUAGES: readonly { value: string; label: string }[] = [
  { value: "auto", label: "Auto-detect" },
  { value: "de-DE", label: "German (de-DE)" },
  { value: "en-US", label: "English (en-US)" },
  { value: "en-GB", label: "English (en-GB)" },
  { value: "fr-FR", label: "French (fr-FR)" },
  { value: "es-ES", label: "Spanish (es-ES)" },
];

export type MastraIntegrationReadiness = {
  status: "ready" | "needs-package" | "needs-env";
  missingPackages: string[];
  missingEnvVars: string[];
};

export function evaluateMastraIntegrationStatus(input: {
  installedPackages: readonly string[];
  configuredEnvKeys: readonly string[];
  requiredPackages: readonly string[];
  requiredEnvVars: readonly string[];
}): MastraIntegrationReadiness {
  const pkgSet = new Set(input.installedPackages);
  const envSet = new Set(input.configuredEnvKeys);
  const missingPackages = [
    ...new Set(input.requiredPackages.filter((pkg) => pkg && !pkgSet.has(pkg))),
  ];
  const missingEnvVars = [
    ...new Set(input.requiredEnvVars.filter((env) => env && !envSet.has(env))),
  ];
  const status =
    missingPackages.length > 0
      ? "needs-package"
      : missingEnvVars.length > 0
        ? "needs-env"
        : "ready";
  return { status, missingPackages, missingEnvVars };
}

const findVoiceProvider = (id: string | undefined) =>
  MASTRA_VOICE_PROVIDERS.find((p) => p.id === id);

export function requiredPackagesForVoice(voice: ProjectAgentVoiceConfig | null): {
  packages: string[];
  envVars: string[];
} {
  if (!voice || voice.mode === "off") return { packages: [], envVars: [] };
  const providers = (
    voice.mode === "realtime"
      ? [findVoiceProvider(voice.provider ?? "google-gemini-live")]
      : [
          findVoiceProvider(voice.inputProvider ?? "deepgram"),
          findVoiceProvider(voice.outputProvider ?? "elevenlabs"),
        ]
  ).filter((p): p is MastraVoiceProviderOption => p !== undefined);
  return {
    packages: [...new Set(providers.map((p) => p.mastraPackage))],
    envVars: [...new Set(providers.flatMap((p) => p.requiredEnvVars))],
  };
}

export function buildMastraWiringPrompt(input: {
  kind: "voice" | "channel" | "guardrails" | "schedules" | "a2a" | "mcp";
  agentName: string;
  agentSlug: string;
  mastraRoot: string;
  capabilities: ProjectAgentCapabilities;
  channelKind?: ProjectAgentChannelKind | undefined;
}): string {
  const header = `Wire Mastra integration for **${input.agentName}** (\`${input.mastraRoot}/agents/${input.agentSlug}\` and \`${input.mastraRoot}/index.ts\`).`;
  const builders: Record<typeof input.kind, () => string> = {
    voice: () => {
      const v = input.capabilities.voice;
      if (v?.mode === "realtime") {
        const provider = findVoiceProvider(v.provider ?? "google-gemini-live");
        return `${header} Install and wire **Realtime Dual Voice** using \`@mastra/core/voice\` (\`CompositeVoice({ realtime })\`) with \`${provider?.mastraPackage ?? "@mastra/voice-google-gemini-live"}\` (speaker: \`${v.speaker ?? provider?.defaultSpeaker ?? "Puck"}\`, language: \`${v.language ?? "auto"}\`). Share the agent's instructions, tools, and guardrails on the voice session, read API keys strictly from env vars (${(provider?.requiredEnvVars ?? []).join(", ") || "env"}), add setup hints to \`.env.example\`, report voice turns to \`KABIRO_OTEL_ENDPOINT\`, and verify tests pass.`;
      }
      const stt = findVoiceProvider(v?.inputProvider ?? "deepgram");
      const tts = findVoiceProvider(v?.outputProvider ?? "elevenlabs");
      const pkgs = [...new Set([stt?.mastraPackage, tts?.mastraPackage].filter(Boolean))];
      return `${header} Install and wire **Composite Voice (STT + TTS)** using \`@mastra/core/voice\` (\`CompositeVoice({ input, output })\`) with ${pkgs.map((p) => `\`${p}\``).join(" and ")} (speaker: \`${v?.speaker ?? tts?.defaultSpeaker ?? "Rachel"}\`, language: \`${v?.language ?? "auto"}\`). Read credentials strictly from env vars, report voice turns to \`KABIRO_OTEL_ENDPOINT\`, and verify tests pass.`;
    },
    channel: () => {
      const ch = MASTRA_CHANNEL_CATALOG.find((c) => c.kind === input.channelKind);
      return `${header} Connect the **${ch?.label ?? input.channelKind}** channel using \`${ch?.mastraModule ?? "@mastra/core/channels"}\` and \`${ch?.mastraPackage ?? "@mastra/core"}\`. Read credentials strictly from env vars (${(ch?.requiredEnvVars ?? []).join(", ") || "env"}), wire OTLP trace reporting to \`KABIRO_OTEL_ENDPOINT\`, and verify tests pass.`;
    },
    guardrails: () => {
      const g = input.capabilities.guardrails;
      return `${header} Wire **Mastra Input/Output Guardrails** using \`@mastra/core/processors\` on \`${input.agentSlug}\` (PII redaction: ${g.pii.join(", ") || "standard"}; prompt-injection blocking: ${g.promptInjection ? "enabled" : "optional"}; custom processors: ${g.customProcessors.join(", ") || "none"}). Record guardrail trips in OTLP spans (\`KABIRO_OTEL_ENDPOINT\`) and add unit tests.`;
    },
    schedules: () => {
      const list = input.capabilities.schedules
        .map((s) => `cron \`${s.cron}\` ("${s.prompt}")`)
        .join("; ");
      return `${header} Wire **Mastra Scheduled Runs** using \`@mastra/core/schedules\` for ${list || "recurring checks"}. Allow overriding schedules via env vars, emit OTLP traces to \`KABIRO_OTEL_ENDPOINT\` on every run, and verify tests pass.`;
    },
    a2a: () =>
      `${header} Expose **${input.agentName}** via **Agent-to-Agent (A2A)** using \`@mastra/core/a2a\` (agent card + authenticated task endpoint) with OTLP tracing to \`KABIRO_OTEL_ENDPOINT\`, and verify tests pass.`,
    mcp: () => {
      const servers = input.capabilities.mcpServers.filter((s) => s.enabled);
      const summary = servers
        .map((s) => `\`${s.id}\` (${s.url}${s.authEnvVar ? `, auth: \`${s.authEnvVar}\`` : ""})`)
        .join(", ");
      return `${header} Install \`@mastra/mcp\` and wire \`MCPClient\` in \`${input.mastraRoot}/mcp.ts\` for agent MCP server(s): ${summary || "configured MCP servers"}. Read auth tokens strictly from their env vars (never hardcode secrets in Git), add env hints to \`.env.example\`, attach \`await mcp.getTools()\` to **${input.agentName}**, and verify tests pass.`;
    },
  };
  return builders[input.kind]();
}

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

const agentReasoningEffortInput = z.enum(["low", "medium", "high"]);

export type AgentReasoningEffort = z.infer<typeof agentReasoningEffortInput>;

const agentOptionalFields = {
  modelId: trimmed(160).nullable().optional(),
  reasoningEffort: agentReasoningEffortInput.nullable().optional(),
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
  reasoningEffort: AgentReasoningEffort | null;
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
  reasoningEffort: AgentReasoningEffort | null;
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
