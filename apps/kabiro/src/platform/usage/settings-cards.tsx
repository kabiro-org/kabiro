import type { JSX } from "@solidjs/web";
import { createSignal, For, Show, untrack } from "solid-js";
import {
  type ComputeTier,
  type ExecutionPolicy,
  isAllowedEgressHostname,
  type SpendingCapScope,
  type UsageSettingsView,
} from "#domain/usage";
import {
  formatCurrency,
  formatDate,
  formatNumber,
  formatPlural,
  type TranslationKey,
  t,
} from "../../app/i18n/client";
import { createChangeEffect } from "../../app/realtime/reads";
import { Input } from "../../app/ui/input";
import { SettingsCard } from "../../app/ui/settings-controls";

type OptionItem<T> = {
  readonly value: T;
  readonly labelKey: TranslationKey;
  readonly specKey: TranslationKey;
  readonly descKey: TranslationKey;
  readonly recommended?: boolean;
};

const SPENDING_PRESETS = [null, 50, 200, 500] as const;
const DEFAULT_USER_PRESETS = [null, 25, 100, 250] as const;
const SANDBOX_PRESETS = [null, 2, 5, 10] as const;

const COMPUTE_TIERS: readonly OptionItem<ComputeTier>[] = [
  {
    value: "small",
    labelKey: "settingsCore.usageComputeTierSmall",
    specKey: "settingsCore.usageComputeTierSmallSpec",
    descKey: "settingsCore.usageComputeTierSmallDesc",
    recommended: true,
  },
  {
    value: "medium",
    labelKey: "settingsCore.usageComputeTierMedium",
    specKey: "settingsCore.usageComputeTierMediumSpec",
    descKey: "settingsCore.usageComputeTierMediumDesc",
  },
  {
    value: "large",
    labelKey: "settingsCore.usageComputeTierLarge",
    specKey: "settingsCore.usageComputeTierLargeSpec",
    descKey: "settingsCore.usageComputeTierLargeDesc",
  },
];

const PACKING_MODES: readonly OptionItem<100 | 150 | 200>[] = [
  {
    value: 100,
    labelKey: "settingsCore.usageOvercommitStrict",
    specKey: "settingsCore.usageOvercommitStrictSpec",
    descKey: "settingsCore.usageOvercommitStrictDesc",
  },
  {
    value: 150,
    labelKey: "settingsCore.usageOvercommitBalanced",
    specKey: "settingsCore.usageOvercommitBalancedSpec",
    descKey: "settingsCore.usageOvercommitBalancedDesc",
  },
  {
    value: 200,
    labelKey: "settingsCore.usageOvercommitHigh",
    specKey: "settingsCore.usageOvercommitHighSpec",
    descKey: "settingsCore.usageOvercommitHighDesc",
  },
];

const USAGE_PURPOSE_KEYS: Readonly<Record<string, TranslationKey>> = {
  coding: "settingsCore.usagePurposeCoding",
  research: "common.research",
  requirements: "common.requirements",
  wiki: "common.wiki",
  setup: "settingsCore.navSetup",
  probe: "settingsCore.usagePurposeProbe",
  learning: "settingsCore.usagePurposeLearning",
};

const trimDecimals = (value: number) =>
  Number.isInteger(value) ? value : Number(value.toFixed(2));
const formatCpu = (cpuMilli: number) => `${trimDecimals(cpuMilli / 1000)} vCPU`;
const formatMemory = (memoryMiB: number) =>
  memoryMiB >= 1024 && memoryMiB % 256 === 0
    ? `${trimDecimals(memoryMiB / 1024)} GiB`
    : `${memoryMiB} MiB`;

export const usd = (nano: string, maximumFractionDigits = 4) =>
  formatCurrency(Number(nano) / 1_000_000_000, "USD", { maximumFractionDigits });
export const usdCap = (amount: number) =>
  formatCurrency(amount, "USD", { maximumFractionDigits: Number.isInteger(amount) ? 0 : 2 });
const tokens = (count: string) => formatNumber(Number(count));

const pillClass = (active: boolean, compact = false) =>
  `inline-flex ${compact ? "h-7 px-2.5" : "h-8 px-3"} min-h-0 items-center rounded-pill border text-xs font-medium transition-colors cursor-pointer disabled:cursor-not-allowed disabled:opacity-45 ${
    active
      ? "border-line-accent bg-accent text-river-deep"
      : "border-line-subtle bg-transparent text-ink-muted hover:text-ink hover:border-line-strong"
  }`;

