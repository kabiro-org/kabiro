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
import { Button } from "../../app/ui/button";
import { Checkbox } from "../../app/ui/checkbox";
import { Icon } from "../../app/ui/icon";
import { Input } from "../../app/ui/input";
import { ChoiceSelect } from "../../app/ui/select";
import { toggleListItem } from "./agent-detail-helpers";

export interface ActiveExtensionRowsProps {
  agentName: string;
  agentSlug: string;
  mastraRoot: string;
  capabilities: ProjectAgentCapabilities;
  installedPackages: readonly string[];
  configuredEnvKeys: readonly string[];
  repoProcessors: readonly RepoProcessorSummary[];
  repoScorers: readonly RepoScorerSummary[];
  voiceExpanded: boolean;
  onToggleVoiceExpand: () => void;
  addingSchedule: boolean;
  onCloseSchedule: () => void;
  guardrailsOpen: boolean;
  guardrailsExpanded: boolean;
  onToggleGuardrailsExpand: () => void;
  onCloseGuardrails: () => void;
  onChangeCapabilities: (next: ProjectAgentCapabilities) => void;
  onWireExtension: (input: { title: string; prompt: string }) => void;
  onOpenSettings?: (() => void) | undefined;
}

export function CapabilityRow(props: {
  kind: string;
  content: Element;
  action?: Element | undefined;
  removeLabel?: string | undefined;
  onRemove?: (() => void) | undefined;
}) {
  return (
    <div class="flex items-center justify-between gap-3 px-3.5 py-2.5">
      <div class="flex min-w-0 flex-1 items-center gap-3">
        <span class="w-20 flex-none text-[11px] font-medium text-ink-faint">{props.kind}</span>
        <div class="flex min-w-0 flex-1 items-center gap-2">{props.content}</div>
      </div>
      <div class="flex flex-none items-center gap-2 whitespace-nowrap">
        {props.action}
        <Show when={props.onRemove}>
          {(remove) => (
            <Button
              variant="icon"
              size="xs"
              aria-label={props.removeLabel ?? "Remove"}
              onClick={() => remove()()}
            >
              <Icon name="close" />
            </Button>
          )}
        </Show>
      </div>
    </div>
  );
}

export function ReadinessBadge(props: {
  readiness: MastraIntegrationReadiness;
  onInstallWithAi: () => void;
  onOpenSettings?: (() => void) | undefined;
}) {
  return (
    <Show when={props.readiness.status !== "ready"}>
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
        <Button
          variant="link"
          size="xs"
          class="text-[11px] text-ink-muted hover:text-ink"
          title={props.readiness.missingPackages.join(", ")}
          onClick={props.onInstallWithAi}
        >
          <span class="size-1.5 rounded-full bg-[var(--color-warning)]" />
          <span>{t("desktop.agentsStatusNeedsSync")}</span>
        </Button>
      </Show>
    </Show>
  );
}

