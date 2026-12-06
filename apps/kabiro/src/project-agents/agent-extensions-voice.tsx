import { createMemo, Show } from "solid-js";
import {
  evaluateMastraIntegrationStatus,
  MASTRA_VOICE_LANGUAGES,
  MASTRA_VOICE_PROVIDERS,
  type MastraIntegrationReadiness,
  type ProjectAgentVoiceConfig,
  requiredPackagesForVoice,
} from "#domain/project/agents";
import { t } from "../i18n/client";
import { Icon } from "../icon";
import { Input } from "../ui/input";
import { ChoiceSelect } from "../ui/select";

export function ReadinessBadge(props: {
  readiness: MastraIntegrationReadiness;
  onInstallWithAi: () => void;
  onOpenSettings?: (() => void) | undefined;
}) {
  return (
    <Show
      when={props.readiness.status === "ready"}
      fallback={
        <Show
          when={props.readiness.status === "needs-package"}
          fallback={
            <button
              type="button"
              class="inline-flex cursor-pointer items-center gap-1 rounded-pill border border-[color-mix(in_srgb,var(--color-warning)_40%,transparent)] bg-[color-mix(in_srgb,var(--color-warning)_12%,transparent)] px-2 py-0.5 font-mono text-[10.5px] font-medium text-ink transition-colors hover:border-line-accent"
              onClick={() => props.onOpenSettings?.()}
            >
              <span>
                {t("desktop.agentsStatusMissingEnv", {
                  keys: props.readiness.missingEnvVars.slice(0, 2).join(", "),
                })}
              </span>
              <span>→</span>
            </button>
          }
        >
          <button
            type="button"
            class="inline-flex cursor-pointer items-center gap-1 rounded-pill border border-line-subtle bg-window px-2 py-0.5 text-[10.5px] font-medium text-river-deep transition-colors hover:border-line-accent hover:bg-accent [&_svg]:size-3"
            title={props.readiness.missingPackages.join(", ")}
            onClick={props.onInstallWithAi}
          >
            <Icon name="agent" />
            <span>{t("desktop.agentsStatusInstallWithAi")} →</span>
          </button>
        </Show>
      }
    >
      <span class="inline-flex items-center gap-1.5 rounded-pill border border-line-subtle bg-card px-2 py-0.5 text-[10.5px] font-medium text-ink-soft">
        <span class="size-1.5 rounded-full bg-[var(--color-success)]" />
        <span>{t("desktop.agentsStatusReady")}</span>
      </span>
    </Show>
  );
}

const REALTIME_PROVIDERS = MASTRA_VOICE_PROVIDERS.filter((p) => p.roles.includes("realtime"));
const STT_PROVIDERS = MASTRA_VOICE_PROVIDERS.filter((p) => p.roles.includes("stt"));
const TTS_PROVIDERS = MASTRA_VOICE_PROVIDERS.filter((p) => p.roles.includes("tts"));

