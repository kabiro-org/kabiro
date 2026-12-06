import { For, Show } from "solid-js";
import type { ComputeTier, ExecutionPolicy } from "#domain/conversation/execution-policy";
import type { currentComputeView, UsageSettingsView } from "#domain/conversation/usage-view";
import { formatDateTime, formatPlural, formatTime, t } from "../i18n/client";
import { Input } from "../ui/input";
import { SettingsCard } from "../ui/settings-controls";
import {
  COMPUTE_TIERS,
  formatCpu,
  formatMemory,
  localizeComputeKind,
  PACKING_MODES,
  pillClass,
  presetCardClass,
  SANDBOX_PRESETS,
} from "./settings-format";

type CurrentComputeSnapshot = ReturnType<typeof currentComputeView.parse>;

function UsageAdvancedQuotas(props: {
  policy: ExecutionPolicy;
  timezone: string;
  activeProjectID: string | undefined;
  disabled: boolean;
  onPatchPolicy: (patch: Partial<ExecutionPolicy>) => void;
  onTimezoneChange: (value: string) => void;
}) {
  return (
    <div class="grid grid-cols-2 gap-3 p-3.5 rounded-md border border-line-subtle bg-[color-mix(in_srgb,var(--material-panel)_40%,transparent)] max-[760px]:grid-cols-1">
      <label class="grid gap-1.5 text-xs font-medium text-ink">
        {t("settingsCore.usageFieldCpu")}
        <div class="flex items-center gap-2">
          <Input
            type="number"
            min="0"
            step="250"
            disabled={props.disabled}
            value={props.policy.cpuMilli == null ? "" : String(props.policy.cpuMilli)}
            placeholder={t("common.disabled")}
            onInput={(event) =>
              props.onPatchPolicy({
                cpuMilli:
                  event.currentTarget.value === "" ? null : Number(event.currentTarget.value),
              })
            }
          />
          <small class="shrink-0">mCPU</small>
        </div>
      </label>
      <label class="grid gap-1.5 text-xs font-medium text-ink">
        {t("settingsCore.usageFieldMemory")}
        <div class="flex items-center gap-2">
          <Input
            type="number"
            min="0"
            step="256"
            disabled={props.disabled}
            value={props.policy.memoryMiB == null ? "" : String(props.policy.memoryMiB)}
            placeholder={t("common.disabled")}
            onInput={(event) =>
              props.onPatchPolicy({
                memoryMiB:
                  event.currentTarget.value === "" ? null : Number(event.currentTarget.value),
              })
            }
          />
          <small class="shrink-0">MiB</small>
        </div>
      </label>
      <label class="grid gap-1.5 text-xs font-medium text-ink">
        {t("settingsCore.usageFinishReserve")}
        <div class="flex items-center gap-2">
          <Input
            type="number"
            min="0"
            max="100"
            step="1"
            disabled={props.disabled}
            value={String(props.policy.finishPercent)}
            onInput={(event) =>
              props.onPatchPolicy({ finishPercent: Number(event.currentTarget.value) })
            }
          />
          <small class="shrink-0">%</small>
        </div>
      </label>
      <Show when={!props.activeProjectID}>
        <label class="grid gap-1.5 text-xs font-medium text-ink">
          {t("settingsCore.usageInstallationTimezone")}
          <Input
            disabled={props.disabled}
            value={props.timezone}
            onInput={(event) => props.onTimezoneChange(event.currentTarget.value)}
          />
        </label>
      </Show>
    </div>
  );
}

function observationStatusText(
  observation: CurrentComputeSnapshot["observations"][number],
): string {
  if (observation.timestamp) {
    return observation.status === "stale"
      ? t("settingsCore.usageObservationStale", { time: formatTime(observation.timestamp) })
      : formatTime(observation.timestamp);
  }
  return observation.status === "forbidden"
    ? t("settingsCore.usageObservationForbidden")
    : t("settingsCore.usageObservationNone");
}