const presetCardClass = (active: boolean) =>
  `flex flex-col items-start gap-1 p-3.5 rounded-md border text-left transition-all cursor-pointer disabled:cursor-not-allowed disabled:opacity-45 ${
    active
      ? "border-line-accent bg-[color-mix(in_srgb,var(--material-accent)_55%,var(--material-card))] shadow-card"
      : "border-line-subtle bg-[color-mix(in_srgb,var(--material-panel)_35%,transparent)] hover:border-line-strong hover:bg-[color-mix(in_srgb,var(--material-panel)_60%,transparent)]"
  }`;

export type UsageSaveControls = {
  readonly visible: boolean;
  readonly busy: boolean;
  readonly onDiscard: () => void;
  readonly onSave: () => void;
};

export function UsageTable(props: {
  ariaLabel: string;
  headers: readonly string[];
  focusRing?: boolean;
  children: JSX.Element;
}) {
  return (
    <section
      class={
        props.focusRing
          ? "usage-table overflow-auto mt-1 border border-line-subtle rounded-md bg-card shadow-card focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
          : "usage-table overflow-auto mt-1 border border-line-subtle rounded-md bg-card shadow-card"
      }
      aria-label={props.ariaLabel}
      tabindex="0"
    >
      <table class="w-full border-collapse text-sm">
        <thead class="usage-table-head">
          <tr>
            <For each={props.headers}>{(header) => <th>{header}</th>}</For>
          </tr>
        </thead>
        <tbody class="usage-table-body">{props.children}</tbody>
      </table>
    </section>
  );
}

export function UsageTokensCell(props: {
  input: string;
  output: string;
  cacheRead: string;
  cacheWrite: string;
}) {
  return (
    <td class="tabular-nums">
      {tokens(props.input)} / {tokens(props.output)}
      <small>
        {t("settingsCore.usageCacheDetail", {
          read: tokens(props.cacheRead),
          write: tokens(props.cacheWrite),
        })}
      </small>
    </td>
  );
}

export function UsageSpendCell(props: {
  knownNanoUSD: string;
  codingNanoUSD: string;
  agentNanoUSD: string;
  incomplete: boolean;
}) {
  return (
    <td>
      <span class="tabular-nums font-medium">
        {props.incomplete
          ? t("settingsCore.usageEstimateWithUnknown", { amount: usd(props.knownNanoUSD) })
          : usd(props.knownNanoUSD)}
      </span>
      <small>
        {t("common.coding")} {usd(props.codingNanoUSD)} · {t("settingsCore.usageProjectAgent")}{" "}
        {usd(props.agentNanoUSD)}
      </small>
    </td>
  );
}

export function CompactPillGroup<T extends string>(props: {
  label?: string;
  options: ReadonlyArray<{ readonly value: T; readonly label: string }>;
  value: T;
  disabled: boolean;
  ariaPressed?: boolean;
  onChange: (value: T) => void;
}) {
  const renderButtons = () => (
    <div class="flex flex-wrap items-center gap-1.5">
      <For each={props.options}>
        {(option) => (
          <button
            type="button"
            class={pillClass(props.value === option.value, true)}
            aria-pressed={
              props.ariaPressed ? (props.value === option.value ? "true" : "false") : undefined
            }
            disabled={props.disabled}
            onClick={() => props.onChange(option.value)}
          >
            {option.label}
          </button>
        )}
      </For>
    </div>
  );
  return (
    <Show when={props.label} fallback={renderButtons()}>
      {(label) => (
        <div class="grid gap-1.5">
          <span class="text-xs font-medium text-ink">{label()}</span>
          {renderButtons()}
        </div>
      )}
    </Show>
  );
}

function UsageSaveActions(props: { controls: UsageSaveControls; alignEnd?: boolean }) {
  return (
    <Show when={props.controls.visible}>
      <div class={`flex items-center gap-2${props.alignEnd ? " ms-auto" : ""}`}>
        <button
          type="button"
          class="quiet-button"
          disabled={props.controls.busy}
          onClick={() => props.controls.onDiscard()}
        >
          {t("common.discard")}
        </button>
        <button
          type="button"
          class="primary-button"
          disabled={props.controls.busy}
          onClick={() => props.controls.onSave()}
        >
          {props.controls.busy ? t("common.saving") : t("settingsCore.usageSaveChanges")}
        </button>
      </div>
    </Show>
  );
}

