import { createSignal, For, Show } from "solid-js";
import {
  type ComputeTier,
  type ExecutionPolicy,
  isAllowedEgressHostname,
  type UsageSettingsView,
} from "#domain/usage";
import { formatDate, formatDateTime, formatPlural, formatTime, t } from "../../app/i18n/client";
import { Input } from "../../app/ui/input";
import { SettingsCard } from "../../app/ui/settings-controls";
import {
  COMPUTE_TIERS,
  type CurrentComputeSnapshot,
  formatCpu,
  formatMemory,
  localizeComputeKind,
  localizeUsagePurpose,
  PACKING_MODES,
  pillClass,
  presetCardClass,
  SANDBOX_PRESETS,
  SPENDING_PRESETS,
  tokens,
  usd,
} from "./settings-state";

function UsageSaveActions(props: {
  visible: boolean;
  hasRetry: boolean;
  busy: boolean;
  alignEnd?: boolean;
  onDiscard: () => void;
  onSave: () => void;
}) {
  return (
    <Show when={props.visible}>
      <div class={`flex items-center gap-2${props.alignEnd ? " ms-auto" : ""}`}>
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
  );
}

function PresetCapPicker(props: {
  presets: readonly (number | null)[];
  value: number | null;
  customOpen: boolean;
  disabled: boolean;
  formatPreset: (preset: number) => string;
  inputClass: string;
  inputAriaLabel: string;
  inputPlaceholder: string;
  unit?: string;
  onSelectPreset: (preset: number | null) => void;
  onOpenCustom: () => void;
  onChangeCustom: (value: number | null) => void;
}) {
  return (
    <div class="flex flex-wrap items-center gap-1.5">
      <For each={props.presets}>
        {(preset) => (
          <button
            type="button"
            class={pillClass(!props.customOpen && props.value === preset)}
            disabled={props.disabled}
            aria-pressed={!props.customOpen && props.value === preset ? "true" : "false"}
            onClick={() => props.onSelectPreset(preset)}
          >
            {preset === null ? t("settingsCore.usageCapUnlimited") : props.formatPreset(preset)}
          </button>
        )}
      </For>
      <button
        type="button"
        class={pillClass(props.customOpen)}
        disabled={props.disabled}
        aria-pressed={props.customOpen ? "true" : "false"}
        onClick={() => props.onOpenCustom()}
      >
        {t("settingsCore.usageCapCustom")}
      </button>
      <Show when={props.customOpen}>
        <div class="flex items-center gap-1.5">
          <Input
            type="number"
            min="0"
            step="1"
            class={props.inputClass}
            aria-label={props.inputAriaLabel}
            value={props.value == null ? "" : String(props.value)}
            placeholder={props.inputPlaceholder}
            disabled={props.disabled}
            onValueChange={(value) => props.onChangeCustom(value === "" ? null : Number(value))}
          />
          <Show when={props.unit}>
            {(unit) => <small class="text-xs text-ink-muted">{unit()}</small>}
          </Show>
        </div>
      </Show>
    </div>
  );
}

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
          <UsageSaveActions
            visible={props.value.canEdit && (props.isDirty || props.hasRetry)}
            hasRetry={props.hasRetry}
            busy={props.busy}
            onDiscard={props.onDiscard}
            onSave={props.onSave}
          />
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
          <PresetCapPicker
            presets={SPENDING_PRESETS}
            value={props.policy.codingUSD}
            customOpen={props.customCapOpen}
            disabled={props.disabled}
            formatPreset={(preset) => `$${preset}`}
            inputClass="w-24!"
            inputAriaLabel={t("settingsCore.usageFieldCodingUsd")}
            inputPlaceholder="100"
            unit="USD"
            onSelectPreset={props.onSelectPreset}
            onOpenCustom={props.onOpenCustomCap}
            onChangeCustom={props.onCodingUsdChange}
          />
        </div>
      </div>
    </SettingsCard>
  );
}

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
            onValueChange={(value) =>
              props.onPatchPolicy({
                cpuMilli: value === "" ? null : Number(value),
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
            onValueChange={(value) =>
              props.onPatchPolicy({
                memoryMiB: value === "" ? null : Number(value),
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
            onValueChange={(value) => props.onPatchPolicy({ finishPercent: Number(value) })}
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
            onValueChange={(value) => props.onTimezoneChange(value)}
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
          <UsageSaveActions
            visible={props.value.canEdit && (props.isDirty || props.hasRetry)}
            hasRetry={props.hasRetry}
            busy={props.busy}
            alignEnd
            onDiscard={props.onDiscard}
            onSave={props.onSave}
          />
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
            <PresetCapPicker
              presets={SANDBOX_PRESETS}
              value={props.policy.sandboxes}
              customOpen={props.customSandboxesOpen}
              disabled={props.disabled}
              formatPreset={String}
              inputClass="w-20!"
              inputAriaLabel={t("settingsCore.usageFieldSandboxes")}
              inputPlaceholder="5"
              onSelectPreset={props.onSelectSandboxPreset}
              onOpenCustom={props.onOpenCustomSandboxes}
              onChangeCustom={(sandboxes) => props.onPatchPolicy({ sandboxes })}
            />
          </div>
        </div>

        <UsageEgressAllowlist
          hosts={props.policy.egressHosts}
          inheritedHosts={props.activeProjectID ? props.value.kabiro.egressHosts : []}
          disabled={props.disabled}
          onChange={(egressHosts) => props.onPatchPolicy({ egressHosts })}
        />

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

function normalizeEgressEntry(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return "";
  if (trimmed.includes("://")) {
    try {
      return new URL(trimmed).hostname.toLowerCase();
    } catch {
      return trimmed;
    }
  }
  return (trimmed.split("/")[0] ?? "").split(":")[0] ?? "";
}

function UsageEgressAllowlist(props: {
  hosts: readonly string[];
  inheritedHosts: readonly string[];
  disabled: boolean;
  onChange: (hosts: string[]) => void;
}) {
  const [draft, setDraft] = createSignal("");
  const [inputError, setInputError] = createSignal("");

  const addDraftHosts = () => {
    const tokens = draft()
      .split(/[\s,]+/)
      .map(normalizeEgressEntry)
      .filter(Boolean);
    if (!tokens.length) return;
    const invalid = tokens.find((host) => !isAllowedEgressHostname(host));
    if (invalid) {
      setInputError(t("settingsCore.usageEgressHostsInvalid"));
      return;
    }
    const merged = [...new Set([...props.hosts, ...tokens])];
    if (merged.length > 64) {
      setInputError(t("settingsCore.usageEgressHostsInvalid"));
      return;
    }
    setInputError("");
    setDraft("");
    props.onChange(merged);
  };

  const inheritedOnly = () => props.inheritedHosts.filter((host) => !props.hosts.includes(host));

  return (
    <div class="grid gap-2">
      <span class="text-sm font-medium text-ink">{t("settingsCore.usageEgressHostsLabel")}</span>
      <div class="flex flex-wrap items-center gap-2">
        <Input
          aria-label={t("settingsCore.usageEgressHostsLabel")}
          class="flex-1 min-w-[220px] font-mono text-xs"
          placeholder={t("settingsCore.usageEgressHostsPlaceholder")}
          value={draft()}
          disabled={props.disabled}
          onValueChange={(value) => {
            setDraft(value);
            if (inputError()) setInputError("");
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              addDraftHosts();
            }
          }}
        />
        <button
          type="button"
          class="quiet-button"
          disabled={props.disabled || !draft().trim()}
          onClick={addDraftHosts}
        >
          {t("settingsCore.usageEgressHostsAdd")}
        </button>
      </div>
      <Show when={inputError()}>
        <small role="alert" class="text-xs text-danger">
          {inputError()}
        </small>
      </Show>
      <Show
        when={props.hosts.length > 0 || inheritedOnly().length > 0}
        fallback={
          <small class="text-xs text-ink-muted">{t("settingsCore.usageEgressHostsEmpty")}</small>
        }
      >
        <div class="flex flex-wrap gap-1.5">
          <For each={inheritedOnly()}>
            {(host) => (
              <span class="inline-flex items-center gap-1.5 h-7 px-2.5 rounded-pill border border-line-subtle bg-[color-mix(in_srgb,var(--material-panel)_50%,transparent)] font-mono text-xs text-ink-muted">
                <span>{host}</span>
                <span class="font-sans text-[10px] opacity-75">
                  · {t("settingsCore.usageEgressHostsInheritedTag")}
                </span>
              </span>
            )}
          </For>
          <For each={props.hosts}>
            {(host) => (
              <span class="inline-flex items-center gap-1.5 h-7 pl-2.5 pr-1.5 rounded-pill border border-line-accent bg-[color-mix(in_srgb,var(--material-accent)_40%,var(--material-card))] font-mono text-xs text-ink">
                <span>{host}</span>
                <Show when={!props.disabled}>
                  <button
                    type="button"
                    aria-label={t("settingsCore.usageEgressHostsRemoveAria", { host })}
                    class="inline-grid size-4 place-items-center rounded-full text-ink-muted hover:text-ink hover:bg-[color-mix(in_srgb,var(--ink)_10%,transparent)] cursor-pointer border-0 bg-transparent p-0"
                    onClick={() => props.onChange(props.hosts.filter((item) => item !== host))}
                  >
                    ×
                  </button>
                </Show>
              </span>
            )}
          </For>
        </div>
      </Show>
      <small class="text-xs text-ink-muted">{t("settingsCore.usageEgressHostsHint")}</small>
    </div>
  );
}

export function UsageLedgerCard(props: { value: UsageSettingsView }) {
  return (
    <Show when={props.value.summary.length}>
      <SettingsCard
        title={
          props.value.detailScope === "own"
            ? t("settingsCore.usageYourModelUsage")
            : t("settingsCore.usageModelUsage")
        }
        description={t("settingsCore.usageModelUsageDescription")}
      >
        <section
          class="usage-table overflow-auto mt-1 border border-line-subtle rounded-md bg-card shadow-card focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
          aria-label={t("settingsCore.usageModelTableAria")}
          tabindex="0"
        >
          <table class="w-full border-collapse text-sm">
            <thead class="[&_th]:text-left [&_th]:px-4 [&_th]:py-2 [&_th]:border-b [&_th]:border-line-subtle [&_th]:align-top [&_th]:text-xs [&_th]:font-semibold [&_th]:text-ink-muted [&_th]:bg-[color-mix(in_srgb,var(--material-panel)_50%,transparent)]">
              <tr>
                <th>{t("settingsCore.modelsModelLabel")}</th>
                <th>{t("settingsCore.usageColWork")}</th>
                <th>{t("settingsCore.usageColInputOutput")}</th>
                <th>{t("settingsCore.usageColEstimate")}</th>
              </tr>
            </thead>
            <tbody class="[&_td]:text-left [&_td]:px-4 [&_td]:py-2 [&_td]:border-b [&_td]:border-line-subtle [&_td]:align-top [&_td:first-child]:whitespace-nowrap [&_tr:last-child_td]:border-b-0 [&_small]:block [&_small]:mt-1 [&_small]:text-xs [&_small]:text-ink-muted">
              <For each={props.value.summary}>
                {(row) => (
                  <tr>
                    <td>
                      {row.model}
                      <small>{row.provider}</small>
                    </td>
                    <td class="usage-label capitalize">{localizeUsagePurpose(row.purpose)}</td>
                    <td>
                      {tokens(row.input)} / {tokens(row.output)}
                      <small>
                        {t("settingsCore.usageCacheDetail", {
                          read: tokens(row.cacheRead),
                          write: tokens(row.cacheWrite),
                        })}
                      </small>
                    </td>
                    <td>
                      {row.incomplete
                        ? t("settingsCore.usageEstimateWithUnknown", {
                            amount: usd(row.knownNanoUSD),
                          })
                        : usd(row.knownNanoUSD)}
                    </td>
                  </tr>
                )}
              </For>
            </tbody>
          </table>
        </section>
      </SettingsCard>
    </Show>
  );
}
