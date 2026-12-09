import { createMemo, createSignal, type Element, For, Show } from "solid-js";
import {
  buildMastraWiringPrompt,
  evaluateMastraIntegrationStatus,
  MASTRA_CHANNEL_CATALOG,
  MASTRA_GUARDRAIL_PII_OPTIONS,
  MASTRA_VOICE_LANGUAGES,
  MASTRA_VOICE_PROVIDERS,
  type MastraIntegrationReadiness,
  type ProjectAgentCapabilities,
  type ProjectAgentChannelKind,
  type ProjectAgentPiiRule,
  type ProjectAgentVoiceConfig,
  type RepoProcessorSummary,
  type RepoScorerSummary,
  requiredPackagesForVoice,
} from "#domain/project-agents";
import { t } from "../../app/i18n/client";
import { Checkbox } from "../../app/ui/checkbox";
import { Icon, type IconName } from "../../app/ui/icon";
import { Input } from "../../app/ui/input";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "../../app/ui/menu";
import { ChoiceSelect } from "../../app/ui/select";
import { toggleListItem } from "./agent-detail-helpers";

export interface AgentExtensionsStripProps {
  agentName: string;
  agentSlug: string;
  mastraRoot: string;
  capabilities: ProjectAgentCapabilities;
  installedPackages: readonly string[];
  configuredEnvKeys: readonly string[];
  repoProcessors: readonly RepoProcessorSummary[];
  repoScorers: readonly RepoScorerSummary[];
  onChangeCapabilities: (next: ProjectAgentCapabilities) => void;
  onWireExtension: (input: { title: string; prompt: string }) => void;
  onOpenSettings?: (() => void) | undefined;
}

const QUICK_CHIP_BTN =
  "inline-flex cursor-pointer items-center gap-1.5 rounded-pill border border-line-subtle bg-card px-2.5 py-1 text-xs font-medium text-ink-soft transition-colors hover:border-line-accent hover:text-river-deep [&_svg]:size-3.5";

