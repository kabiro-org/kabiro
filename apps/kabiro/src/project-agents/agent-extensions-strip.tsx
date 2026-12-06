import { createMemo, createSignal, For, Show } from "solid-js";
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
} from "#domain/project/agents";
import { t } from "../i18n/client";
import { Icon } from "../icon";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "../ui/menu";
import { ChoiceSelect } from "../ui/select";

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

export function AgentExtensionsStrip(props: {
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
}) {
  const [voiceExpanded, setVoiceExpanded] = createSignal(false);
  const [scheduleCron, setScheduleCron] = createSignal("0 9 * * 1-5");
  const [schedulePrompt, setSchedulePrompt] = createSignal("");
  const [addingSchedule, setAddingSchedule] = createSignal(false);

  const realtimeProviders = MASTRA_VOICE_PROVIDERS.filter((p) => p.roles.includes("realtime"));
  const sttProviders = MASTRA_VOICE_PROVIDERS.filter((p) => p.roles.includes("stt"));
  const ttsProviders = MASTRA_VOICE_PROVIDERS.filter((p) => p.roles.includes("tts"));

  const voiceConfig = () => props.capabilities.voice;
  const voiceEnabled = () => Boolean(voiceConfig() && voiceConfig()?.mode !== "off");

  const voiceReadiness = createMemo(() => {
    const req = requiredPackagesForVoice(voiceConfig());
    return evaluateMastraIntegrationStatus({
      installedPackages: props.installedPackages,
      configuredEnvKeys: props.configuredEnvKeys,
      requiredPackages: req.packages,
      requiredEnvVars: req.envVars,
    });
  });

  const activeChannels = createMemo(() => props.capabilities.channels.filter((ch) => ch.enabled));

  const availableChannelsToAdd = createMemo(() =>
    MASTRA_CHANNEL_CATALOG.filter(
      (opt) => !props.capabilities.channels.some((c) => c.kind === opt.kind && c.enabled),
    ),
  );

  function updateVoice(next: ProjectAgentVoiceConfig | null) {
    props.onChangeCapabilities({
      ...props.capabilities,
      voice: next,
    });
  }

  function enableVoice(mode: "realtime" | "composite") {
    const next: ProjectAgentVoiceConfig =
      mode === "realtime"
        ? {
            mode: "realtime",
            provider: "google-gemini-live",
            speaker: "Puck",
            language: "de-DE",
          }
        : {
            mode: "composite",
            inputProvider: "deepgram",
            outputProvider: "elevenlabs",
            speaker: "Rachel",
            language: "de-DE",
          };
    updateVoice(next);
    setVoiceExpanded(true);
  }

  function addOrEnableChannel(kind: ProjectAgentChannelKind) {
    const exists = props.capabilities.channels.some((c) => c.kind === kind);
    const channels = exists
      ? props.capabilities.channels.map((c) => (c.kind === kind ? { ...c, enabled: true } : c))
      : [...props.capabilities.channels, { kind, enabled: true }];
    props.onChangeCapabilities({ ...props.capabilities, channels });
  }

  function removeChannel(kind: ProjectAgentChannelKind) {
    const channels = props.capabilities.channels.filter((c) => c.kind !== kind);
    props.onChangeCapabilities({ ...props.capabilities, channels });
  }

  function togglePiiRule(rule: ProjectAgentPiiRule) {
    const current = props.capabilities.guardrails.pii;
    const next = current.includes(rule)
      ? current.filter((item) => item !== rule)
      : [...current, rule];
    props.onChangeCapabilities({
      ...props.capabilities,
      guardrails: { ...props.capabilities.guardrails, pii: next },
    });
  }

  function toggleProcessor(processorId: string) {
    const current = props.capabilities.guardrails.customProcessors;
    const next = current.includes(processorId)
      ? current.filter((id) => id !== processorId)
      : [...current, processorId];
    props.onChangeCapabilities({
      ...props.capabilities,
      guardrails: { ...props.capabilities.guardrails, customProcessors: next },
    });
  }

  function toggleScorer(scorerId: string) {
    const current = props.capabilities.scorers;
    const next = current.includes(scorerId)
      ? current.filter((id) => id !== scorerId)
      : [...current, scorerId];
    props.onChangeCapabilities({ ...props.capabilities, scorers: next });
  }

  function commitSchedule() {
    const cron = scheduleCron().trim();
    const prompt = schedulePrompt().trim();
    if (!cron || !prompt) return;
    props.onChangeCapabilities({
      ...props.capabilities,
      schedules: [
        ...props.capabilities.schedules,
        { id: crypto.randomUUID(), cron, prompt, enabled: true },
      ],
    });
    setSchedulePrompt("");
    setAddingSchedule(false);
  }

  function removeSchedule(id: string) {
    props.onChangeCapabilities({
      ...props.capabilities,
      schedules: props.capabilities.schedules.filter((s) => s.id !== id),
    });
  }

  function toggleA2a(enabled: boolean) {
    props.onChangeCapabilities({ ...props.capabilities, a2a: { enabled } });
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

  const voiceSummaryText = createMemo(() => {
    const v = voiceConfig();
    if (!v || v.mode === "off") return "";
    if (v.mode === "realtime") {
      const p = realtimeProviders.find((item) => item.id === (v.provider ?? "google-gemini-live"));
      return [t("desktop.agentsVoiceModeRealtime"), p?.label ?? v.provider, v.speaker, v.language]
        .filter(Boolean)
        .join(" · ");
    }
    const stt = sttProviders.find((item) => item.id === (v.inputProvider ?? "deepgram"));
    const tts = ttsProviders.find((item) => item.id === (v.outputProvider ?? "elevenlabs"));
    return [
      `${stt?.label ?? v.inputProvider} → ${tts?.label ?? v.outputProvider}`,
      v.speaker,
      v.language,
    ]
      .filter(Boolean)
      .join(" · ");
  });

  const guardrailsReadiness = createMemo(() =>
    evaluateMastraIntegrationStatus({
      installedPackages: props.installedPackages,
      configuredEnvKeys: props.configuredEnvKeys,
      requiredPackages: ["@mastra/core"],
      requiredEnvVars: [],
    }),
  );

  return (
    <div class="grid gap-6">
      {/* VOICE & CHANNELS (Linear active rows + single + Add menu) */}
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
                <MenuItem value="a2a" onSelect={() => toggleA2a(true)}>
                  <Icon name="link" />
                  <span>{t("desktop.agentsA2aTitle")}</span>
                </MenuItem>
              </Show>
            </MenuContent>
          </Menu>
        </div>

        {/* Active Integrations Hairline List */}
        <Show
          when={
            voiceEnabled() ||
            activeChannels().length > 0 ||
            props.capabilities.schedules.length > 0 ||
            addingSchedule() ||
            props.capabilities.a2a.enabled
          }
          fallback={
            <div class="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                class="inline-flex cursor-pointer items-center gap-1.5 rounded-pill border border-line-subtle bg-card px-2.5 py-1 text-xs font-medium text-ink-soft transition-colors hover:border-line-accent hover:text-river-deep [&_svg]:size-3.5"
                onClick={() => enableVoice("realtime")}
              >
                <Icon name="mic" />
                <span>{t("desktop.agentsVoiceModeRealtime")}</span>
                <span class="font-mono text-[10px] text-ink-faint">+</span>
              </button>
              <For each={MASTRA_CHANNEL_CATALOG.filter((c) => c.kind !== "web").slice(0, 3)}>
                {(ch) => (
                  <button
                    type="button"
                    class="inline-flex cursor-pointer items-center gap-1.5 rounded-pill border border-line-subtle bg-card px-2.5 py-1 text-xs font-medium text-ink-soft transition-colors hover:border-line-accent hover:text-river-deep [&_svg]:size-3.5"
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
            {/* Voice Row */}
            <Show when={voiceEnabled() && voiceConfig()}>
              {(vc) => (
                <div class="grid gap-3 px-3.5 py-3">
                  <div class="flex flex-wrap items-center justify-between gap-2">
                    <button
                      type="button"
                      class="flex min-w-0 cursor-pointer items-center gap-2 border-0 bg-transparent p-0 text-left [&_svg]:size-3.5"
                      onClick={() => setVoiceExpanded((v) => !v)}
                    >
                      <span class="text-river-deep">
                        <Icon name="mic" />
                      </span>
                      <span class="text-xs font-semibold text-ink">
                        {t("desktop.agentsVoiceTitle")}
                      </span>
                      <span class="truncate text-xs text-ink-muted">{voiceSummaryText()}</span>
                    </button>
                    <div class="flex items-center gap-2">
                      <ReadinessBadge
                        readiness={voiceReadiness()}
                        onInstallWithAi={() => wireWithAi("voice", t("desktop.agentsVoiceTitle"))}
                        onOpenSettings={props.onOpenSettings}
                      />
                      <button
                        type="button"
                        class="cursor-pointer border-0 bg-transparent px-1 text-xs text-ink-faint hover:text-ink"
                        aria-label="Remove voice"
                        onClick={() => {
                          setVoiceExpanded(false);
                          updateVoice(null);
                        }}
                      >
                        ×
                      </button>
                    </div>
                  </div>

                  <Show when={voiceExpanded()}>
                    <div class="grid gap-3 border-t border-line-subtle pt-3">
                      <div class="flex flex-wrap gap-1.5">
                        <button
                          type="button"
                          data-active={vc().mode === "realtime" ? "true" : "false"}
                          class="cursor-pointer rounded-pill border border-line-subtle bg-window px-2.5 py-1 text-xs font-medium text-ink-muted transition-colors hover:text-ink data-[active=true]:border-line-accent data-[active=true]:bg-accent data-[active=true]:text-river-deep"
                          onClick={() =>
                            updateVoice({
                              ...vc(),
                              mode: "realtime",
                              provider: vc().provider || "google-gemini-live",
                              speaker: vc().speaker || "Puck",
                            })
                          }
                        >
                          {t("desktop.agentsVoiceModeRealtime")}
                        </button>
                        <button
                          type="button"
                          data-active={vc().mode === "composite" ? "true" : "false"}
                          class="cursor-pointer rounded-pill border border-line-subtle bg-window px-2.5 py-1 text-xs font-medium text-ink-muted transition-colors hover:text-ink data-[active=true]:border-line-accent data-[active=true]:bg-accent data-[active=true]:text-river-deep"
                          onClick={() =>
                            updateVoice({
                              ...vc(),
                              mode: "composite",
                              inputProvider: vc().inputProvider || "deepgram",
                              outputProvider: vc().outputProvider || "elevenlabs",
                              speaker: vc().speaker || "Rachel",
                            })
                          }
                        >
                          {t("desktop.agentsVoiceModeComposite")}
                        </button>
                      </div>

                      <Show
                        when={vc().mode === "realtime"}
                        fallback={
                          <div class="grid gap-2.5 sm:grid-cols-2">
                            <label class="grid gap-1">
                              <span class="text-[11px] font-medium text-ink-muted">
                                {t("desktop.agentsVoiceSttProvider")}
                              </span>
                              <ChoiceSelect
                                aria-label={t("desktop.agentsVoiceSttProvider")}
                                class="w-full text-xs"
                                value={vc().inputProvider ?? "deepgram"}
                                options={sttProviders.map((p) => ({
                                  value: p.id,
                                  label: p.label,
                                }))}
                                onChange={(next) => updateVoice({ ...vc(), inputProvider: next })}
                              />
                            </label>
                            <label class="grid gap-1">
                              <span class="text-[11px] font-medium text-ink-muted">
                                {t("desktop.agentsVoiceTtsProvider")}
                              </span>
                              <ChoiceSelect
                                aria-label={t("desktop.agentsVoiceTtsProvider")}
                                class="w-full text-xs"
                                value={vc().outputProvider ?? "elevenlabs"}
                                options={ttsProviders.map((p) => ({
                                  value: p.id,
                                  label: p.label,
                                }))}
                                onChange={(next) => {
                                  const meta = ttsProviders.find((p) => p.id === next);
                                  updateVoice({
                                    ...vc(),
                                    outputProvider: next,
                                    speaker: meta?.defaultSpeaker ?? vc().speaker,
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
                            value={vc().provider ?? "google-gemini-live"}
                            options={realtimeProviders.map((p) => ({
                              value: p.id,
                              label: p.label,
                            }))}
                            onChange={(next) => {
                              const meta = realtimeProviders.find((p) => p.id === next);
                              updateVoice({
                                ...vc(),
                                provider: next,
                                speaker: meta?.defaultSpeaker ?? vc().speaker,
                                model: meta?.defaultModel ?? vc().model,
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
                            value={vc().speaker ?? ""}
                            placeholder="Puck / alloy / Rachel"
                            onValueChange={(val) => updateVoice({ ...vc(), speaker: val })}
                          />
                        </label>
                        <label class="grid gap-1">
                          <span class="text-[11px] font-medium text-ink-muted">
                            {t("desktop.agentsVoiceLanguage")}
                          </span>
                          <ChoiceSelect
                            aria-label={t("desktop.agentsVoiceLanguage")}
                            class="w-full text-xs"
                            value={vc().language ?? "auto"}
                            options={MASTRA_VOICE_LANGUAGES.map((l) => ({
                              value: l.value,
                              label: l.label,
                            }))}
                            onChange={(next) => updateVoice({ ...vc(), language: next })}
                          />
                        </label>
                      </div>
                    </div>
                  </Show>
                </div>
              )}
            </Show>

            {/* Channel Rows */}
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
                  <div class="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5">
                    <div class="flex min-w-0 items-center gap-2 [&_svg]:size-3.5">
                      <span class="text-ink-muted">
                        <Icon name="comment" />
                      </span>
                      <span class="text-xs font-medium text-ink">{meta()?.label ?? ch.kind}</span>
                      <Show when={meta()?.description}>
                        {(desc) => <span class="truncate text-xs text-ink-faint">· {desc()}</span>}
                      </Show>
                    </div>
                    <div class="flex items-center gap-2">
                      <ReadinessBadge
                        readiness={readiness()}
                        onInstallWithAi={() =>
                          wireWithAi("channel", meta()?.label ?? ch.kind, ch.kind)
                        }
                        onOpenSettings={props.onOpenSettings}
                      />
                      <button
                        type="button"
                        class="cursor-pointer border-0 bg-transparent px-1 text-xs text-ink-faint hover:text-ink"
                        aria-label={`Remove ${ch.kind}`}
                        onClick={() => removeChannel(ch.kind)}
                      >
                        ×
                      </button>
                    </div>
                  </div>
                );
              }}
            </For>

            {/* Schedule Rows */}
            <For each={props.capabilities.schedules}>
              {(sched) => (
                <div class="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5">
                  <div class="flex min-w-0 items-center gap-2 [&_svg]:size-3.5">
                    <span class="text-ink-muted">
                      <Icon name="history" />
                    </span>
                    <code class="rounded-xs bg-code px-1.5 py-0.5 font-mono text-[11px] text-ink">
                      {sched.cron}
                    </code>
                    <span class="truncate text-xs text-ink-muted">{sched.prompt}</span>
                  </div>
                  <div class="flex items-center gap-2">
                    <button
                      type="button"
                      class="cursor-pointer border-0 bg-transparent text-[11px] font-medium text-river-deep hover:underline"
                      onClick={() => wireWithAi("schedules", t("desktop.agentsSchedulesTitle"))}
                    >
                      {t("desktop.agentsStatusInstallWithAi")} →
                    </button>
                    <button
                      type="button"
                      class="cursor-pointer border-0 bg-transparent px-1 text-xs text-ink-faint hover:text-ink"
                      aria-label="Remove schedule"
                      onClick={() => removeSchedule(sched.id)}
                    >
                      ×
                    </button>
                  </div>
                </div>
              )}
            </For>

            <Show when={addingSchedule()}>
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
                      onClick={commitSchedule}
                    >
                      {t("desktop.agentsAddIntegration")}
                    </button>
                    <button
                      type="button"
                      class="cursor-pointer border-0 bg-transparent px-1.5 text-xs text-ink-muted hover:text-ink"
                      onClick={() => setAddingSchedule(false)}
                    >
                      ×
                    </button>
                  </div>
                </div>
              </div>
            </Show>

            {/* A2A Row */}
            <Show when={props.capabilities.a2a.enabled}>
              <div class="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5">
                <div class="flex min-w-0 items-center gap-2 [&_svg]:size-3.5">
                  <span class="text-ink-muted">
                    <Icon name="link" />
                  </span>
                  <span class="text-xs font-medium text-ink">{t("desktop.agentsA2aTitle")}</span>
                  <span class="truncate text-xs text-ink-faint">
                    · {t("desktop.agentsA2aHint")}
                  </span>
                </div>
                <div class="flex items-center gap-2">
                  <button
                    type="button"
                    class="cursor-pointer border-0 bg-transparent text-[11px] font-medium text-river-deep hover:underline"
                    onClick={() => wireWithAi("a2a", t("desktop.agentsA2aTitle"))}
                  >
                    {t("desktop.agentsStatusInstallWithAi")} →
                  </button>
                  <button
                    type="button"
                    class="cursor-pointer border-0 bg-transparent px-1 text-xs text-ink-faint hover:text-ink"
                    aria-label="Disable A2A"
                    onClick={() => toggleA2a(false)}
                  >
                    ×
                  </button>
                </div>
              </div>
            </Show>
          </div>
        </Show>
      </section>

      {/* SAFETY & QUALITY (Mastra Processors & Scorers) */}
      <section class="grid gap-3 border-t border-line-subtle pt-5">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div class="grid gap-0.5">
            <h2 class="m-0 text-xs font-semibold tracking-wide text-ink-soft uppercase">
              {t("desktop.agentsSafetyTitle")}
            </h2>
            <span class="text-xs text-ink-muted">{t("desktop.agentsSafetyHint")}</span>
          </div>
          <Show
            when={
              props.capabilities.guardrails.pii.length > 0 ||
              props.capabilities.guardrails.promptInjection
            }
          >
            <ReadinessBadge
              readiness={guardrailsReadiness()}
              onInstallWithAi={() => wireWithAi("guardrails", t("desktop.agentsSafetyTitle"))}
              onOpenSettings={props.onOpenSettings}
            />
          </Show>
        </div>

        {/* Discovered Repo Guardrail Processors */}
        <Show when={props.repoProcessors.length > 0}>
          <div class="grid gap-1.5">
            <span class="text-[11px] font-medium text-ink-faint">
              {t("desktop.agentsSafetyProcessorsLabel")}
            </span>
            <div class="flex flex-wrap gap-1.5">
              <For each={props.repoProcessors}>
                {(proc) => {
                  const active = () =>
                    props.capabilities.guardrails.customProcessors.includes(proc.id);
                  return (
                    <button
                      type="button"
                      data-active={active() ? "true" : "false"}
                      title={proc.description || proc.path}
                      class="inline-flex cursor-pointer items-center gap-1.5 rounded-pill border border-line-subtle bg-card px-2.5 py-1 text-xs font-medium text-ink-muted transition-colors hover:text-ink data-[active=true]:border-line-accent data-[active=true]:bg-accent data-[active=true]:text-river-deep [&_svg]:size-3"
                      onClick={() => toggleProcessor(proc.id)}
                    >
                      <Icon name="check" />
                      <span class="font-mono text-[11px]">{proc.id}</span>
                    </button>
                  );
                }}
              </For>
            </div>
          </div>
        </Show>

        {/* Built-in Guardrail Rules */}
        <div class="flex flex-wrap items-center gap-x-4 gap-y-2">
          <label class="inline-flex cursor-pointer items-center gap-2 text-xs text-ink-soft">
            <Checkbox
              checked={props.capabilities.guardrails.promptInjection}
              onCheckedChange={(checked) =>
                props.onChangeCapabilities({
                  ...props.capabilities,
                  guardrails: {
                    ...props.capabilities.guardrails,
                    promptInjection: Boolean(checked),
                  },
                })
              }
            />
            <span>{t("desktop.agentsSafetyPromptInjection")}</span>
          </label>

          <div class="flex flex-wrap items-center gap-1.5">
            <span class="text-[11px] text-ink-faint">{t("desktop.agentsSafetyPiiLabel")}:</span>
            <For each={MASTRA_GUARDRAIL_PII_OPTIONS}>
              {(opt) => {
                const active = () => props.capabilities.guardrails.pii.includes(opt.id);
                return (
                  <button
                    type="button"
                    data-active={active() ? "true" : "false"}
                    class="cursor-pointer rounded-pill border border-line-subtle bg-card px-2 py-0.5 text-[11px] font-medium text-ink-muted transition-colors hover:text-ink data-[active=true]:border-line-accent data-[active=true]:bg-accent data-[active=true]:text-river-deep"
                    onClick={() => togglePiiRule(opt.id)}
                  >
                    {opt.label}
                  </button>
                );
              }}
            </For>
          </div>
        </div>

        {/* Discovered Repo Evaluation Scorers */}
        <Show when={props.repoScorers.length > 0}>
          <div class="grid gap-1.5">
            <span class="text-[11px] font-medium text-ink-faint">
              {t("desktop.agentsSafetyScorersLabel")}
            </span>
            <div class="flex flex-wrap gap-1.5">
              <For each={props.repoScorers}>
                {(scorer) => {
                  const active = () => props.capabilities.scorers.includes(scorer.id);
                  return (
                    <button
                      type="button"
                      data-active={active() ? "true" : "false"}
                      title={scorer.description || scorer.path}
                      class="inline-flex cursor-pointer items-center gap-1.5 rounded-pill border border-line-subtle bg-card px-2.5 py-1 text-xs font-medium text-ink-muted transition-colors hover:text-ink data-[active=true]:border-line-accent data-[active=true]:bg-accent data-[active=true]:text-river-deep [&_svg]:size-3"
                      onClick={() => toggleScorer(scorer.id)}
                    >
                      <Icon name="check" />
                      <span class="font-mono text-[11px]">{scorer.id}</span>
                    </button>
                  );
                }}
              </For>
            </div>
          </div>
        </Show>
      </section>
    </div>
  );
}
