import { createEffect, createMemo, createSignal, For, Show, untrack } from "solid-js";
import {
  type ComputeTier,
  type ExecutionPolicy,
  executionPolicy,
} from "#domain/conversation/execution-policy";
import type { currentComputeView, UsageSettingsView } from "#domain/conversation/usage-view";
import { plainErrorMessage } from "../command-error";
import {
  formatCurrency,
  formatDate,
  formatDateTime,
  formatNumber,
  formatPlural,
  formatTime,
  type TranslationKey,
  t,
} from "../i18n/client";
import { serverCall } from "../server-functions/result";
import { getCurrentCompute, getUsage, saveUsage } from "../server-functions/usage";
import {
  SettingsAuthorityBadge,
  SettingsCard,
  SettingsCardSkeleton,
  type SettingsScopeOption,
  SettingsScopeTabs,
} from "../ui/settings-controls";
import { SettingsDialog } from "../ui/settings-dialog";
import { observeKabiroRead } from "../zero/reads";
import { ContractPrices } from "./contract-prices";

function formatCpu(cpuMilli: number): string {
  const cores = cpuMilli / 1000;
  return `${Number.isInteger(cores) ? cores : Number(cores.toFixed(2))} vCPU`;
}

function formatMemory(memoryMiB: number): string {
  if (memoryMiB >= 1024 && memoryMiB % 256 === 0) {
    const gib = memoryMiB / 1024;
    return `${Number.isInteger(gib) ? gib : Number(gib.toFixed(2))} GiB`;
  }
  return `${memoryMiB} MiB`;
}

const SPENDING_PRESETS = [null, 50, 200, 500] as const;
const SANDBOX_PRESETS = [null, 2, 5, 10] as const;