export function AgentExtensionsStrip(props: AgentExtensionsStripProps) {
  const [voiceExpanded, setVoiceExpanded] = createSignal(false);
  const [addingSchedule, setAddingSchedule] = createSignal(false);

  const voiceConfig = () => props.capabilities.voice;
  const voiceEnabled = () => Boolean(voiceConfig() && voiceConfig()?.mode !== "off");
  const activeChannels = createMemo(() => props.capabilities.channels.filter((ch) => ch.enabled));
  const availableChannelsToAdd = createMemo(() =>
    MASTRA_CHANNEL_CATALOG.filter(
      (opt) => !props.capabilities.channels.some((c) => c.kind === opt.kind && c.enabled),
    ),
  );

  function patchCaps(patch: Partial<ProjectAgentCapabilities>) {
    props.onChangeCapabilities({ ...props.capabilities, ...patch });
  }

  function updateVoice(next: ProjectAgentVoiceConfig | null) {
    if (next === null) setVoiceExpanded(false);
    patchCaps({ voice: next });
  }

  function enableVoice(mode: "realtime" | "composite") {
    updateVoice(
      mode === "realtime"
        ? { mode: "realtime", provider: "google-gemini-live", speaker: "Puck", language: "de-DE" }
        : {
            mode: "composite",
            inputProvider: "deepgram",
            outputProvider: "elevenlabs",
            speaker: "Rachel",
            language: "de-DE",
          },
    );
    setVoiceExpanded(true);
  }

  function addOrEnableChannel(kind: ProjectAgentChannelKind) {
    const channels = props.capabilities.channels.some((c) => c.kind === kind)
      ? props.capabilities.channels.map((c) => (c.kind === kind ? { ...c, enabled: true } : c))
      : [...props.capabilities.channels, { kind, enabled: true }];
    patchCaps({ channels });
  }

  function wireWithAi(
    kind: "voice" | "channel" | "guardrails" | "schedules" | "a2a",
    title: string,
    channelKind?: ProjectAgentChannelKind,
  ) {
    props.onWireExtension({
      title: `${title}: ${props.agentName}`,
      prompt: buildMastraWiringPrompt({
        kind,
        agentName: props.agentName,
        agentSlug: props.agentSlug,
        mastraRoot: props.mastraRoot,
        capabilities: props.capabilities,
        channelKind,
      }),
    });
  }

  const hasActiveExtensions = () =>
    voiceEnabled() ||
    activeChannels().length > 0 ||
    props.capabilities.schedules.length > 0 ||
    addingSchedule() ||
    props.capabilities.a2a.enabled;

  return (
    <div class="grid gap-6">
      <section class="grid gap-3 border-t border-line-subtle pt-5">
        <div class="flex items-center justify-between gap-2">
          <div class="grid gap-0.5">
            <h2 class="m-0 text-xs font-semibold tracking-wide text-ink-soft uppercase">
              {t("desktop.agentsExtensionsTitle")}
            </h2>
            <span class="text-xs text-ink-muted">{t("desktop.agentsExtensionsHint")}</span>
          </div>

          <Menu>
            <MenuTrigger class="inline-flex h-7 cursor-pointer items-center gap-1 rounded-md border border-line-subtle bg-card px-2.5 text-xs font-medium text-ink transition-colors hover:border-line-accent hover:text-river-deep [&_svg]:size-3.5">
              <Icon name="plus" />
              <span>{t("desktop.agentsAddIntegration")}</span>
            </MenuTrigger>
            <MenuContent align="end" class="w-60">
              <Show when={!voiceEnabled()}>
                <MenuItem value="voice-realtime" onSelect={() => enableVoice("realtime")}>
                  <Icon name="mic" />
                  <span>{t("desktop.agentsVoiceModeRealtime")}</span>
                </MenuItem>
                <MenuItem value="voice-composite" onSelect={() => enableVoice("composite")}>
                  <Icon name="mic" />
                  <span>{t("desktop.agentsVoiceModeComposite")}</span>
                </MenuItem>
              </Show>
              <For each={availableChannelsToAdd()}>
                {(ch) => (
                  <MenuItem value={`ch-${ch.kind}`} onSelect={() => addOrEnableChannel(ch.kind)}>
                    <Icon name="comment" />
                    <span>{ch.label}</span>
                  </MenuItem>
                )}
              </For>
              <MenuItem value="schedule" onSelect={() => setAddingSchedule(true)}>
                <Icon name="history" />
                <span>{t("desktop.agentsSchedulesAdd")}</span>
              </MenuItem>
              <Show when={!props.capabilities.a2a.enabled}>
                <MenuItem value="a2a" onSelect={() => patchCaps({ a2a: { enabled: true } })}>
                  <Icon name="link" />
                  <span>{t("desktop.agentsA2aTitle")}</span>
                </MenuItem>
              </Show>
            </MenuContent>
          </Menu>
        </div>

        <Show
          when={hasActiveExtensions()}
          fallback={
            <div class="flex flex-wrap items-center gap-1.5">
              <button type="button" class={QUICK_CHIP_BTN} onClick={() => enableVoice("realtime")}>
                <Icon name="mic" />
                <span>{t("desktop.agentsVoiceModeRealtime")}</span>
                <span class="font-mono text-[10px] text-ink-faint">+</span>
              </button>
              <For each={MASTRA_CHANNEL_CATALOG.filter((c) => c.kind !== "web").slice(0, 3)}>
                {(ch) => (
                  <button
                    type="button"
                    class={QUICK_CHIP_BTN}
                    onClick={() => addOrEnableChannel(ch.kind)}
                  >
                    <Icon name="comment" />
                    <span>{ch.label}</span>
                    <span class="font-mono text-[10px] text-ink-faint">+</span>
                  </button>
                )}
              </For>
            </div>
          }
        >
          <div class="divide-y divide-line-subtle rounded-md border border-line-subtle bg-card/60">
            <Show when={voiceEnabled() && voiceConfig()}>
              {(vc) => (
                <VoiceExtensionRow
                  strip={props}
                  voice={vc()}
                  expanded={voiceExpanded()}
                  onToggleExpand={() => setVoiceExpanded((v) => !v)}
                  onUpdateVoice={updateVoice}
                  onWireVoice={() => wireWithAi("voice", t("desktop.agentsVoiceTitle"))}
                />
              )}
            </Show>

            <ChannelsSchedulesA2aRows
              strip={props}
              addingSchedule={addingSchedule()}
              onCloseSchedule={() => setAddingSchedule(false)}
              patchCaps={patchCaps}
              onWireWithAi={wireWithAi}
            />
          </div>
        </Show>
      </section>

      <SafetyAndQualitySection
        strip={props}
        patchCaps={patchCaps}
        onWireGuardrails={() => wireWithAi("guardrails", t("desktop.agentsSafetyTitle"))}
      />
    </div>
  );
}

