import { For } from "solid-js";
import { t } from "../i18n/client";
import { Icon, type IconName } from "../icon";

export type MastraExtensionRecipe = {
  id: string;
  label: string;
  module: string;
  icon: IconName;
  recipePrompt: (agentName: string, agentSlug: string, mastraRoot: string) => string;
};

const MASTRA_EXTENSIONS: readonly MastraExtensionRecipe[] = [
  {
    id: "slack",
    label: "Slack",
    module: "@mastra/core/channels",
    icon: "comment",
    recipePrompt: (name, slug, root) =>
      `Connect **${name}** (\`${root}/agents/${slug}\`) to **Slack** using \`@mastra/core/channels\` (\`AgentChannels\`) and \`@chat-adapter/slack\`. Support thread replies, slash commands, interactive tool approvals, and OTLP trace reporting to \`KABIRO_OTEL_ENDPOINT\`. Read \`SLACK_BOT_TOKEN\` and \`SLACK_SIGNING_SECRET\` from env vars (never commit secrets), add setup instructions to \`.env.example\`, and verify tests pass.`,
  },
  {
    id: "teams",
    label: "Microsoft Teams",
    module: "@mastra/core/channels",
    icon: "comment",
    recipePrompt: (name, slug, root) =>
      `Connect **${name}** (\`${root}/agents/${slug}\`) to **Microsoft Teams** using \`@mastra/core/channels\` (\`AgentChannels\`) and \`@chat-adapter/teams\`. Preserve conversation threads, wire \`reportAgentTrace\` (\`KABIRO_OTEL_ENDPOINT\`), read Teams Bot credentials strictly from env vars, and verify build & tests pass.`,
  },
  {
    id: "discord",
    label: "Discord",
    module: "@mastra/core/channels",
    icon: "comment",
    recipePrompt: (name, slug, root) =>
      `Connect **${name}** (\`${root}/agents/${slug}\`) to **Discord** using \`@mastra/core/channels\` (\`AgentChannels\`) and \`@chat-adapter/discord\`. Wire OTLP trace reporting to \`KABIRO_OTEL_ENDPOINT\`, read \`DISCORD_BOT_TOKEN\` / \`DISCORD_PUBLIC_KEY\` from env vars, and verify build & tests pass.`,
  },
  {
    id: "voice",
    label: "Voice (STT / TTS)",
    module: "@mastra/core/voice",
    icon: "mic",
    recipePrompt: (name, slug, root) =>
      `Add **Voice** (speech-to-text & text-to-speech) to **${name}** (\`${root}/agents/${slug}\`) using \`@mastra/core/voice\` (\`CompositeVoice\`, \`AISDKTranscription\`, \`AISDKSpeech\`). Support OpenAI / ElevenLabs / Deepgram or an OpenAI-compatible in-cluster Whisper endpoint configured strictly via env vars, report voice turns to \`KABIRO_OTEL_ENDPOINT\`, and verify build & tests pass.`,
  },
  {
    id: "guardrails",
    label: "PII & Guardrails",
    module: "@mastra/core/processors",
    icon: "check",
    recipePrompt: (name, slug, root) =>
      `Attach enterprise **input & output guardrails** to **${name}** (\`${root}/agents/${slug}\`) using \`@mastra/core/processors\`. Redact PII (emails, IBANs, phone numbers, API keys) before model calls, block prompt-injection attempts with a clean fallback reply, record guardrail trips in OTLP spans (\`KABIRO_OTEL_ENDPOINT\`), and add unit tests.`,
  },
  {
    id: "schedules",
    label: "Scheduled runs",
    module: "@mastra/core/schedules",
    icon: "history",
    recipePrompt: (name, slug, root) =>
      `Add a recurring **scheduled job** for **${name}** (\`${root}/agents/${slug}\`) using \`@mastra/core/schedules\`. Configure the cron schedule via env var with a sensible default, emit OTLP traces to \`KABIRO_OTEL_ENDPOINT\` on every run (so failures alert in Kabiro Signals), and add a unit test.`,
  },
  {
    id: "a2a",
    label: "Agent-to-Agent (A2A)",
    module: "@mastra/core/a2a",
    icon: "link",
    recipePrompt: (name, slug, root) =>
      `Expose **${name}** (\`${root}/agents/${slug}\`) via the **Agent-to-Agent (A2A)** protocol using \`@mastra/core/a2a\` (agent card + authenticated task endpoint) with OTLP tracing to \`KABIRO_OTEL_ENDPOINT\`, and verify build & tests pass.`,
  },
];

export function AgentExtensionsStrip(props: {
  agentName: string;
  agentSlug: string;
  mastraRoot: string;
  onWireExtension: (input: { title: string; prompt: string }) => void;
}) {
  return (
    <section class="grid gap-2.5 border-t border-line-subtle pt-5">
      <div class="grid gap-0.5">
        <span class="text-xs font-semibold tracking-[0.04em] text-ink-soft uppercase">
          {t("desktop.agentsExtensionsTitle")}
        </span>
        <span class="text-xs text-ink-muted">{t("desktop.agentsExtensionsHint")}</span>
      </div>
      <div class="flex flex-wrap items-center gap-1.5">
        <For each={MASTRA_EXTENSIONS}>
          {(ext) => (
            <button
              type="button"
              class="inline-flex cursor-pointer items-center gap-1.5 rounded-pill border border-line-subtle bg-card px-3 py-1 text-xs font-medium text-ink-soft transition-colors hover:border-line-accent hover:text-river-deep [&_svg]:size-3.5"
              title={`${ext.label} (${ext.module})`}
              onClick={() =>
                props.onWireExtension({
                  title: `${ext.label}: ${props.agentName}`,
                  prompt: ext.recipePrompt(props.agentName, props.agentSlug, props.mastraRoot),
                })
              }
            >
              <Icon name={ext.icon} />
              <span>{ext.label}</span>
              <span class="font-mono text-[10px] text-ink-faint">+</span>
            </button>
          )}
        </For>
      </div>
    </section>
  );
}