function UsageComputeObservations(props: { compute: CurrentComputeSnapshot | undefined }) {
  return (
    <div class="grid gap-2">
      <Show
        when={props.compute}
        fallback={
          <p class="usage-note text-ink-muted text-xs leading-[var(--leading-body)] m-0">
            {t("settingsCore.usageComputeUnavailable")}
          </p>
        }
      >
        {(current) => (
          <>
            <Show
              when={current().observations.length}
              fallback={
                <p class="usage-note text-ink-muted text-xs leading-[var(--leading-body)] m-0">
                  {t("settingsCore.usageNoSandboxesRunning")}
                </p>
              }
            >
              <ul class="usage-observations list-none mt-1 mb-0 mx-0 p-0 grid border border-line-subtle rounded-md bg-card shadow-card [&>li+li]:border-t [&>li+li]:border-line-subtle">
                <For each={current().observations}>
                  {(observation) => (
                    <li class="flex flex-wrap gap-x-4 gap-y-1 px-4 py-3 text-sm">
                      <span class="usage-label capitalize">
                        {localizeComputeKind(observation.kind)}
                      </span>
                      <span>
                        {observation.status === "available" || observation.status === "stale"
                          ? t("settingsCore.usageObservationMetrics", {
                              cpu: Math.round(observation.cpuMilli ?? 0),
                              memory: Math.round(observation.memoryMiB ?? 0),
                            })
                          : t("settingsCore.usageObservationUnavailable")}
                      </span>
                      <small class="basis-full text-xs text-ink-muted">
                        {t("settingsCore.usageObservationFooter", {
                          status: observationStatusText(observation),
                          since: formatDateTime(observation.startedAt, {
                            month: "short",
                            day: "numeric",
                            hour: "numeric",
                            minute: "2-digit",
                          }),
                        })}
                      </small>
                    </li>
                  )}
                </For>
              </ul>
            </Show>
            <Show when={current().hasMore}>
              <p class="usage-note text-ink-muted text-xs leading-[var(--leading-body)] m-0">
                {t("settingsCore.usageShowingFirstSixteen")}
              </p>
            </Show>
          </>
        )}
      </Show>
    </div>
  );
}