const COMPUTE_TIERS: ReadonlyArray<{
  readonly value: ComputeTier;
  readonly labelKey: TranslationKey;
  readonly specKey: TranslationKey;
  readonly descKey: TranslationKey;
  readonly recommended?: boolean;
}> = [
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

const PACKING_MODES: ReadonlyArray<{
  readonly value: 100 | 150 | 200;
  readonly labelKey: TranslationKey;
  readonly specKey: TranslationKey;
  readonly descKey: TranslationKey;
}> = [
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

const usd = (nano: string) =>
  formatCurrency(Number(nano) / 1_000_000_000, "USD", { maximumFractionDigits: 4 });
const tokens = (count: string) => formatNumber(Number(count));

const USAGE_PURPOSE_KEYS: Readonly<Record<string, TranslationKey>> = {
  coding: "settingsCore.usagePurposeCoding",
  research: "settingsCore.usagePurposeResearch",
  requirements: "settingsCore.usagePurposeRequirements",
  wiki: "settingsCore.usagePurposeWiki",
  setup: "settingsCore.usagePurposeSetup",
  probe: "settingsCore.usagePurposeProbe",
  learning: "settingsCore.usagePurposeLearning",
};

const COMPUTE_KIND_KEYS: Readonly<Record<string, TranslationKey>> = {
  development: "settingsCore.usageComputeKindDevelopment",
  personal: "settingsCore.usageComputeKindPersonal",
  ticket: "settingsCore.usageComputeKindTicket",
  staging: "settingsCore.usageComputeKindStaging",
  verification: "settingsCore.usageComputeKindVerification",
  publication: "settingsCore.usageComputeKindPublication",
};

function localizeUsagePurpose(purpose: string): string {
  const key = USAGE_PURPOSE_KEYS[purpose];
  return key ? t(key) : purpose;
}

function localizeComputeKind(kind: string): string {
  const key = COMPUTE_KIND_KEYS[kind];
  return t(key ?? "settingsCore.usageComputeKindSandbox");
}

function samePolicy(left: ExecutionPolicy, right: ExecutionPolicy) {
  return (
    left.codingUSD === right.codingUSD &&
    left.finishPercent === right.finishPercent &&
    left.sandboxes === right.sandboxes &&
    left.cpuMilli === right.cpuMilli &&
    left.memoryMiB === right.memoryMiB &&
    left.computeTier === right.computeTier &&
    left.overcommitPercent === right.overcommitPercent
  );
}

export function UsageSettings(props: {
  projectID?: string | undefined;
  project?: { id: string; name: string } | undefined;
  systemManager?: boolean | undefined;
}) {
  const effectiveProjectID = () => props.project?.id ?? props.projectID;
  const canSwitchScope = () => Boolean(effectiveProjectID() && props.systemManager);
  const [selectedScope, setSelectedScope] = createSignal<"project" | "system">(
    untrack(() => (effectiveProjectID() ? "project" : "system")),
  );
  createEffect(
    () => [effectiveProjectID(), props.systemManager] as const,
    ([projectID, systemManager]) => {
      if (!projectID && systemManager) setSelectedScope("system");
      else if (projectID && !systemManager) setSelectedScope("project");
    },
  );
  const activeProjectID = () => (selectedScope() === "project" ? effectiveProjectID() : undefined);

  const [view, setView] = createSignal<UsageSettingsView>();
  const [compute, setCompute] = createSignal<ReturnType<typeof currentComputeView.parse>>();
  const [policy, setPolicy] = createSignal<ExecutionPolicy>(executionPolicy.parse({}));
  const [savedPolicy, setSavedPolicy] = createSignal<ExecutionPolicy>(executionPolicy.parse({}));
  const [timezone, setTimezone] = createSignal("UTC");
  const [customCapOpen, setCustomCapOpen] = createSignal(false);
  const [customSandboxesOpen, setCustomSandboxesOpen] = createSignal(false);
  const [advancedOpen, setAdvancedOpen] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  const [notice, setNotice] = createSignal("");
  const [attempt, setAttempt] = createSignal(0);
  const [pricesOpen, setPricesOpen] = createSignal(false);
  let epoch = 0;
  const [hasRetry, setHasRetry] = createSignal(false);
  let retry:
    | { commandID: string; version: number; policy: ExecutionPolicy; timezone?: string }
    | undefined;
  const scope = () => activeProjectID() ?? null;
  const usageRead = createMemo(() => {
    const target = scope();
    attempt();
    return serverCall(getUsage({ data: [target] })).then(
      (value) => ({ target, ok: true as const, value }),
      (cause) => ({
        target,
        ok: false as const,
        message:
          cause instanceof Error
            ? plainErrorMessage(cause.message)
            : t("settingsCore.usageUnavailable"),
      }),
    );
  });

  function initialPolicyFor(value: UsageSettingsView): ExecutionPolicy {
    return activeProjectID()
      ? (value.project ??
          executionPolicy.parse({
            finishPercent: value.kabiro.finishPercent,
            computeTier: value.kabiro.computeTier,
            overcommitPercent: value.kabiro.overcommitPercent,
          }))
      : value.kabiro;
  }

  function publish(value: UsageSettingsView) {
    const baseline = initialPolicyFor(value);
    setView(value);
    setSavedPolicy(baseline);
    setPolicy(baseline);
    setTimezone(value.timezone);
    setCustomCapOpen(
      baseline.codingUSD !== null &&
        !SPENDING_PRESETS.includes(baseline.codingUSD as (typeof SPENDING_PRESETS)[number]),
    );
    setCustomSandboxesOpen(
      baseline.sandboxes !== null &&
        !SANDBOX_PRESETS.includes(baseline.sandboxes as (typeof SANDBOX_PRESETS)[number]),
    );
  }

  createEffect(scope, (target) => {
    const current = ++epoch;
    let disposed = false;
    setView(undefined);
    setCompute(undefined);
    setError("");
    setNotice("");
    setAdvancedOpen(false);
    setPricesOpen(false);
    retry = undefined;
    setHasRetry(false);
    setBusy(false);
    let refreshing = false;
    const refresh = async () => {
      if (refreshing) return;
      refreshing = true;
      try {
        const value = await serverCall(getCurrentCompute({ data: [target] }));
        if (!disposed && current === epoch) setCompute(value);
      } catch {
        if (!disposed && current === epoch) setCompute(undefined);
      } finally {
        refreshing = false;
      }
    };
    void refresh();
    const onVisible = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      disposed = true;
      document.removeEventListener("visibilitychange", onVisible);
    };
  });
  observeKabiroRead(
    () => {
      const projectID = activeProjectID();
      return projectID ? { projectId: projectID, scope: "lifecycle", resourceId: projectID } : null;
    },
    async () => {
      const target = scope();
      try {
        setCompute(await serverCall(getCurrentCompute({ data: [target] })));
      } catch {
        /* Keep last known compute snapshot on transient read failure */
      }
    },
  );
  createEffect(
    () => [usageRead(), scope()] as const,
    ([result, current]) => {
      if (result.target !== current) return;
      if (result.ok) publish(result.value);
      else setError(result.message);
    },
  );

  const isDirty = createMemo(() => {
    const current = view();
    if (!current?.canEdit) return false;
    if (!samePolicy(policy(), savedPolicy())) return true;
    if (!activeProjectID() && timezone() !== current.timezone) return true;
    return false;
  });

  function discardChanges() {
    const current = view();
    if (!current || hasRetry()) return;
    publish(current);
    setError("");
    setNotice("");
  }

  async function save(event?: Event) {
    event?.preventDefault();
    const current = view();
    if (!current?.canEdit || busy()) return;
    const generation = epoch;
    if (!retry) {
      retry = {
        commandID: crypto.randomUUID(),
        version: current.version,
        policy: policy(),
        ...(!activeProjectID() ? { timezone: timezone() } : {}),
      };
      setHasRetry(true);
    }
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await serverCall(saveUsage({ data: [scope(), retry] }));
      const value = await serverCall(getUsage({ data: [scope()] }));
      if (generation !== epoch) return;
      retry = undefined;
      setHasRetry(false);
      publish(value);
      setNotice(t("settingsCore.usageSaved"));
    } catch (cause) {
      if (generation === epoch) {
        const status =
          typeof cause === "object" && cause !== null && "status" in cause
            ? Number((cause as { status?: unknown }).status)
            : 0;
        if (status >= 400 && status < 500) {
          retry = undefined;
          setHasRetry(false);
        }
        setError(
          cause instanceof Error
            ? plainErrorMessage(cause.message)
            : t("settingsCore.usageSaveFailed"),
        );
      }
    } finally {
      if (generation === epoch) setBusy(false);
    }
  }

  const coding = () => view()?.scopes.find((s) => s.scope === (activeProjectID() ?? null));

  const scopeOptions = createMemo((): SettingsScopeOption<"project" | "system">[] => {
    const items: SettingsScopeOption<"project" | "system">[] = [];
    if (effectiveProjectID()) {
      items.push({
        id: "project",
        label: t("settingsCore.navGroupProject", {
          name: props.project?.name ?? t("settingsCore.usageActiveProjectFallback"),
        }),
      });
    }
    if (props.systemManager || !effectiveProjectID()) {
      items.push({ id: "system", label: t("settingsCore.usageScopeKabiro") });
    }
    return items;
  });

  const authority = () => {
    const current = view();
    if (!activeProjectID()) {
      return {
        label: t("settingsCore.authorityKabiroAdmin"),
        tone: "system" as const,
        detail: t("settingsCore.usageAuthorityKabiroDetail"),
      };
    }
    if (!current) {
      return {
        label: t("common.loading"),
        tone: "readonly" as const,
        detail: t("settingsCore.usageAuthorityLoadingDetail"),
      };
    }
    if (!current.canEdit) {
      return {
        label: t("settingsCore.usageAuthorityViewOnlyLabel"),
        tone: "readonly" as const,
        detail: t("settingsCore.usageAuthorityViewOnlyDetail"),
      };
    }
    return {
      label: t("settingsCore.usageAuthorityProjectLabel"),
      tone: "project" as const,
      detail: t("settingsCore.usageAuthorityProjectDetail"),
    };
  };

  const disabled = () => !view()?.canEdit || busy() || hasRetry();

  const pillClass = (active: boolean) =>
    `inline-flex h-8 min-h-0 items-center px-3 rounded-pill border text-xs font-medium transition-colors cursor-pointer disabled:cursor-not-allowed disabled:opacity-45 ${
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

  return (
    <section
      class="usage-settings grid gap-4 min-w-0 max-[760px]:px-4 [&>section]:min-w-0 [&_small]:text-xs [&_small]:text-ink-muted"
      aria-label={t("settingsCore.navUsageLimits")}
    >
      <div class="settings-scope-bar">
        <Show when={canSwitchScope()}>
          <SettingsScopeTabs
            label={t("settingsCore.usageScopeLabel")}
            options={scopeOptions()}
            value={selectedScope()}
            onChange={(next) => setSelectedScope(next)}
          />
        </Show>
        <div class="settings-scope-bar-controls">
          <SettingsAuthorityBadge
            label={authority().label}
            tone={authority().tone}
            detail={authority().detail}
          />
        </div>
      </div>

      <Show when={error() && !view()}>
        <div class="usage-load-error grid gap-2 justify-items-start [&_p]:m-0">
          <p role="alert">{error()}</p>
          <button
            type="button"
            class="quiet-button justify-self-start"
            onClick={() => {
              setError("");
              setAttempt((count) => count + 1);
            }}
          >
            {t("settingsCore.usageReloadButton")}
          </button>
        </div>
      </Show>
      <Show when={error() && view()}>
        <p role="alert" class="m-0 text-sm text-danger">
          {error()}
        </p>
      </Show>
      <Show when={notice()}>
        <p
          role="status"
          class="usage-note text-ink-muted text-xs leading-[var(--leading-body)] m-0"
        >
          {notice()}
        </p>
      </Show>

      <Show
        when={view()}
        fallback={
          <Show when={!error()}>
            <SettingsCardSkeleton rows={3} hasFooter label={t("settingsCore.usageLoading")} />
          </Show>
        }
      >
        {(value) => (
          <>
            <SettingsCard
              title={t("settingsCore.usageMonthlyTitle")}
              description={t("settingsCore.usageMonthlyDescription", {
                timezone: value().timezone,
              })}
              footerHint={t("settingsCore.usageMonthlyFooterHint")}
              footer={
                <div class="flex flex-wrap items-center gap-2">
                  <Show when={!activeProjectID() && value().canEdit}>
                    <button type="button" class="quiet-button" onClick={() => setPricesOpen(true)}>
                      {t("settingsCore.usageContractPrices")}
                    </button>
                  </Show>
                  <Show when={value().canEdit && (isDirty() || hasRetry())}>
                    <Show when={!hasRetry()}>
                      <button
                        type="button"
                        class="quiet-button"
                        disabled={busy()}
                        onClick={discardChanges}
                      >
                        {t("settingsCore.usageDiscardChanges")}
                      </button>
                    </Show>
                    <button
                      type="button"
                      class="primary-button"
                      disabled={busy()}
                      onClick={() => void save()}
                    >
                      {busy()
                        ? t("common.saving")
                        : hasRetry()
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
                    {usd(coding()?.knownNanoUSD ?? "0")}
                  </strong>
                  <small class="text-xs text-ink-muted">
                    {coding()?.warning
                      ? t("settingsCore.usageAllowanceWarning")
                      : t("settingsCore.usageImplementationRuns")}
                  </small>
                </section>
                <section class="grid gap-1 px-4 py-3 border border-line-subtle rounded-sm bg-[color-mix(in_srgb,var(--material-panel)_50%,transparent)]">
                  <span class="text-xs font-medium text-ink-muted">
                    {t("settingsCore.usageProjectAgent")}
                  </span>
                  <strong class="text-xl font-semibold tabular-nums tracking-[var(--tracking-tight)]">
                    {usd(value().projectAgentTotal.knownNanoUSD)}
                  </strong>
                  <small class="text-xs text-ink-muted">
                    {t("settingsCore.usageProjectAgentSubtitle")}
                  </small>
                </section>
              </div>
              <Show
                when={
                  value().summary.some((row) => row.incomplete) ||
                  coding()?.incomplete ||
                  value().projectAgentTotal.incomplete
                }
              >
                <p
                  class="usage-note text-ink-muted text-xs leading-[var(--leading-body)] m-0"
                  role="status"
                >
                  {t("settingsCore.usagePartialEstimate")}
                </p>
              </Show>
              <Show when={!value().allowed}>
                <p
                  role="status"
                  class="usage-note text-ink-muted text-xs leading-[var(--leading-body)] m-0"
                >
                  {value().reason === "accounting-incomplete"
                    ? t("settingsCore.usageBlockedAccounting")
                    : t("settingsCore.usageBlockedAllowance")}
                </p>
              </Show>

              <div class="settings-rows shadow-none! bg-[color-mix(in_srgb,var(--material-panel)_35%,transparent)]!">
                <div class="settings-row flex-wrap gap-3">
                  <div class="settings-row-copy">
                    <strong>{t("settingsCore.usageSpendingCapLabel")}</strong>
                    <small>{t("settingsCore.usageSpendingCapDesc")}</small>
                    <Show when={value().effective.codingUSD !== null}>
                      <small>
                        {t("settingsCore.usageResets", {
                          when: coding()?.reset
                            ? formatDate(coding()?.reset ?? "")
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
                          class={pillClass(!customCapOpen() && policy().codingUSD === preset)}
                          disabled={disabled()}
                          aria-pressed={
                            !customCapOpen() && policy().codingUSD === preset ? "true" : "false"
                          }
                          onClick={() => {
                            setCustomCapOpen(false);
                            setPolicy((prev) => ({ ...prev, codingUSD: preset }));
                          }}
                        >
                          {preset === null ? t("settingsCore.usageCapUnlimited") : `$${preset}`}
                        </button>
                      )}
                    </For>
                    <button
                      type="button"
                      class={pillClass(customCapOpen())}
                      disabled={disabled()}
                      aria-pressed={customCapOpen() ? "true" : "false"}
                      onClick={() => setCustomCapOpen(true)}
                    >
                      {t("settingsCore.usageCapCustom")}
                    </button>
                    <Show when={customCapOpen()}>
                      <div class="flex items-center gap-1.5">
                        <input
                          type="number"
                          min="0"
                          step="1"
                          class="w-24!"
                          aria-label={t("settingsCore.usageFieldCodingUsd")}
                          value={policy().codingUSD ?? ""}
                          placeholder="100"
                          disabled={disabled()}
                          onInput={(event) =>
                            setPolicy((prev) => ({
                              ...prev,
                              codingUSD:
                                event.currentTarget.value === ""
                                  ? null
                                  : Number(event.currentTarget.value),
                            }))
                          }
                        />
                        <small class="text-xs text-ink-muted">USD</small>
                      </div>
                    </Show>
                  </div>
                </div>
              </div>
            </SettingsCard>

            <SettingsCard
              title={t("settingsCore.usageComputeTitle")}
              description={formatPlural(
                value().allocation.sandboxes,
                {
                  one: "settingsCore.usageComputeDescriptionOne",
                  other: "settingsCore.usageComputeDescriptionOther",
                },
                {
                  cpu: formatCpu(value().allocation.cpuMilli),
                  memory: formatMemory(value().allocation.memoryMiB),
                },
              )}
              footer={
                <div class="flex flex-wrap items-center justify-between gap-2 w-full">
                  <Show when={value().canEdit}>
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
                  <Show when={value().canEdit && (isDirty() || hasRetry())}>
                    <div class="flex items-center gap-2 ms-auto">
                      <Show when={!hasRetry()}>
                        <button
                          type="button"
                          class="quiet-button"
                          disabled={busy()}
                          onClick={discardChanges}
                        >
                          {t("settingsCore.usageDiscardChanges")}
                        </button>
                      </Show>
                      <button
                        type="button"
                        class="primary-button"
                        disabled={busy()}
                        onClick={() => void save()}
                      >
                        {busy()
                          ? t("common.saving")
                          : hasRetry()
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
                    <span class="text-sm font-medium text-ink">
                      {t("settingsCore.usageComputeTier")}
                    </span>
                  </div>
                  <fieldset
                    aria-label={t("settingsCore.usageComputeTier")}
                    class="m-0 p-0 border-0 grid grid-cols-3 gap-2.5 max-[760px]:grid-cols-1"
                  >
                    <For each={COMPUTE_TIERS}>
                      {(tier) => {
                        const selected = () => policy().computeTier === tier.value;
                        return (
                          <button
                            type="button"
                            aria-pressed={selected() ? "true" : "false"}
                            disabled={disabled()}
                            class={presetCardClass(selected())}
                            onClick={() =>
                              setPolicy((prev) => ({ ...prev, computeTier: tier.value }))
                            }
                          >
                            <div class="flex items-center justify-between gap-2 w-full">
                              <strong class="text-sm font-semibold text-ink">
                                {t(tier.labelKey)}
                              </strong>
                              <Show when={tier.recommended}>
                                <span class="px-1.5 py-0.5 rounded-pill text-[10px] font-medium bg-accent text-river-deep">
                                  {t("settingsCore.usageRecommendedTag")}
                                </span>
                              </Show>
                            </div>
                            <span class="font-mono text-xs text-ink-muted tabular-nums">
                              {t(tier.specKey)}
                            </span>
                            <small class="text-xs text-ink-muted leading-snug">
                              {t(tier.descKey)}
                            </small>
                          </button>
                        );
                      }}
                    </For>
                  </fieldset>
                  <small class="text-xs text-ink-muted">
                    {t("settingsCore.usageComputeTierHint")}
                  </small>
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
                        const selected = () => policy().overcommitPercent === mode.value;
                        return (
                          <button
                            type="button"
                            aria-pressed={selected() ? "true" : "false"}
                            disabled={disabled()}
                            class={presetCardClass(selected())}
                            onClick={() =>
                              setPolicy((prev) => ({ ...prev, overcommitPercent: mode.value }))
                            }
                          >
                            <div class="flex items-center justify-between gap-2 w-full">
                              <strong class="text-sm font-semibold text-ink">
                                {t(mode.labelKey)}
                              </strong>
                              <span class="font-mono text-[11px] text-ink-muted tabular-nums">
                                {t(mode.specKey)}
                              </span>
                            </div>
                            <small class="text-xs text-ink-muted leading-snug">
                              {t(mode.descKey)}
                            </small>
                          </button>
                        );
                      }}
                    </For>
                  </fieldset>
                  <small class="text-xs text-ink-muted">
                    {t("settingsCore.usageOvercommitHint")}
                  </small>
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
                              !customSandboxesOpen() && policy().sandboxes === preset,
                            )}
                            disabled={disabled()}
                            aria-pressed={
                              !customSandboxesOpen() && policy().sandboxes === preset
                                ? "true"
                                : "false"
                            }
                            onClick={() => {
                              setCustomSandboxesOpen(false);
                              setPolicy((prev) => ({ ...prev, sandboxes: preset }));
                            }}
                          >
                            {preset === null ? t("settingsCore.usageCapUnlimited") : String(preset)}
                          </button>
                        )}
                      </For>
                      <button
                        type="button"
                        class={pillClass(customSandboxesOpen())}
                        disabled={disabled()}
                        aria-pressed={customSandboxesOpen() ? "true" : "false"}
                        onClick={() => setCustomSandboxesOpen(true)}
                      >
                        {t("settingsCore.usageCapCustom")}
                      </button>
                      <Show when={customSandboxesOpen()}>
                        <input
                          type="number"
                          min="0"
                          step="1"
                          class="w-20!"
                          aria-label={t("settingsCore.usageFieldSandboxes")}
                          value={policy().sandboxes ?? ""}
                          placeholder="5"
                          disabled={disabled()}
                          onInput={(event) =>
                            setPolicy((prev) => ({
                              ...prev,
                              sandboxes:
                                event.currentTarget.value === ""
                                  ? null
                                  : Number(event.currentTarget.value),
                            }))
                          }
                        />
                      </Show>
                    </div>
                  </div>
                </div>

                <Show when={advancedOpen() && value().canEdit}>
                  <div class="grid grid-cols-2 gap-3 p-3.5 rounded-md border border-line-subtle bg-[color-mix(in_srgb,var(--material-panel)_40%,transparent)] max-[760px]:grid-cols-1">
                    <label class="grid gap-1.5 text-xs font-medium text-ink">
                      {t("settingsCore.usageFieldCpu")}
                      <div class="flex items-center gap-2">
                        <input
                          type="number"
                          min="0"
                          step="250"
                          disabled={disabled()}
                          value={policy().cpuMilli ?? ""}
                          placeholder={t("common.disabled")}
                          onInput={(event) =>
                            setPolicy((prev) => ({
                              ...prev,
                              cpuMilli:
                                event.currentTarget.value === ""
                                  ? null
                                  : Number(event.currentTarget.value),
                            }))
                          }
                        />
                        <small class="shrink-0">mCPU</small>
                      </div>
                    </label>
                    <label class="grid gap-1.5 text-xs font-medium text-ink">
                      {t("settingsCore.usageFieldMemory")}
                      <div class="flex items-center gap-2">
                        <input
                          type="number"
                          min="0"
                          step="256"
                          disabled={disabled()}
                          value={policy().memoryMiB ?? ""}
                          placeholder={t("common.disabled")}
                          onInput={(event) =>
                            setPolicy((prev) => ({
                              ...prev,
                              memoryMiB:
                                event.currentTarget.value === ""
                                  ? null
                                  : Number(event.currentTarget.value),
                            }))
                          }
                        />
                        <small class="shrink-0">MiB</small>
                      </div>
                    </label>
                    <label class="grid gap-1.5 text-xs font-medium text-ink">
                      {t("settingsCore.usageFinishReserve")}
                      <div class="flex items-center gap-2">
                        <input
                          type="number"
                          min="0"
                          max="100"
                          step="1"
                          disabled={disabled()}
                          value={policy().finishPercent}
                          onInput={(event) =>
                            setPolicy((prev) => ({
                              ...prev,
                              finishPercent: Number(event.currentTarget.value),
                            }))
                          }
                        />
                        <small class="shrink-0">%</small>
                      </div>
                    </label>
                    <Show when={!activeProjectID()}>
                      <label class="grid gap-1.5 text-xs font-medium text-ink">
                        {t("settingsCore.usageInstallationTimezone")}
                        <input
                          disabled={disabled()}
                          value={timezone()}
                          onInput={(event) => setTimezone(event.currentTarget.value)}
                        />
                      </label>
                    </Show>
                  </div>
                </Show>

                <div class="grid gap-2">
                  <Show
                    when={compute()}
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
                                    {observation.status === "available" ||
                                    observation.status === "stale"
                                      ? t("settingsCore.usageObservationMetrics", {
                                          cpu: Math.round(observation.cpuMilli ?? 0),
                                          memory: Math.round(observation.memoryMiB ?? 0),
                                        })
                                      : t("settingsCore.usageObservationUnavailable")}
                                  </span>
                                  <small class="basis-full text-xs text-ink-muted">
                                    {t("settingsCore.usageObservationFooter", {
                                      status: observation.timestamp
                                        ? observation.status === "stale"
                                          ? t("settingsCore.usageObservationStale", {
                                              time: formatTime(observation.timestamp),
                                            })
                                          : formatTime(observation.timestamp)
                                        : observation.status === "forbidden"
                                          ? t("settingsCore.usageObservationForbidden")
                                          : t("settingsCore.usageObservationNone"),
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
              </div>
            </SettingsCard>

            <Show when={value().summary.length}>
              <SettingsCard
                title={
                  value().detailScope === "own"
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
                      <For each={value().summary}>
                        {(row) => (
                          <tr>
                            <td>
                              {row.model}
                              <small>{row.provider}</small>
                            </td>
                            <td class="usage-label capitalize">
                              {localizeUsagePurpose(row.purpose)}
                            </td>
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

            <SettingsDialog
              open={pricesOpen() && !activeProjectID()}
              title={t("settingsCore.usageContractPrices")}
              subtitle={t("settingsCore.usageContractPricesSubtitle")}
              wide
              onClose={() => setPricesOpen(false)}
            >
              <ContractPrices />
            </SettingsDialog>
          </>
        )}
      </Show>
    </section>
  );
}