function PresetCapPicker(props: {
  presets: readonly (number | null)[];
  value: number | null;
  syncKey: number;
  disabled: boolean;
  formatPreset: (preset: number) => string;
  inputClass: string;
  inputAriaLabel: string;
  inputPlaceholder: string;
  unit?: string | undefined;
  onChange: (value: number | null) => void;
}) {
  const isCustom = (v: number | null) => v !== null && !props.presets.includes(v);
  const [customOpen, setCustomOpen] = createSignal(untrack(() => isCustom(props.value)));
  createChangeEffect(
    () => props.syncKey,
    () => {
      setCustomOpen(isCustom(props.value));
    },
  );
  return (
    <div class="flex flex-wrap items-center gap-1.5">
      <For each={props.presets}>
        {(preset) => (
          <button
            type="button"
            class={pillClass(!customOpen() && props.value === preset)}
            disabled={props.disabled}
            aria-pressed={!customOpen() && props.value === preset ? "true" : "false"}
            onClick={() => {
              setCustomOpen(false);
              props.onChange(preset);
            }}
          >
            {preset === null ? t("settingsCore.usageCapUnlimited") : props.formatPreset(preset)}
          </button>
        )}
      </For>
      <button
        type="button"
        class={pillClass(customOpen())}
        disabled={props.disabled}
        aria-pressed={customOpen() ? "true" : "false"}
        onClick={() => setCustomOpen(true)}
      >
        {t("settingsCore.usageCapCustom")}
      </button>
      <Show when={customOpen()}>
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
            onValueChange={(value) => props.onChange(value === "" ? null : Number(value))}
          />
          <Show when={props.unit}>
            {(unit) => <small class="text-xs text-ink-muted">{unit()}</small>}
          </Show>
        </div>
      </Show>
    </div>
  );
}

function OptionCardGroup<T>(props: {
  label: string;
  hint: string;
  options: readonly OptionItem<T>[];
  value: T;
  disabled: boolean;
  inlineSpec?: boolean;
  onSelect: (value: T) => void;
}) {
  return (
    <div class="grid gap-2">
      <span class="text-sm font-medium text-ink">{props.label}</span>
      <fieldset
        aria-label={props.label}
        class="m-0 p-0 border-0 grid grid-cols-3 gap-2.5 max-[760px]:grid-cols-1"
      >
        <For each={props.options}>
          {(item) => {
            const selected = () => props.value === item.value;
            return (
              <button
                type="button"
                aria-pressed={selected() ? "true" : "false"}
                disabled={props.disabled}
                class={presetCardClass(selected())}
                onClick={() => props.onSelect(item.value)}
              >
                <div class="flex items-center justify-between gap-2 w-full">
                  <strong class="text-sm font-semibold text-ink">{t(item.labelKey)}</strong>
                  <Show when={item.recommended}>
                    <span class="px-1.5 py-0.5 rounded-pill text-[10px] font-medium bg-accent text-river-deep">
                      {t("settingsCore.usageRecommendedTag")}
                    </span>
                  </Show>
                  <Show when={props.inlineSpec}>
                    <span class="font-mono text-[11px] text-ink-muted tabular-nums">
                      {t(item.specKey)}
                    </span>
                  </Show>
                </div>
                <Show when={!props.inlineSpec}>
                  <span class="font-mono text-xs text-ink-muted tabular-nums">
                    {t(item.specKey)}
                  </span>
                </Show>
                <small class="text-xs text-ink-muted leading-snug">{t(item.descKey)}</small>
              </button>
            );
          }}
        </For>
      </fieldset>
      <small class="text-xs text-ink-muted">{props.hint}</small>
    </div>
  );
}

function UsageMetricTile(props: { label: string; amount: string; subtitle: string }) {
  return (
    <section class="grid gap-1 px-4 py-3 border border-line-subtle rounded-sm bg-[color-mix(in_srgb,var(--material-panel)_50%,transparent)]">
      <span class="text-xs font-medium text-ink-muted">{props.label}</span>
      <strong class="text-xl font-semibold tabular-nums tracking-[var(--tracking-tight)]">
        {props.amount}
      </strong>
      <small class="text-xs text-ink-muted">{props.subtitle}</small>
    </section>
  );
}