export function UsageComputeCard(props: {
  value: UsageSettingsView;
  compute: CurrentComputeSnapshot | undefined;
  policy: ExecutionPolicy;
  timezone: string;
  activeProjectID: string | undefined;
  customSandboxesOpen: boolean;
  advancedOpen: boolean;
  disabled: boolean;
  isDirty: boolean;
  hasRetry: boolean;
  busy: boolean;
  onToggleAdvanced: () => void;
  onDiscard: () => void;
  onSave: () => void;
  onSelectTier: (tier: ComputeTier) => void;
  onSelectOvercommit: (percent: 100 | 150 | 200) => void;
  onSelectSandboxPreset: (preset: number | null) => void;
  onOpenCustomSandboxes: () => void;
  onPatchPolicy: (patch: Partial<ExecutionPolicy>) => void;
  onTimezoneChange: (value: string) => void;
}) {
  return (
    <SettingsCard
      title={t("settingsCore.usageComputeTitle")}
      description={formatPlural(
        props.value.allocation.sandboxes,
        {
          one: "settingsCore.usageComputeDescriptionOne",
          other: "settingsCore.usageComputeDescriptionOther",
        },
        {
          cpu: formatCpu(props.value.allocation.cpuMilli),
          memory: formatMemory(props.value.allocation.memoryMiB),
        },
      )}
      footer={
        <div class="flex flex-wrap items-center justify-between gap-2 w-full">
          <Show when={props.value.canEdit}>
            <button
              type="button"
              class="quiet-button text-xs!"
              onClick={() => props.onToggleAdvanced()}
            >
              {props.advancedOpen
                ? t("settingsCore.usageAdvancedQuotasHide")
                : t("settingsCore.usageAdvancedQuotasShow")}
            </button>
          </Show>
          <Show when={props.value.canEdit && (props.isDirty || props.hasRetry)}>
            <div class="flex items-center gap-2 ms-auto">
              <Show when={!props.hasRetry}>
                <button
                  type="button"
                  class="quiet-button"
                  disabled={props.busy}
                  onClick={() => props.onDiscard()}
                >
                  {t("settingsCore.usageDiscardChanges")}
                </button>
              </Show>
              <button
                type="button"
                class="primary-button"
                disabled={props.busy}
                onClick={() => props.onSave()}
              >
                {props.busy
                  ? t("common.saving")
                  : props.hasRetry
                    ? t("settingsCore.usageRetryExactSave")
                    : t("settingsCore.usageSaveChanges")}
              </button>
            </div>
          </Show>
        </div>
      }
    >
      <div class="grid gap-5">
        <div class="grid gap-2">
          <div class="flex items-baseline justify-between gap-2">
            <span class="text-sm font-medium text-ink">{t("settingsCore.usageComputeTier")}</span>
          </div>
          <fieldset
            aria-label={t("settingsCore.usageComputeTier")}
            class="m-0 p-0 border-0 grid grid-cols-3 gap-2.5 max-[760px]:grid-cols-1"
          >
            <For each={COMPUTE_TIERS}>
              {(tier) => {
                const selected = () => props.policy.computeTier === tier.value;
                return (
                  <button
                    type="button"
                    aria-pressed={selected() ? "true" : "false"}
                    disabled={props.disabled}
                    class={presetCardClass(selected())}
                    onClick={() => props.onSelectTier(tier.value)}
                  >
                    <div class="flex items-center justify-between gap-2 w-full">
                      <strong class="text-sm font-semibold text-ink">{t(tier.labelKey)}</strong>
                      <Show when={tier.recommended}>
                        <span class="px-1.5 py-0.5 rounded-pill text-[10px] font-medium bg-accent text-river-deep">
                          {t("settingsCore.usageRecommendedTag")}
                        </span>
                      </Show>
                    </div>
                    <span class="font-mono text-xs text-ink-muted tabular-nums">
                      {t(tier.specKey)}
                    </span>
                    <small class="text-xs text-ink-muted leading-snug">{t(tier.descKey)}</small>
                  </button>
                );
              }}
            </For>
          </fieldset>
          <small class="text-xs text-ink-muted">{t("settingsCore.usageComputeTierHint")}</small>
        </div>

        <div class="grid gap-2">
          <span class="text-sm font-medium text-ink">
            {t("settingsCore.usageOvercommitPercent")}
          </span>
          <fieldset
            aria-label={t("settingsCore.usageOvercommitPercent")}
            class="m-0 p-0 border-0 grid grid-cols-3 gap-2.5 max-[760px]:grid-cols-1"
          >
            <For each={PACKING_MODES}>
              {(mode) => {
                const selected = () => props.policy.overcommitPercent === mode.value;
                return (
                  <button
                    type="button"
                    aria-pressed={selected() ? "true" : "false"}
                    disabled={props.disabled}
                    class={presetCardClass(selected())}
                    onClick={() => props.onSelectOvercommit(mode.value)}
                  >
                    <div class="flex items-center justify-between gap-2 w-full">
                      <strong class="text-sm font-semibold text-ink">{t(mode.labelKey)}</strong>
                      <span class="font-mono text-[11px] text-ink-muted tabular-nums">
                        {t(mode.specKey)}
                      </span>
                    </div>
                    <small class="text-xs text-ink-muted leading-snug">{t(mode.descKey)}</small>
                  </button>
                );
              }}
            </For>
          </fieldset>
          <small class="text-xs text-ink-muted">{t("settingsCore.usageOvercommitHint")}</small>
        </div>

        <div class="settings-rows shadow-none! bg-[color-mix(in_srgb,var(--material-panel)_35%,transparent)]!">
          <div class="settings-row flex-wrap gap-3">
            <div class="settings-row-copy">
              <strong>{t("settingsCore.usageParallelSandboxesLabel")}</strong>
              <small>{t("settingsCore.usageParallelSandboxesDesc")}</small>
            </div>
            <div class="flex flex-wrap items-center gap-1.5">
              <For each={SANDBOX_PRESETS}>
                {(preset) => (
                  <button
                    type="button"
                    class={pillClass(
                      !props.customSandboxesOpen && props.policy.sandboxes === preset,
                    )}
                    disabled={props.disabled}
                    aria-pressed={
                      !props.customSandboxesOpen && props.policy.sandboxes === preset
                        ? "true"
                        : "false"
                    }
                    onClick={() => props.onSelectSandboxPreset(preset)}
                  >
                    {preset === null ? t("settingsCore.usageCapUnlimited") : String(preset)}
                  </button>
                )}
              </For>
              <button
                type="button"
                class={pillClass(props.customSandboxesOpen)}
                disabled={props.disabled}
                aria-pressed={props.customSandboxesOpen ? "true" : "false"}
                onClick={() => props.onOpenCustomSandboxes()}
              >
                {t("settingsCore.usageCapCustom")}
              </button>
              <Show when={props.customSandboxesOpen}>
                <Input
                  type="number"
                  min="0"
                  step="1"
                  class="w-20!"
                  aria-label={t("settingsCore.usageFieldSandboxes")}
                  value={props.policy.sandboxes == null ? "" : String(props.policy.sandboxes)}
                  placeholder="5"
                  disabled={props.disabled}
                  onInput={(event) =>
                    props.onPatchPolicy({
                      sandboxes:
                        event.currentTarget.value === "" ? null : Number(event.currentTarget.value),
                    })
                  }
                />
              </Show>
            </div>
          </div>
        </div>

        <Show when={props.advancedOpen && props.value.canEdit}>
          <UsageAdvancedQuotas
            policy={props.policy}
            timezone={props.timezone}
            activeProjectID={props.activeProjectID}
            disabled={props.disabled}
            onPatchPolicy={props.onPatchPolicy}
            onTimezoneChange={props.onTimezoneChange}
          />
        </Show>

        <UsageComputeObservations compute={props.compute} />
      </div>
    </SettingsCard>
  );
}
