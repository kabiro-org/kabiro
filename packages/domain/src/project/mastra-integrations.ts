import { z } from "zod";
import { trimmed, trimmedOpt } from "../schema-primitives";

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

export const projectAgentCapabilitiesSchema = z.object({
  tools: z.array(trimmed(100)).max(40).default([]),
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

  return {
    tools: dedup(cap.tools),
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

export const capabilitiesEqual = (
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
  kind: "voice" | "channel" | "guardrails" | "schedules" | "a2a";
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
  };
  return builders[input.kind]();
}
