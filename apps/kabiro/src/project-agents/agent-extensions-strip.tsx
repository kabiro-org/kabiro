import { createMemo, createSignal, For, Show } from "solid-js";
import {
  buildMastraWiringPrompt,
  MASTRA_CHANNEL_CATALOG,
  type ProjectAgentCapabilities,
  type ProjectAgentChannelKind,
  type ProjectAgentVoiceConfig,
  type RepoProcessorSummary,
  type RepoScorerSummary,
} from "#domain/project/agents";
import { t } from "../i18n/client";
import { Icon } from "../icon";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "../ui/menu";
import { ChannelsSchedulesA2aRows, SafetyAndQualitySection } from "./agent-extensions-sections";
import { VoiceExtensionRow } from "./agent-extensions-voice";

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
  const [addingSchedule, setAddingSchedule] = createSignal(false);

  const voiceConfig = () => props.capabilities.voice;
  const voiceEnabled = () => Boolean(voiceConfig() && voiceConfig()?.mode !== "off");
  const activeChannels = createMemo(() => props.capabilities.channels.filter((ch) => ch.enabled));
  const availableChannelsToAdd = createMemo(() =>
    MASTRA_CHANNEL_CATALOG.filter(
      (opt) => !props.capabilities.channels.some((c) => c.kind === opt.kind && c.enabled),
    ),
  );

  function updateVoice(next: ProjectAgentVoiceConfig | null) {
    if (next === null) setVoiceExpanded(false);
    props.onChangeCapabilities({ ...props.capabilities, voice: next });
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
    props.onChangeCapabilities({
      ...props.capabilities,
      channels: props.capabilities.channels.filter((c) => c.kind !== kind),
    });
  }

  function commitSchedule(cron: string, prompt: string) {
    props.onChangeCapabilities({
      ...props.capabilities,
      schedules: [
        ...props.capabilities.schedules,
        { id: crypto.randomUUID(), cron, prompt, enabled: true },
      ],
    });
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
                <MenuItem value="a2a" onSelect={() => toggleA2a(true)}>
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
            <Show when={voiceEnabled() && voiceConfig()}>
              {(vc) => (
                <VoiceExtensionRow
                  voice={vc()}
                  expanded={voiceExpanded()}
                  installedPackages={props.installedPackages}
                  configuredEnvKeys={props.configuredEnvKeys}
                  onToggleExpand={() => setVoiceExpanded((v) => !v)}
                  onUpdateVoice={updateVoice}
                  onWireVoice={() => wireWithAi("voice", t("desktop.agentsVoiceTitle"))}
                  onOpenSettings={props.onOpenSettings}
                />
              )}
            </Show>

            <ChannelsSchedulesA2aRows
              capabilities={props.capabilities}
              installedPackages={props.installedPackages}
              configuredEnvKeys={props.configuredEnvKeys}
              addingSchedule={addingSchedule()}
              onCancelAddSchedule={() => setAddingSchedule(false)}
              onCommitSchedule={commitSchedule}
              onRemoveChannel={removeChannel}
              onRemoveSchedule={removeSchedule}
              onDisableA2a={() => toggleA2a(false)}
              onWireWithAi={wireWithAi}
              onOpenSettings={props.onOpenSettings}
            />
          </div>
        </Show>
      </section>

      <SafetyAndQualitySection
        capabilities={props.capabilities}
        installedPackages={props.installedPackages}
        configuredEnvKeys={props.configuredEnvKeys}
        repoProcessors={props.repoProcessors}
        repoScorers={props.repoScorers}
        onChangeCapabilities={props.onChangeCapabilities}
        onWireGuardrails={() => wireWithAi("guardrails", t("desktop.agentsSafetyTitle"))}
        onOpenSettings={props.onOpenSettings}
      />
    </div>
  );
}