export function VoiceExtensionRow(props: {
  voice: ProjectAgentVoiceConfig;
  expanded: boolean;
  installedPackages: readonly string[];
  configuredEnvKeys: readonly string[];
  onToggleExpand: () => void;
  onUpdateVoice: (next: ProjectAgentVoiceConfig | null) => void;
  onWireVoice: () => void;
  onOpenSettings?: (() => void) | undefined;
}) {
  const voiceReadiness = createMemo(() => {
    const req = requiredPackagesForVoice(props.voice);
    return evaluateMastraIntegrationStatus({
      installedPackages: props.installedPackages,
      configuredEnvKeys: props.configuredEnvKeys,
      requiredPackages: req.packages,
      requiredEnvVars: req.envVars,
    });
  });

  const voiceSummaryText = createMemo(() => {
    const v = props.voice;
    if (v.mode === "off") return "";
    if (v.mode === "realtime") {
      const p = REALTIME_PROVIDERS.find((item) => item.id === (v.provider ?? "google-gemini-live"));
      return [t("desktop.agentsVoiceModeRealtime"), p?.label ?? v.provider, v.speaker, v.language]
        .filter(Boolean)
        .join(" · ");
    }
    const stt = STT_PROVIDERS.find((item) => item.id === (v.inputProvider ?? "deepgram"));
    const tts = TTS_PROVIDERS.find((item) => item.id === (v.outputProvider ?? "elevenlabs"));
    return [
      `${stt?.label ?? v.inputProvider} → ${tts?.label ?? v.outputProvider}`,
      v.speaker,
      v.language,
    ]
      .filter(Boolean)
      .join(" · ");
  });

  return (
    <div class="grid gap-3 px-3.5 py-3">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <button
          type="button"
          class="flex min-w-0 cursor-pointer items-center gap-2 border-0 bg-transparent p-0 text-left [&_svg]:size-3.5"
          onClick={props.onToggleExpand}
        >
          <span class="text-river-deep">
            <Icon name="mic" />
          </span>
          <span class="text-xs font-semibold text-ink">{t("desktop.agentsVoiceTitle")}</span>
          <span class="truncate text-xs text-ink-muted">{voiceSummaryText()}</span>
        </button>
        <div class="flex items-center gap-2">
          <ReadinessBadge
            readiness={voiceReadiness()}
            onInstallWithAi={props.onWireVoice}
            onOpenSettings={props.onOpenSettings}
          />
          <button
            type="button"
            class="cursor-pointer border-0 bg-transparent px-1 text-xs text-ink-faint hover:text-ink"
            aria-label="Remove voice"
            onClick={() => props.onUpdateVoice(null)}
          >
            ×
          </button>
        </div>
      </div>

      <Show when={props.expanded}>
        <div class="grid gap-3 border-t border-line-subtle pt-3">
          <div class="flex flex-wrap gap-1.5">
            <button
              type="button"
              data-active={props.voice.mode === "realtime" ? "true" : "false"}
              class="cursor-pointer rounded-pill border border-line-subtle bg-window px-2.5 py-1 text-xs font-medium text-ink-muted transition-colors hover:text-ink data-[active=true]:border-line-accent data-[active=true]:bg-accent data-[active=true]:text-river-deep"
              onClick={() =>
                props.onUpdateVoice({
                  ...props.voice,
                  mode: "realtime",
                  provider: props.voice.provider || "google-gemini-live",
                  speaker: props.voice.speaker || "Puck",
                })
              }
            >
              {t("desktop.agentsVoiceModeRealtime")}
            </button>
            <button
              type="button"
              data-active={props.voice.mode === "composite" ? "true" : "false"}
              class="cursor-pointer rounded-pill border border-line-subtle bg-window px-2.5 py-1 text-xs font-medium text-ink-muted transition-colors hover:text-ink data-[active=true]:border-line-accent data-[active=true]:bg-accent data-[active=true]:text-river-deep"
              onClick={() =>
                props.onUpdateVoice({
                  ...props.voice,
                  mode: "composite",
                  inputProvider: props.voice.inputProvider || "deepgram",
                  outputProvider: props.voice.outputProvider || "elevenlabs",
                  speaker: props.voice.speaker || "Rachel",
                })
              }
            >
              {t("desktop.agentsVoiceModeComposite")}
            </button>
          </div>

          <Show
            when={props.voice.mode === "realtime"}
            fallback={
              <div class="grid gap-2.5 sm:grid-cols-2">
                <label class="grid gap-1">
                  <span class="text-[11px] font-medium text-ink-muted">
                    {t("desktop.agentsVoiceSttProvider")}
                  </span>
                  <ChoiceSelect
                    aria-label={t("desktop.agentsVoiceSttProvider")}
                    class="w-full text-xs"
                    value={props.voice.inputProvider ?? "deepgram"}
                    options={STT_PROVIDERS.map((p) => ({ value: p.id, label: p.label }))}
                    onChange={(next) =>
                      props.onUpdateVoice({ ...props.voice, inputProvider: next })
                    }
                  />
                </label>
                <label class="grid gap-1">
                  <span class="text-[11px] font-medium text-ink-muted">
                    {t("desktop.agentsVoiceTtsProvider")}
                  </span>
                  <ChoiceSelect
                    aria-label={t("desktop.agentsVoiceTtsProvider")}
                    class="w-full text-xs"
                    value={props.voice.outputProvider ?? "elevenlabs"}
                    options={TTS_PROVIDERS.map((p) => ({ value: p.id, label: p.label }))}
                    onChange={(next) => {
                      const meta = TTS_PROVIDERS.find((p) => p.id === next);
                      props.onUpdateVoice({
                        ...props.voice,
                        outputProvider: next,
                        speaker: meta?.defaultSpeaker ?? props.voice.speaker,
                      });
                    }}
                  />
                </label>
              </div>
            }
          >
            <label class="grid gap-1">
              <span class="text-[11px] font-medium text-ink-muted">
                {t("desktop.agentsVoiceProvider")}
              </span>
              <ChoiceSelect
                aria-label={t("desktop.agentsVoiceProvider")}
                class="w-full text-xs"
                value={props.voice.provider ?? "google-gemini-live"}
                options={REALTIME_PROVIDERS.map((p) => ({ value: p.id, label: p.label }))}
                onChange={(next) => {
                  const meta = REALTIME_PROVIDERS.find((p) => p.id === next);
                  props.onUpdateVoice({
                    ...props.voice,
                    provider: next,
                    speaker: meta?.defaultSpeaker ?? props.voice.speaker,
                    model: meta?.defaultModel ?? props.voice.model,
                  });
                }}
              />
            </label>
          </Show>

          <div class="grid gap-2.5 sm:grid-cols-2">
            <label class="grid gap-1">
              <span class="text-[11px] font-medium text-ink-muted">
                {t("desktop.agentsVoiceSpeaker")}
              </span>
              <Input
                class="h-8 text-xs"
                value={props.voice.speaker ?? ""}
                placeholder="Puck / alloy / Rachel"
                onValueChange={(val) => props.onUpdateVoice({ ...props.voice, speaker: val })}
              />
            </label>
            <label class="grid gap-1">
              <span class="text-[11px] font-medium text-ink-muted">
                {t("desktop.agentsVoiceLanguage")}
              </span>
              <ChoiceSelect
                aria-label={t("desktop.agentsVoiceLanguage")}
                class="w-full text-xs"
                value={props.voice.language ?? "auto"}
                options={MASTRA_VOICE_LANGUAGES.map((l) => ({ value: l.value, label: l.label }))}
                onChange={(next) => props.onUpdateVoice({ ...props.voice, language: next })}
              />
            </label>
          </div>
        </div>
      </Show>
    </div>
  );
}