function ReadinessBadge(props: {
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

function VoiceSelectField(props: {
  label: string;
  value: string;
  options: readonly { value: string; label: string }[];
  onChange: (next: string) => void;
}) {
  return (
    <label class="grid gap-1">
      <span class="text-[11px] font-medium text-ink-muted">{props.label}</span>
      <ChoiceSelect
        aria-label={props.label}
        class="w-full text-xs"
        value={props.value}
        options={[...props.options]}
        onChange={props.onChange}
      />
    </label>
  );
}

const REALTIME_PROVIDERS = MASTRA_VOICE_PROVIDERS.filter((p) => p.roles.includes("realtime"));
const STT_PROVIDERS = MASTRA_VOICE_PROVIDERS.filter((p) => p.roles.includes("stt"));
const TTS_PROVIDERS = MASTRA_VOICE_PROVIDERS.filter((p) => p.roles.includes("tts"));

function VoiceExtensionRow(props: {
  strip: AgentExtensionsStripProps;
  voice: ProjectAgentVoiceConfig;
  expanded: boolean;
  onToggleExpand: () => void;
  onUpdateVoice: (next: ProjectAgentVoiceConfig | null) => void;
  onWireVoice: () => void;
}) {
  const voiceReadiness = createMemo(() => {
    const req = requiredPackagesForVoice(props.voice);
    return evaluateMastraIntegrationStatus({
      installedPackages: props.strip.installedPackages,
      configuredEnvKeys: props.strip.configuredEnvKeys,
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
            onOpenSettings={props.strip.onOpenSettings}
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
            <For
              each={[
                {
                  mode: "realtime" as const,
                  label: () => t("desktop.agentsVoiceModeRealtime"),
                  patch: () => ({
                    mode: "realtime" as const,
                    provider: props.voice.provider || "google-gemini-live",
                    speaker: props.voice.speaker || "Puck",
                  }),
                },
                {
                  mode: "composite" as const,
                  label: () => t("desktop.agentsVoiceModeComposite"),
                  patch: () => ({
                    mode: "composite" as const,
                    inputProvider: props.voice.inputProvider || "deepgram",
                    outputProvider: props.voice.outputProvider || "elevenlabs",
                    speaker: props.voice.speaker || "Rachel",
                  }),
                },
              ]}
            >
              {(opt) => (
                <button
                  type="button"
                  data-active={props.voice.mode === opt.mode ? "true" : "false"}
                  class="cursor-pointer rounded-pill border border-line-subtle bg-window px-2.5 py-1 text-xs font-medium text-ink-muted transition-colors hover:text-ink data-[active=true]:border-line-accent data-[active=true]:bg-accent data-[active=true]:text-river-deep"
                  onClick={() => props.onUpdateVoice({ ...props.voice, ...opt.patch() })}
                >
                  {opt.label()}
                </button>
              )}
            </For>
          </div>

          <Show
            when={props.voice.mode === "realtime"}
            fallback={
              <div class="grid gap-2.5 sm:grid-cols-2">
                <VoiceSelectField
                  label={t("desktop.agentsVoiceSttProvider")}
                  value={props.voice.inputProvider ?? "deepgram"}
                  options={STT_PROVIDERS.map((p) => ({ value: p.id, label: p.label }))}
                  onChange={(next) => props.onUpdateVoice({ ...props.voice, inputProvider: next })}
                />
                <VoiceSelectField
                  label={t("desktop.agentsVoiceTtsProvider")}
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
              </div>
            }
          >
            <VoiceSelectField
              label={t("desktop.agentsVoiceProvider")}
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
            <VoiceSelectField
              label={t("desktop.agentsVoiceLanguage")}
              value={props.voice.language ?? "auto"}
              options={MASTRA_VOICE_LANGUAGES.map((l) => ({ value: l.value, label: l.label }))}
              onChange={(next) => props.onUpdateVoice({ ...props.voice, language: next })}
            />
          </div>
        </div>
      </Show>
    </div>
  );
}

function ExtensionItemRow(props: {
  icon: IconName;
  content: Element;
  action: Element;
  removeLabel: string;
  onRemove: () => void;
}) {
  return (
    <div class="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5">
      <div class="flex min-w-0 items-center gap-2 [&_svg]:size-3.5">
        <span class="text-ink-muted">
          <Icon name={props.icon} />
        </span>
        {props.content}
      </div>
      <div class="flex items-center gap-2">
        {props.action}
        <button
          type="button"
          class="cursor-pointer border-0 bg-transparent px-1 text-xs text-ink-faint hover:text-ink"
          aria-label={props.removeLabel}
          onClick={props.onRemove}
        >
          ×
        </button>
      </div>
    </div>
  );
}

function WireAiLink(props: { onClick: () => void }) {
  return (
    <button
      type="button"
      class="cursor-pointer border-0 bg-transparent text-[11px] font-medium text-river-deep hover:underline"
      onClick={props.onClick}
    >
      {t("desktop.agentsStatusInstallWithAi")} →
    </button>
  );
}

function RepoToggleChipList(props: {
  label: string;
  items: readonly { id: string; description?: string | undefined; path: string }[];
  activeIds: readonly string[];
  onToggle: (id: string) => void;
}) {
  return (
    <Show when={props.items.length > 0}>
      <div class="grid gap-1.5">
        <span class="text-[11px] font-medium text-ink-faint">{props.label}</span>
        <div class="flex flex-wrap gap-1.5">
          <For each={props.items}>
            {(item) => (
              <button
                type="button"
                data-active={props.activeIds.includes(item.id) ? "true" : "false"}
                title={item.description || item.path}
                class="inline-flex cursor-pointer items-center gap-1.5 rounded-pill border border-line-subtle bg-card px-2.5 py-1 text-xs font-medium text-ink-muted transition-colors hover:text-ink data-[active=true]:border-line-accent data-[active=true]:bg-accent data-[active=true]:text-river-deep [&_svg]:size-3"
                onClick={() => props.onToggle(item.id)}
              >
                <Icon name="check" />
                <span class="font-mono text-[11px]">{item.id}</span>
              </button>
            )}
          </For>
        </div>
      </div>
    </Show>
  );
}

function ChannelsSchedulesA2aRows(props: {
  strip: AgentExtensionsStripProps;
  addingSchedule: boolean;
  onCloseSchedule: () => void;
  patchCaps: (patch: Partial<ProjectAgentCapabilities>) => void;
  onWireWithAi: (
    kind: "channel" | "schedules" | "a2a",
    title: string,
    channelKind?: ProjectAgentChannelKind,
  ) => void;
}) {
  const s = () => props.strip;
  const [scheduleCron, setScheduleCron] = createSignal("0 9 * * 1-5");
  const [schedulePrompt, setSchedulePrompt] = createSignal("");
  const activeChannels = createMemo(() => s().capabilities.channels.filter((ch) => ch.enabled));

  function handleCommitSchedule() {
    const cron = scheduleCron().trim();
    const prompt = schedulePrompt().trim();
    if (!cron || !prompt) return;
    props.patchCaps({
      schedules: [
        ...s().capabilities.schedules,
        { id: crypto.randomUUID(), cron, prompt, enabled: true },
      ],
    });
    setSchedulePrompt("");
    props.onCloseSchedule();
  }

  return (
    <>
      <For each={activeChannels()}>
        {(ch) => {
          const meta = () => MASTRA_CHANNEL_CATALOG.find((item) => item.kind === ch.kind);
          const readiness = createMemo(() => {
            const m = meta();
            return evaluateMastraIntegrationStatus({
              installedPackages: s().installedPackages,
              configuredEnvKeys: s().configuredEnvKeys,
              requiredPackages: m ? [m.mastraPackage] : [],
              requiredEnvVars: m ? m.requiredEnvVars : [],
            });
          });
          return (
            <ExtensionItemRow
              icon="comment"
              removeLabel={`Remove ${ch.kind}`}
              onRemove={() =>
                props.patchCaps({
                  channels: s().capabilities.channels.filter((c) => c.kind !== ch.kind),
                })
              }
              content={
                <>
                  <span class="text-xs font-medium text-ink">{meta()?.label ?? ch.kind}</span>
                  <Show when={meta()?.description}>
                    {(desc) => <span class="truncate text-xs text-ink-faint">· {desc()}</span>}
                  </Show>
                </>
              }
              action={
                <ReadinessBadge
                  readiness={readiness()}
                  onInstallWithAi={() =>
                    props.onWireWithAi("channel", meta()?.label ?? ch.kind, ch.kind)
                  }
                  onOpenSettings={s().onOpenSettings}
                />
              }
            />
          );
        }}
      </For>

      <For each={s().capabilities.schedules}>
        {(sched) => (
          <ExtensionItemRow
            icon="history"
            removeLabel="Remove schedule"
            onRemove={() =>
              props.patchCaps({
                schedules: s().capabilities.schedules.filter((item) => item.id !== sched.id),
              })
            }
            content={
              <>
                <code class="rounded-xs bg-code px-1.5 py-0.5 font-mono text-[11px] text-ink">
                  {sched.cron}
                </code>
                <span class="truncate text-xs text-ink-muted">{sched.prompt}</span>
              </>
            }
            action={
              <WireAiLink
                onClick={() => props.onWireWithAi("schedules", t("desktop.agentsSchedulesTitle"))}
              />
            }
          />
        )}
      </For>

      <Show when={props.addingSchedule}>
        <div class="grid gap-2 px-3.5 py-3">
          <div class="grid gap-2 sm:grid-cols-[140px_minmax(0,1fr)_auto]">
            <Input
              class="h-8 font-mono text-xs"
              placeholder={t("desktop.agentsSchedulesCronPlaceholder")}
              value={scheduleCron()}
              onValueChange={setScheduleCron}
            />
            <Input
              class="h-8 text-xs"
              placeholder={t("desktop.agentsSchedulesPromptPlaceholder")}
              value={schedulePrompt()}
              onValueChange={setSchedulePrompt}
            />
            <div class="flex items-center gap-1">
              <button
                type="button"
                class="primary-button h-8 px-2.5 text-xs"
                disabled={!scheduleCron().trim() || !schedulePrompt().trim()}
                onClick={handleCommitSchedule}
              >
                {t("desktop.agentsAddIntegration")}
              </button>
              <button
                type="button"
                class="cursor-pointer border-0 bg-transparent px-1.5 text-xs text-ink-muted hover:text-ink"
                onClick={props.onCloseSchedule}
              >
                ×
              </button>
            </div>
          </div>
        </div>
      </Show>

      <Show when={s().capabilities.a2a.enabled}>
        <ExtensionItemRow
          icon="link"
          removeLabel="Disable A2A"
          onRemove={() => props.patchCaps({ a2a: { enabled: false } })}
          content={
            <>
              <span class="text-xs font-medium text-ink">{t("desktop.agentsA2aTitle")}</span>
              <span class="truncate text-xs text-ink-faint">· {t("desktop.agentsA2aHint")}</span>
            </>
          }
          action={
            <WireAiLink onClick={() => props.onWireWithAi("a2a", t("desktop.agentsA2aTitle"))} />
          }
        />
      </Show>
    </>
  );
}

function SafetyAndQualitySection(props: {
  strip: AgentExtensionsStripProps;
  patchCaps: (patch: Partial<ProjectAgentCapabilities>) => void;
  onWireGuardrails: () => void;
}) {
  const s = () => props.strip;
  const guardrails = () => s().capabilities.guardrails;
  const guardrailsReadiness = createMemo(() =>
    evaluateMastraIntegrationStatus({
      installedPackages: s().installedPackages,
      configuredEnvKeys: s().configuredEnvKeys,
      requiredPackages: ["@mastra/core"],
      requiredEnvVars: [],
    }),
  );

  const patchGuardrails = (patch: Partial<ProjectAgentCapabilities["guardrails"]>) =>
    props.patchCaps({ guardrails: { ...guardrails(), ...patch } });

  return (
    <section class="grid gap-3 border-t border-line-subtle pt-5">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="grid gap-0.5">
          <h2 class="m-0 text-xs font-semibold tracking-wide text-ink-soft uppercase">
            {t("desktop.agentsSafetyTitle")}
          </h2>
          <span class="text-xs text-ink-muted">{t("desktop.agentsSafetyHint")}</span>
        </div>
        <Show when={guardrails().pii.length > 0 || guardrails().promptInjection}>
          <ReadinessBadge
            readiness={guardrailsReadiness()}
            onInstallWithAi={props.onWireGuardrails}
            onOpenSettings={s().onOpenSettings}
          />
        </Show>
      </div>

      <RepoToggleChipList
        label={t("desktop.agentsSafetyProcessorsLabel")}
        items={s().repoProcessors}
        activeIds={guardrails().customProcessors}
        onToggle={(id) =>
          patchGuardrails({ customProcessors: toggleListItem(guardrails().customProcessors, id) })
        }
      />

      <div class="flex flex-wrap items-center gap-x-4 gap-y-2">
        <label class="inline-flex cursor-pointer items-center gap-2 text-xs text-ink-soft">
          <Checkbox
            checked={guardrails().promptInjection}
            onCheckedChange={(checked) => patchGuardrails({ promptInjection: Boolean(checked) })}
          />
          <span>{t("desktop.agentsSafetyPromptInjection")}</span>
        </label>

        <div class="flex flex-wrap items-center gap-1.5">
          <span class="text-[11px] text-ink-faint">{t("desktop.agentsSafetyPiiLabel")}:</span>
          <For each={MASTRA_GUARDRAIL_PII_OPTIONS}>
            {(opt) => (
              <button
                type="button"
                data-active={guardrails().pii.includes(opt.id) ? "true" : "false"}
                class="cursor-pointer rounded-pill border border-line-subtle bg-card px-2 py-0.5 text-[11px] font-medium text-ink-muted transition-colors hover:text-ink data-[active=true]:border-line-accent data-[active=true]:bg-accent data-[active=true]:text-river-deep"
                onClick={() =>
                  patchGuardrails({
                    pii: toggleListItem(guardrails().pii, opt.id as ProjectAgentPiiRule),
                  })
                }
              >
                {opt.label}
              </button>
            )}
          </For>
        </div>
      </div>

      <RepoToggleChipList
        label={t("desktop.agentsSafetyScorersLabel")}
        items={s().repoScorers}
        activeIds={s().capabilities.scorers}
        onToggle={(id) =>
          props.patchCaps({ scorers: toggleListItem(s().capabilities.scorers, id) })
        }
      />
    </section>
  );
}