function WireAiLink(props: { onClick: () => void }) {
  return (
    <Button
      variant="link"
      size="xs"
      class="text-[11px] text-ink-muted hover:text-ink"
      onClick={props.onClick}
    >
      <span class="size-1.5 rounded-full bg-[var(--color-warning)]" />
      <span>{t("desktop.agentsStatusNeedsSync")}</span>
    </Button>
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

function VoiceCapabilityRow(props: {
  ext: ActiveExtensionRowsProps;
  voice: ProjectAgentVoiceConfig;
  onUpdateVoice: (next: ProjectAgentVoiceConfig | null) => void;
  onWireVoice: () => void;
}) {
  const voiceReadiness = createMemo(() => {
    const req = requiredPackagesForVoice(props.voice);
    return evaluateMastraIntegrationStatus({
      installedPackages: props.ext.installedPackages,
      configuredEnvKeys: props.ext.configuredEnvKeys,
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
    <div class="grid gap-3 px-3.5 py-2.5">
      <div class="flex items-center justify-between gap-3">
        <button
          type="button"
          class="flex min-w-0 flex-1 cursor-pointer items-center gap-3 border-0 bg-transparent p-0 text-left"
          aria-expanded={props.ext.voiceExpanded ? "true" : "false"}
          onClick={props.ext.onToggleVoiceExpand}
        >
          <span class="w-20 flex-none text-[11px] font-medium text-ink-faint">
            {props.ext.voiceExpanded ? "▾" : "▸"} {t("desktop.agentsVoiceTitle")}
          </span>
          <span class="truncate text-xs font-medium text-ink">{voiceSummaryText()}</span>
        </button>
        <div class="flex flex-none items-center gap-2 whitespace-nowrap">
          <ReadinessBadge
            readiness={voiceReadiness()}
            onInstallWithAi={props.onWireVoice}
            onOpenSettings={props.ext.onOpenSettings}
          />
          <Button
            variant="icon"
            size="xs"
            aria-label="Remove voice"
            onClick={() => props.onUpdateVoice(null)}
          >
            <Icon name="close" />
          </Button>
        </div>
      </div>

      <Show when={props.ext.voiceExpanded}>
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
            {(item) => {
              const active = () => props.activeIds.includes(item.id);
              return (
                <button
                  type="button"
                  data-active={active() ? "true" : "false"}
                  title={item.description || item.path}
                  class="inline-flex cursor-pointer items-center gap-1.5 rounded-pill border border-line-subtle bg-card px-2.5 py-1 text-xs font-medium text-ink-muted transition-colors hover:text-ink data-[active=true]:border-line-accent data-[active=true]:bg-accent data-[active=true]:text-river-deep [&_svg]:size-3"
                  onClick={() => props.onToggle(item.id)}
                >
                  <Show when={active()}>
                    <Icon name="check" />
                  </Show>
                  <span class="font-mono text-[11px]">{item.id}</span>
                </button>
              );
            }}
          </For>
        </div>
      </div>
    </Show>
  );
}

function GuardrailsCapabilityRow(props: {
  ext: ActiveExtensionRowsProps;
  patchCaps: (patch: Partial<ProjectAgentCapabilities>) => void;
  onWireGuardrails: () => void;
}) {
  const s = () => props.ext;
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

  const summaryText = createMemo(() => {
    const parts: string[] = [];
    if (guardrails().promptInjection) parts.push(t("desktop.agentsSafetyPromptInjection"));
    if (guardrails().pii.length > 0) parts.push(`PII (${guardrails().pii.length})`);
    if (guardrails().customProcessors.length > 0) {
      parts.push(...guardrails().customProcessors);
    }
    if (s().capabilities.scorers.length > 0) {
      parts.push(...s().capabilities.scorers);
    }
    return parts.length > 0 ? parts.join(" · ") : t("desktop.agentsCapGuardrailsNone");
  });

  function clearGuardrails() {
    props.patchCaps({
      guardrails: { promptInjection: false, pii: [], customProcessors: [] },
      scorers: [],
    });
    s().onCloseGuardrails();
  }

  return (
    <div class="grid gap-3 px-3.5 py-2.5">
      <div class="flex items-center justify-between gap-3">
        <button
          type="button"
          class="flex min-w-0 flex-1 cursor-pointer items-center gap-3 border-0 bg-transparent p-0 text-left"
          aria-expanded={s().guardrailsExpanded ? "true" : "false"}
          onClick={s().onToggleGuardrailsExpand}
        >
          <span class="w-20 flex-none text-[11px] font-medium text-ink-faint">
            {s().guardrailsExpanded ? "▾" : "▸"} {t("desktop.agentsCapKindGuardrails")}
          </span>
          <span class="truncate text-xs font-medium text-ink">{summaryText()}</span>
        </button>
        <div class="flex flex-none items-center gap-2 whitespace-nowrap">
          <Show when={guardrails().pii.length > 0 || guardrails().promptInjection}>
            <ReadinessBadge
              readiness={guardrailsReadiness()}
              onInstallWithAi={props.onWireGuardrails}
              onOpenSettings={s().onOpenSettings}
            />
          </Show>
          <Button variant="icon" size="xs" aria-label="Remove guardrails" onClick={clearGuardrails}>
            <Icon name="close" />
          </Button>
        </div>
      </div>

      <Show when={s().guardrailsExpanded}>
        <div class="grid gap-3 border-t border-line-subtle pt-3">
          <div class="flex flex-wrap items-center gap-x-4 gap-y-2">
            <label class="inline-flex cursor-pointer items-center gap-2 text-xs text-ink-soft">
              <Checkbox
                checked={guardrails().promptInjection}
                onCheckedChange={(checked) =>
                  patchGuardrails({ promptInjection: Boolean(checked) })
                }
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
            label={t("desktop.agentsSafetyProcessorsLabel")}
            items={s().repoProcessors}
            activeIds={guardrails().customProcessors}
            onToggle={(id) =>
              patchGuardrails({
                customProcessors: toggleListItem(guardrails().customProcessors, id),
              })
            }
          />

          <RepoToggleChipList
            label={t("desktop.agentsSafetyScorersLabel")}
            items={s().repoScorers}
            activeIds={s().capabilities.scorers}
            onToggle={(id) =>
              props.patchCaps({ scorers: toggleListItem(s().capabilities.scorers, id) })
            }
          />
        </div>
      </Show>
    </div>
  );
}

export function ActiveExtensionRows(props: ActiveExtensionRowsProps) {
  const [scheduleCron, setScheduleCron] = createSignal("0 9 * * 1-5");
  const [schedulePrompt, setSchedulePrompt] = createSignal("");

  const voiceConfig = () => props.capabilities.voice;
  const voiceEnabled = () => Boolean(voiceConfig() && voiceConfig()?.mode !== "off");
  const activeChannels = createMemo(() => props.capabilities.channels.filter((ch) => ch.enabled));

  function patchCaps(patch: Partial<ProjectAgentCapabilities>) {
    props.onChangeCapabilities({ ...props.capabilities, ...patch });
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

  function handleCommitSchedule() {
    const cron = scheduleCron().trim();
    const prompt = schedulePrompt().trim();
    if (!cron || !prompt) return;
    patchCaps({
      schedules: [
        ...props.capabilities.schedules,
        { id: crypto.randomUUID(), cron, prompt, enabled: true },
      ],
    });
    setSchedulePrompt("");
    props.onCloseSchedule();
  }

  return (
    <>
      <Show when={voiceEnabled() && voiceConfig()}>
        {(vc) => (
          <VoiceCapabilityRow
            ext={props}
            voice={vc()}
            onUpdateVoice={(next) => patchCaps({ voice: next })}
            onWireVoice={() => wireWithAi("voice", t("desktop.agentsVoiceTitle"))}
          />
        )}
      </Show>

      <For each={activeChannels()}>
        {(ch) => {
          const meta = () => MASTRA_CHANNEL_CATALOG.find((item) => item.kind === ch.kind);
          const readiness = createMemo(() => {
            const m = meta();
            return evaluateMastraIntegrationStatus({
              installedPackages: props.installedPackages,
              configuredEnvKeys: props.configuredEnvKeys,
              requiredPackages: m ? [m.mastraPackage] : [],
              requiredEnvVars: m ? m.requiredEnvVars : [],
            });
          });
          return (
            <CapabilityRow
              kind={t("desktop.agentsCapKindChannel")}
              removeLabel={`Remove ${ch.kind}`}
              onRemove={() =>
                patchCaps({
                  channels: props.capabilities.channels.filter((c) => c.kind !== ch.kind),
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
                  onInstallWithAi={() => wireWithAi("channel", meta()?.label ?? ch.kind, ch.kind)}
                  onOpenSettings={props.onOpenSettings}
                />
              }
            />
          );
        }}
      </For>

      <For each={props.capabilities.schedules}>
        {(sched) => (
          <CapabilityRow
            kind={t("desktop.agentsCapKindSchedule")}
            removeLabel="Remove schedule"
            onRemove={() =>
              patchCaps({
                schedules: props.capabilities.schedules.filter((item) => item.id !== sched.id),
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
                onClick={() => wireWithAi("schedules", t("desktop.agentsSchedulesTitle"))}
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
              <Button
                variant="primary"
                size="sm"
                disabled={!scheduleCron().trim() || !schedulePrompt().trim()}
                onClick={handleCommitSchedule}
              >
                {t("desktop.agentsAddIntegration")}
              </Button>
              <Button
                variant="icon"
                size="xs"
                aria-label="Cancel schedule"
                onClick={props.onCloseSchedule}
              >
                <Icon name="close" />
              </Button>
            </div>
          </div>
        </div>
      </Show>

      <Show when={props.capabilities.a2a.enabled}>
        <CapabilityRow
          kind={t("desktop.agentsCapKindA2a")}
          removeLabel="Disable A2A"
          onRemove={() => patchCaps({ a2a: { enabled: false } })}
          content={
            <>
              <span class="text-xs font-medium text-ink">{t("desktop.agentsA2aTitle")}</span>
              <span class="truncate text-xs text-ink-faint">· {t("desktop.agentsA2aHint")}</span>
            </>
          }
          action={<WireAiLink onClick={() => wireWithAi("a2a", t("desktop.agentsA2aTitle"))} />}
        />
      </Show>

      <Show when={props.guardrailsOpen}>
        <GuardrailsCapabilityRow
          ext={props}
          patchCaps={patchCaps}
          onWireGuardrails={() => wireWithAi("guardrails", t("desktop.agentsSafetyTitle"))}
        />
      </Show>
    </>
  );
}