function UsageCapSettingRow(props: {
  title: string;
  description: string;
  extra?: JSX.Element;
  presets: readonly (number | null)[];
  value: number | null;
  syncKey: number;
  disabled: boolean;
  formatPreset: (preset: number) => string;
  inputClass: string;
  inputAriaLabel: string;
  inputPlaceholder: string;
  unit?: string | undefined;
  onChange: (value: number | null) => void;
}) {
  return (
    <div class="settings-row flex-wrap gap-3">
      <div class="settings-row-copy">
        <strong>{props.title}</strong>
        <small>{props.description}</small>
        {props.extra}
      </div>
      <PresetCapPicker
        presets={props.presets}
        value={props.value}
        syncKey={props.syncKey}
        disabled={props.disabled}
        formatPreset={props.formatPreset}
        inputClass={props.inputClass}
        inputAriaLabel={props.inputAriaLabel}
        inputPlaceholder={props.inputPlaceholder}
        unit={props.unit}
        onChange={props.onChange}
      />
    </div>
  );
}

const BLOCKED_KIND_KEYS: Readonly<Record<SpendingCapScope, TranslationKey>> = {
  "installation-user": "settingsCore.usageBlockedPersonal",
  "project-member": "settingsCore.usageBlockedProjectMember",
  project: "settingsCore.usageBlockedProject",
  installation: "settingsCore.usageBlockedInstallation",
};

function blockedMessage(reason: string | null, kind: SpendingCapScope | null): string {
  if (reason === "accounting-incomplete") return t("settingsCore.usageBlockedAccounting");
  return t(kind ? BLOCKED_KIND_KEYS[kind] : "settingsCore.usageBlockedAllowance");
}

