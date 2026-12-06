import { For, Show } from "solid-js";
import type { ExecutionPolicy } from "#domain/conversation/execution-policy";
import type { UsageSettingsView } from "#domain/conversation/usage-view";
import { formatDate, t } from "../i18n/client";
import { Input } from "../ui/input";
import { SettingsCard } from "../ui/settings-controls";
import { pillClass, SPENDING_PRESETS, usd } from "./settings-format";

export function UsageSpendingCard(props: {
  value: UsageSettingsView;
  coding: UsageSettingsView["scopes"][number] | undefined;
  activeProjectID: string | undefined;
  policy: ExecutionPolicy;
  customCapOpen: boolean;
  disabled: boolean;
  isDirty: boolean;
  hasRetry: boolean;
  busy: boolean;
  onOpenPrices: () => void;
  onDiscard: () => void;
  onSave: () => void;
  onSelectPreset: (preset: number | null) => void;
  onOpenCustomCap: () => void;
  onCodingUsdChange: (value: number | null) => void;
}) {
  return (
    <SettingsCard
      title={t("settingsCore.usageMonthlyTitle")}
      description={t("settingsCore.usageMonthlyDescription", {
        timezone: props.value.timezone,
      })}
      footerHint={t("settingsCore.usageMonthlyFooterHint")}
      footer={
        <div class="flex flex-wrap items-center gap-2">
          <Show when={!props.activeProjectID && props.value.canEdit}>
            <button type="button" class="quiet-button" onClick={() => props.onOpenPrices()}>
              {t("settingsCore.usageContractPrices")}
            </button>
          </Show>
          <Show when={props.value.canEdit && (props.isDirty || props.hasRetry)}>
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
          </Show>
        </div>
      }
    >
      <div class="usage-totals grid grid-cols-[repeat(2,minmax(0,1fr))] gap-3 max-[760px]:grid-cols-[minmax(0,1fr)]">
        <section class="grid gap-1 px-4 py-3 border border-line-subtle rounded-sm bg-[color-mix(in_srgb,var(--material-panel)_50%,transparent)]">
          <span class="text-xs font-medium text-ink-muted">
            {t("settingsCore.modelsRoleCoding")}
          </span>
          <strong class="text-xl font-semibold tabular-nums tracking-[var(--tracking-tight)]">
            {usd(props.coding?.knownNanoUSD ?? "0")}
          </strong>
          <small class="text-xs text-ink-muted">
            {props.coding?.warning
              ? t("settingsCore.usageAllowanceWarning")
              : t("settingsCore.usageImplementationRuns")}
          </small>
        </section>
        <section class="grid gap-1 px-4 py-3 border border-line-subtle rounded-sm bg-[color-mix(in_srgb,var(--material-panel)_50%,transparent)]">
          <span class="text-xs font-medium text-ink-muted">
            {t("settingsCore.usageProjectAgent")}
          </span>
          <strong class="text-xl font-semibold tabular-nums tracking-[var(--tracking-tight)]">
            {usd(props.value.projectAgentTotal.knownNanoUSD)}
          </strong>
          <small class="text-xs text-ink-muted">
            {t("settingsCore.usageProjectAgentSubtitle")}
          </small>
        </section>
      </div>
      <Show
        when={
          props.value.summary.some((row) => row.incomplete) ||
          props.coding?.incomplete ||
          props.value.projectAgentTotal.incomplete
        }
      >
        <p
          class="usage-note text-ink-muted text-xs leading-[var(--leading-body)] m-0"
          role="status"
        >
          {t("settingsCore.usagePartialEstimate")}
        </p>
      </Show>
      <Show when={!props.value.allowed}>
        <p
          role="status"
          class="usage-note text-ink-muted text-xs leading-[var(--leading-body)] m-0"
        >
          {props.value.reason === "accounting-incomplete"
            ? t("settingsCore.usageBlockedAccounting")
            : t("settingsCore.usageBlockedAllowance")}
        </p>
      </Show>

      <div class="settings-rows shadow-none! bg-[color-mix(in_srgb,var(--material-panel)_35%,transparent)]!">
        <div class="settings-row flex-wrap gap-3">
          <div class="settings-row-copy">
            <strong>{t("settingsCore.usageSpendingCapLabel")}</strong>
            <small>{t("settingsCore.usageSpendingCapDesc")}</small>
            <Show when={props.value.effective.codingUSD !== null}>
              <small>
                {t("settingsCore.usageResets", {
                  when: props.coding?.reset
                    ? formatDate(props.coding?.reset ?? "")
                    : t("settingsCore.usageNextCalendarMonth"),
                })}
              </small>
            </Show>
          </div>
          <div class="flex flex-wrap items-center gap-1.5">
            <For each={SPENDING_PRESETS}>
              {(preset) => (
                <button
                  type="button"
                  class={pillClass(!props.customCapOpen && props.policy.codingUSD === preset)}
                  disabled={props.disabled}
                  aria-pressed={
                    !props.customCapOpen && props.policy.codingUSD === preset ? "true" : "false"
                  }
                  onClick={() => props.onSelectPreset(preset)}
                >
                  {preset === null ? t("settingsCore.usageCapUnlimited") : `$${preset}`}
                </button>
              )}
            </For>
            <button
              type="button"
              class={pillClass(props.customCapOpen)}
              disabled={props.disabled}
              aria-pressed={props.customCapOpen ? "true" : "false"}
              onClick={() => props.onOpenCustomCap()}
            >
              {t("settingsCore.usageCapCustom")}
            </button>
            <Show when={props.customCapOpen}>
              <div class="flex items-center gap-1.5">
                <Input
                  type="number"
                  min="0"
                  step="1"
                  class="w-24!"
                  aria-label={t("settingsCore.usageFieldCodingUsd")}
                  value={props.policy.codingUSD == null ? "" : String(props.policy.codingUSD)}
                  placeholder="100"
                  disabled={props.disabled}
                  onInput={(event) =>
                    props.onCodingUsdChange(
                      event.currentTarget.value === "" ? null : Number(event.currentTarget.value),
                    )
                  }
                />
                <small class="text-xs text-ink-muted">USD</small>
              </div>
            </Show>
          </div>
        </div>
      </div>
    </SettingsCard>
  );
}
