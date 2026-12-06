import { createMemo, createSignal, For, Show } from "solid-js";
import {
  evaluateMastraIntegrationStatus,
  MASTRA_CHANNEL_CATALOG,
  MASTRA_GUARDRAIL_PII_OPTIONS,
  type ProjectAgentCapabilities,
  type ProjectAgentChannelKind,
  type ProjectAgentPiiRule,
  type RepoProcessorSummary,
  type RepoScorerSummary,
} from "#domain/project/agents";
import { t } from "../i18n/client";
import { Icon } from "../icon";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { ReadinessBadge } from "./agent-extensions-voice";

export function ChannelsSchedulesA2aRows(props: {
  capabilities: ProjectAgentCapabilities;
  installedPackages: readonly string[];
  configuredEnvKeys: readonly string[];
  addingSchedule: boolean;
  onCancelAddSchedule: () => void;
  onCommitSchedule: (cron: string, prompt: string) => void;
  onRemoveChannel: (kind: ProjectAgentChannelKind) => void;
  onRemoveSchedule: (id: string) => void;
  onDisableA2a: () => void;
  onWireWithAi: (
    kind: "channel" | "schedules" | "a2a",
    title: string,
    channelKind?: ProjectAgentChannelKind,
  ) => void;
  onOpenSettings?: (() => void) | undefined;
}) {
  const [scheduleCron, setScheduleCron] = createSignal("0 9 * * 1-5");
  const [schedulePrompt, setSchedulePrompt] = createSignal("");
  const activeChannels = createMemo(() => props.capabilities.channels.filter((ch) => ch.enabled));

  function handleCommitSchedule() {
    const cron = scheduleCron().trim();
    const prompt = schedulePrompt().trim();
    if (!cron || !prompt) return;
    props.onCommitSchedule(cron, prompt);
    setSchedulePrompt("");
  }

  return (
    <>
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
                    props.onWireWithAi("channel", meta()?.label ?? ch.kind, ch.kind)
                  }
                  onOpenSettings={props.onOpenSettings}
                />
                <button
                  type="button"
                  class="cursor-pointer border-0 bg-transparent px-1 text-xs text-ink-faint hover:text-ink"
                  aria-label={`Remove ${ch.kind}`}
                  onClick={() => props.onRemoveChannel(ch.kind)}
                >
                  ×
                </button>
              </div>
            </div>
          );
        }}
      </For>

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
                onClick={() => props.onWireWithAi("schedules", t("desktop.agentsSchedulesTitle"))}
              >
                {t("desktop.agentsStatusInstallWithAi")} →
              </button>
              <button
                type="button"
                class="cursor-pointer border-0 bg-transparent px-1 text-xs text-ink-faint hover:text-ink"
                aria-label="Remove schedule"
                onClick={() => props.onRemoveSchedule(sched.id)}
              >
                ×
              </button>
            </div>
          </div>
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
                onClick={props.onCancelAddSchedule}
              >
                ×
              </button>
            </div>
          </div>
        </div>
      </Show>

      <Show when={props.capabilities.a2a.enabled}>
        <div class="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5">
          <div class="flex min-w-0 items-center gap-2 [&_svg]:size-3.5">
            <span class="text-ink-muted">
              <Icon name="link" />
            </span>
            <span class="text-xs font-medium text-ink">{t("desktop.agentsA2aTitle")}</span>
            <span class="truncate text-xs text-ink-faint">· {t("desktop.agentsA2aHint")}</span>
          </div>
          <div class="flex items-center gap-2">
            <button
              type="button"
              class="cursor-pointer border-0 bg-transparent text-[11px] font-medium text-river-deep hover:underline"
              onClick={() => props.onWireWithAi("a2a", t("desktop.agentsA2aTitle"))}
            >
              {t("desktop.agentsStatusInstallWithAi")} →
            </button>
            <button
              type="button"
              class="cursor-pointer border-0 bg-transparent px-1 text-xs text-ink-faint hover:text-ink"
              aria-label="Disable A2A"
              onClick={props.onDisableA2a}
            >
              ×
            </button>
          </div>
        </div>
      </Show>
    </>
  );
}

export function SafetyAndQualitySection(props: {
  capabilities: ProjectAgentCapabilities;
  installedPackages: readonly string[];
  configuredEnvKeys: readonly string[];
  repoProcessors: readonly RepoProcessorSummary[];
  repoScorers: readonly RepoScorerSummary[];
  onChangeCapabilities: (next: ProjectAgentCapabilities) => void;
  onWireGuardrails: () => void;
  onOpenSettings?: (() => void) | undefined;
}) {
  const guardrailsReadiness = createMemo(() =>
    evaluateMastraIntegrationStatus({
      installedPackages: props.installedPackages,
      configuredEnvKeys: props.configuredEnvKeys,
      requiredPackages: ["@mastra/core"],
      requiredEnvVars: [],
    }),
  );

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

  return (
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
            onInstallWithAi={props.onWireGuardrails}
            onOpenSettings={props.onOpenSettings}
          />
        </Show>
      </div>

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
  );
}