export function UsageSpendingCard(props: {
  value: UsageSettingsView;
  primaryScope: UsageSettingsView["scopes"][number] | undefined;
  activeProjectID: string | undefined;
  policy: ExecutionPolicy;
  syncKey: number;
  disabled: boolean;
  saveControls: UsageSaveControls;
  onOpenPrices: () => void;
  onPatchPolicy: (patch: Partial<ExecutionPolicy>) => void;
}) {
  return (
    <SettingsCard
      title={t("settingsCore.usageMonthlyTitle")}
      description={t("settingsCore.usageMonthlyDescription", {
        month: props.value.selectedMonth,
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
          <UsageSaveActions controls={props.saveControls} />
        </div>
      }
    >
      <Show when={!props.value.isCurrentMonth}>
        <p class="m-0 rounded-sm border border-line-subtle bg-panel px-3 py-2 text-xs text-ink-muted">
          {t("settingsCore.usageHistoricalBanner", { month: props.value.selectedMonth })}
        </p>
      </Show>
      <div class="usage-totals grid grid-cols-[repeat(3,minmax(0,1fr))] gap-3 max-[760px]:grid-cols-[minmax(0,1fr)]">
        <UsageMetricTile
          label={t("settingsCore.usageTotalLlm")}
          amount={usd(props.value.totalSpend.knownNanoUSD)}
          subtitle={
            props.primaryScope?.warning
              ? t("settingsCore.usageAllowanceWarning")
              : t("settingsCore.usageTotalLlmSubtitle")
          }
        />
        <UsageMetricTile
          label={t("common.coding")}
          amount={usd(props.value.totalSpend.codingNanoUSD)}
          subtitle={t("settingsCore.usageImplementationRuns")}
        />
        <UsageMetricTile
          label={t("settingsCore.usageProjectAgent")}
          amount={usd(props.value.totalSpend.agentNanoUSD)}
          subtitle={t("settingsCore.usageProjectAgentSubtitle")}
        />
      </div>
      <Show
        when={
          props.value.summary.some((row) => row.incomplete) ||
          props.primaryScope?.incomplete ||
          props.value.totalSpend.incomplete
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
          class="usage-note text-danger text-xs leading-[var(--leading-body)] m-0 font-medium"
        >
          {blockedMessage(props.value.reason, props.value.blockingKind)}
        </p>
      </Show>
      <div class="settings-rows shadow-none! bg-[color-mix(in_srgb,var(--material-panel)_35%,transparent)]!">
        <UsageCapSettingRow
          title={t("settingsCore.usageSpendingCapLabel")}
          description={t("settingsCore.usageSpendingCapDesc")}
          extra={
            <Show when={props.value.effective.spendingUSD !== null}>
              <small>
                {t("settingsCore.usageResets", {
                  when: props.primaryScope?.reset
                    ? formatDate(props.primaryScope.reset)
                    : t("settingsCore.usageNextCalendarMonth"),
                })}
              </small>
            </Show>
          }
          presets={SPENDING_PRESETS}
          value={props.policy.spendingUSD}
          syncKey={props.syncKey}
          disabled={props.disabled}
          formatPreset={usdCap}
          inputClass="w-24!"
          inputAriaLabel={t("settingsCore.usageFieldSpendingUsd")}
          inputPlaceholder="100"
          unit="USD"
          onChange={(spendingUSD) => props.onPatchPolicy({ spendingUSD })}
        />
        <UsageCapSettingRow
          title={t("settingsCore.usageDefaultUserCapLabel")}
          description={
            props.activeProjectID
              ? t("settingsCore.usageDefaultUserCapProjectDesc")
              : t("settingsCore.usageDefaultUserCapKabiroDesc")
          }
          presets={DEFAULT_USER_PRESETS}
          value={props.policy.defaultUserUSD}
          syncKey={props.syncKey}
          disabled={props.disabled}
          formatPreset={usdCap}
          inputClass="w-24!"
          inputAriaLabel={t("settingsCore.usageFieldDefaultUserUsd")}
          inputPlaceholder="100"
          unit="USD"
          onChange={(defaultUserUSD) => props.onPatchPolicy({ defaultUserUSD })}
        />
      </div>
    </SettingsCard>
  );
}

function QuotaNumberField(props: {
  label: string;
  unit: string;
  step: string;
  value: number | null;
  placeholder?: string;
  disabled: boolean;
  onChange: (value: string) => void;
}) {
  return (
    <label class="grid gap-1.5 text-xs font-medium text-ink">
      {props.label}
      <div class="flex items-center gap-2">
        <Input
          type="number"
          min="0"
          step={props.step}
          disabled={props.disabled}
          value={props.value == null ? "" : String(props.value)}
          placeholder={props.placeholder}
          onValueChange={props.onChange}
        />
        <small class="shrink-0">{props.unit}</small>
      </div>
    </label>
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
    const items = draft()
      .split(/[\s,]+/)
      .map(normalizeEgressEntry)
      .filter(Boolean);
    if (!items.length) return;
    const merged = [...new Set([...props.hosts, ...items])];
    if (items.some((host) => !isAllowedEgressHostname(host)) || merged.length > 64) {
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
              <span class="inline-flex items-center gap-1.5 h-7 px-2.5 rounded-pill border border-line-subtle bg-panel font-mono text-xs text-ink-muted">
                <span>{host}</span>
                <span class="font-sans text-[10px] opacity-75">
                  · {t("settingsCore.modelsSourceKabiro")}
                </span>
              </span>
            )}
          </For>
          <For each={props.hosts}>
            {(host) => (
              <span class="inline-flex items-center gap-1.5 h-7 pl-2.5 pr-1.5 rounded-pill border border-line-accent bg-accent font-mono text-xs text-ink">
                <span>{host}</span>
                <Show when={!props.disabled}>
                  <button
                    type="button"
                    aria-label={t("settingsCore.usageEgressHostsRemoveAria", { host })}
                    class="inline-grid size-4 place-items-center rounded-full text-ink-muted hover:text-ink cursor-pointer border-0 bg-transparent p-0"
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

export function UsageComputeCard(props: {
  value: UsageSettingsView;
  policy: ExecutionPolicy;
  timezone: string;
  activeProjectID: string | undefined;
  syncKey: number;
  disabled: boolean;
  saveControls: UsageSaveControls;
  onPatchPolicy: (patch: Partial<ExecutionPolicy>) => void;
  onTimezoneChange: (value: string) => void;
}) {
  const [advancedOpen, setAdvancedOpen] = createSignal(false);
  createChangeEffect(
    () => props.activeProjectID,
    () => {
      setAdvancedOpen(false);
    },
  );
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
              onClick={() => setAdvancedOpen((open) => !open)}
            >
              {advancedOpen()
                ? t("settingsCore.usageAdvancedQuotasHide")
                : t("settingsCore.usageAdvancedQuotasShow")}
            </button>
          </Show>
          <UsageSaveActions controls={props.saveControls} alignEnd />
        </div>
      }
    >
      <div class="grid gap-5">
        <OptionCardGroup
          label={t("settingsCore.usageComputeTier")}
          hint={t("settingsCore.usageComputeTierHint")}
          options={COMPUTE_TIERS}
          value={props.policy.computeTier}
          disabled={props.disabled}
          onSelect={(computeTier) => props.onPatchPolicy({ computeTier })}
        />
        <OptionCardGroup
          label={t("settingsCore.usageOvercommitPercent")}
          hint={t("settingsCore.usageOvercommitHint")}
          options={PACKING_MODES}
          value={props.policy.overcommitPercent}
          disabled={props.disabled}
          inlineSpec
          onSelect={(overcommitPercent) => props.onPatchPolicy({ overcommitPercent })}
        />
        <div class="settings-rows shadow-none! bg-[color-mix(in_srgb,var(--material-panel)_35%,transparent)]!">
          <UsageCapSettingRow
            title={t("settingsCore.usageParallelSandboxesLabel")}
            description={t("settingsCore.usageParallelSandboxesDesc")}
            presets={SANDBOX_PRESETS}
            value={props.policy.sandboxes}
            syncKey={props.syncKey}
            disabled={props.disabled}
            formatPreset={String}
            inputClass="w-20!"
            inputAriaLabel={t("settingsCore.usageFieldSandboxes")}
            inputPlaceholder="5"
            onChange={(sandboxes) => props.onPatchPolicy({ sandboxes })}
          />
        </div>
        <UsageEgressAllowlist
          hosts={props.policy.egressHosts}
          inheritedHosts={props.activeProjectID ? props.value.kabiro.egressHosts : []}
          disabled={props.disabled}
          onChange={(egressHosts) => props.onPatchPolicy({ egressHosts })}
        />
        <Show when={advancedOpen() && props.value.canEdit}>
          <div class="grid grid-cols-2 gap-3 p-3.5 rounded-md border border-line-subtle bg-panel max-[760px]:grid-cols-1">
            <QuotaNumberField
              label={t("settingsCore.usageFieldCpu")}
              unit="mCPU"
              step="250"
              value={props.policy.cpuMilli}
              placeholder={t("common.disabled")}
              disabled={props.disabled}
              onChange={(v) => props.onPatchPolicy({ cpuMilli: v === "" ? null : Number(v) })}
            />
            <QuotaNumberField
              label={t("settingsCore.usageFieldMemory")}
              unit="MiB"
              step="256"
              value={props.policy.memoryMiB}
              placeholder={t("common.disabled")}
              disabled={props.disabled}
              onChange={(v) => props.onPatchPolicy({ memoryMiB: v === "" ? null : Number(v) })}
            />
            <Show when={!props.activeProjectID}>
              <label class="grid gap-1.5 text-xs font-medium text-ink">
                {t("settingsCore.usageInstallationTimezone")}
                <Input
                  disabled={props.disabled}
                  value={props.timezone}
                  onValueChange={props.onTimezoneChange}
                />
              </label>
            </Show>
          </div>
        </Show>
      </div>
    </SettingsCard>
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
        <UsageTable
          ariaLabel={t("settingsCore.usageModelTableAria")}
          focusRing
          headers={[
            t("common.model"),
            t("settingsCore.usageColWork"),
            t("settingsCore.usageColInputOutput"),
            t("settingsCore.usageColEstimate"),
          ]}
        >
          <For each={props.value.summary}>
            {(row) => {
              const purposeKey = USAGE_PURPOSE_KEYS[row.purpose];
              return (
                <tr>
                  <td>
                    {row.model}
                    <small>{row.provider}</small>
                  </td>
                  <td class="usage-label capitalize">{purposeKey ? t(purposeKey) : row.purpose}</td>
                  <UsageTokensCell
                    input={row.input}
                    output={row.output}
                    cacheRead={row.cacheRead}
                    cacheWrite={row.cacheWrite}
                  />
                  <td class="tabular-nums">
                    {row.incomplete
                      ? t("settingsCore.usageEstimateWithUnknown", {
                          amount: usd(row.knownNanoUSD),
                        })
                      : usd(row.knownNanoUSD)}
                  </td>
                </tr>
              );
            }}
          </For>
        </UsageTable>
      </SettingsCard>
    </Show>
  );
}
