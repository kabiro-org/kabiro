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
import { ChoiceSelect } from "../ui/select";
import {
  SettingsAuthorityBadge,
  SettingsCard,
  SettingsCardSkeleton,
  type SettingsScopeOption,
  SettingsScopeTabs,
} from "../ui/settings-controls";
import { SettingsDialog } from "../ui/settings-dialog";
import { ContractPrices } from "./contract-prices";

const fields: ReadonlyArray<{
  readonly key: "codingUSD" | "sandboxes" | "cpuMilli" | "memoryMiB";
  readonly labelKey: TranslationKey;
  readonly unitKey: TranslationKey;
  readonly step: string;
}> = [
  {
    key: "codingUSD",
    labelKey: "settingsCore.usageFieldCodingUsd",
    unitKey: "settingsCore.usageUnitUsd",
    step: "0.01",
  },
  {
    key: "sandboxes",
    labelKey: "settingsCore.usageFieldSandboxes",
    unitKey: "settingsCore.usageUnitSimultaneous",
    step: "1",
  },
  {
    key: "cpuMilli",
    labelKey: "settingsCore.usageFieldCpu",
    unitKey: "settingsCore.usageUnitMillicores",
    step: "1",
  },
  {
    key: "memoryMiB",
    labelKey: "settingsCore.usageFieldMemory",
    unitKey: "settingsCore.usageUnitMib",
    step: "1",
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
  const [timezone, setTimezone] = createSignal("UTC");
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  const [notice, setNotice] = createSignal("");
  const [attempt, setAttempt] = createSignal(0);
  const [limitsOpen, setLimitsOpen] = createSignal(false);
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
      (cause: unknown) => ({
        target,
        ok: false as const,
        message:
          cause instanceof Error
            ? plainErrorMessage(cause.message)
            : t("settingsCore.usageUnavailable"),
      }),
    );
  });
  function publish(value: UsageSettingsView) {
    setView(value);
    setPolicy(
      activeProjectID()
        ? (value.project ??
            executionPolicy.parse({
              finishPercent: value.kabiro.finishPercent,
              computeTier: value.kabiro.computeTier,
              overcommitPercent: value.kabiro.overcommitPercent,
            }))
        : value.kabiro,
    );
    setTimezone(value.timezone);
  }
  createEffect(scope, (target) => {
    const current = ++epoch;
    let disposed = false;
    setView(undefined);
    setCompute(undefined);
    setError("");
    setNotice("");
    setLimitsOpen(false);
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
    const refreshTimer = setInterval(() => void refresh(), 15000);
    return () => {
      disposed = true;
      clearInterval(refreshTimer);
    };
  });
  createEffect(
    () => [usageRead(), scope()] as const,
    ([result, current]) => {
      if (result.target !== current) return;
      if (result.ok) publish(result.value);
      else setError(result.message);
    },
  );
  async function save(event: SubmitEvent) {
    event.preventDefault();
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
      setLimitsOpen(false);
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

  const limitsSummary = (value: UsageSettingsView) => {
    const parts: string[] = [];
    if (value.effective.codingUSD !== null)
      parts.push(
        t("settingsCore.usageSummaryCodingAllowance", {
          amount: usd(String(Math.round(value.effective.codingUSD * 1e9))),
        }),
      );
    if (value.effective.sandboxes !== null)
      parts.push(t("settingsCore.usageSummarySandboxes", { count: value.effective.sandboxes }));
    if (value.effective.cpuMilli !== null)
      parts.push(t("settingsCore.usageSummaryCpu", { count: value.effective.cpuMilli }));
    if (value.effective.memoryMiB !== null)
      parts.push(t("settingsCore.usageSummaryMemory", { count: value.effective.memoryMiB }));
    parts.push(
      t("settingsCore.usageSummaryComputeTier", {
        tier: value.effective.computeTier,
      }),
    );
    if (value.effective.overcommitPercent > 100) {
      parts.push(
        t("settingsCore.usageSummaryOvercommit", {
          percent: value.effective.overcommitPercent,
        }),
      );
    }
    parts.push(
      t("settingsCore.usageSummaryFinishReserve", { percent: value.effective.finishPercent }),
    );
    return parts.join(" · ");
  };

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

  return (
    <section
      class="usage-settings grid gap-4 min-w-0 max-[760px]:px-4 [&>section]:min-w-0 [&_small]:text-xs [&_small]:text-ink-muted [&_button]:justify-self-start"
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
      <Show when={error() && view() && !limitsOpen()}>
        <p role="alert">{error()}</p>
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
                <>
                  <Show when={value().canEdit}>
                    <button
                      type="button"
                      class="quiet-button"
                      onClick={() => {
                        setError("");
                        setLimitsOpen(true);
                      }}
                    >
                      {t("settingsCore.usageEditLimits")}
                    </button>
                  </Show>
                  <Show when={!activeProjectID() && value().canEdit}>
                    <button type="button" class="quiet-button" onClick={() => setPricesOpen(true)}>
                      {t("settingsCore.usageContractPrices")}
                    </button>
                  </Show>
                </>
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
              <div class="settings-rows usage-limits-summary shadow-none! bg-[color-mix(in_srgb,var(--material-panel)_40%,transparent)]!">
                <div class="settings-row">
                  <div class="settings-row-copy">
                    <strong>{t("settingsCore.usageActiveLimits")}</strong>
                    <small>{limitsSummary(value())}</small>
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

            <SettingsCard
              title={t("settingsCore.usageComputeTitle")}
              description={formatPlural(
                value().allocation.sandboxes,
                {
                  one: "settingsCore.usageComputeDescriptionOne",
                  other: "settingsCore.usageComputeDescriptionOther",
                },
                {
                  cpuMilli: value().allocation.cpuMilli,
                  memoryMiB: value().allocation.memoryMiB,
                },
              )}
            >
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
            </SettingsCard>

            <SettingsDialog
              open={limitsOpen()}
              title={t("settingsCore.usageOptionalLimitsTitle")}
              subtitle={
                activeProjectID()
                  ? t("settingsCore.usageOptionalLimitsSubtitleProject")
                  : t("settingsCore.usageOptionalLimitsSubtitleKabiro")
              }
              closeDisabled={busy()}
              onClose={() => {
                if (hasRetry()) return;
                setLimitsOpen(false);
              }}
            >
              <form
                class="grid grid-cols-[minmax(0,1fr)] min-w-0 gap-3"
                onSubmit={(event) => {
                  event.preventDefault();
                  void save(event);
                }}
              >
                <fieldset
                  class="m-0 p-0 border-0 min-w-0"
                  disabled={!value().canEdit || busy() || hasRetry()}
                >
                  <legend class="sr-only">{t("settingsCore.usageOptionalLimitsTitle")}</legend>
                  <div class="usage-fields grid grid-cols-[repeat(2,minmax(0,1fr))] gap-3 mt-3 max-[760px]:grid-cols-[minmax(0,1fr)]">
                    <For each={fields}>
                      {(field) => (
                        <label class="grid gap-2 text-sm min-w-0 [overflow-wrap:anywhere]">
                          {t(field.labelKey)}
                          <div class="flex items-center gap-2">
                            <input
                              type="number"
                              min="0"
                              step={field.step}
                              value={policy()[field.key] ?? ""}
                              placeholder={
                                activeProjectID()
                                  ? t("settingsCore.usageInheritPlaceholder")
                                  : t("common.disabled")
                              }
                              onInput={(event) =>
                                setPolicy((previous) => ({
                                  ...previous,
                                  [field.key]:
                                    event.currentTarget.value === ""
                                      ? null
                                      : Number(event.currentTarget.value),
                                }))
                              }
                            />
                            <small class="shrink-0 whitespace-nowrap tracking-normal normal-case text-xs text-ink-muted">
                              {t(field.unitKey)}
                            </small>
                          </div>
                          <Show when={activeProjectID() && value().effective[field.key] !== null}>
                            <small class="text-xs text-ink-muted">
                              {t("settingsCore.usageEffectiveValue", {
                                value: value().effective[field.key],
                                unit: t(field.unitKey),
                              })}
                            </small>
                          </Show>
                        </label>
                      )}
                    </For>
                    <div class="grid gap-2 text-sm min-w-0 [overflow-wrap:anywhere]">
                      <label for="usage-compute-tier">{t("settingsCore.usageComputeTier")}</label>
                      <ChoiceSelect
                        id="usage-compute-tier"
                        aria-label={t("settingsCore.usageComputeTier")}
                        value={policy().computeTier}
                        options={[
                          { value: "small", label: t("settingsCore.usageComputeTierSmall") },
                          { value: "medium", label: t("settingsCore.usageComputeTierMedium") },
                          { value: "large", label: t("settingsCore.usageComputeTierLarge") },
                        ]}
                        onChange={(next) =>
                          setPolicy((previous) => ({
                            ...previous,
                            computeTier: next as ComputeTier,
                          }))
                        }
                      />
                      <small class="text-xs text-ink-muted">
                        {t("settingsCore.usageComputeTierHint")}
                      </small>
                    </div>
                    <div class="grid gap-2 text-sm min-w-0 [overflow-wrap:anywhere]">
                      <label for="usage-overcommit-percent">
                        {t("settingsCore.usageOvercommitPercent")}
                      </label>
                      <ChoiceSelect
                        id="usage-overcommit-percent"
                        aria-label={t("settingsCore.usageOvercommitPercent")}
                        value={String(policy().overcommitPercent)}
                        options={[
                          { value: "100", label: t("settingsCore.usageOvercommitStrict") },
                          { value: "150", label: t("settingsCore.usageOvercommitBalanced") },
                          { value: "200", label: t("settingsCore.usageOvercommitHigh") },
                        ]}
                        onChange={(next) =>
                          setPolicy((previous) => ({
                            ...previous,
                            overcommitPercent: Number(next),
                          }))
                        }
                      />
                      <small class="text-xs text-ink-muted">
                        {t("settingsCore.usageOvercommitHint")}
                      </small>
                    </div>
                    <label class="grid gap-2 text-sm min-w-0 [overflow-wrap:anywhere]">
                      {t("settingsCore.usageFinishReserve")}
                      <div class="flex items-center gap-2">
                        <input
                          type="number"
                          min="0"
                          max="100"
                          step="1"
                          value={policy().finishPercent}
                          onInput={(event) =>
                            setPolicy((previous) => ({
                              ...previous,
                              finishPercent: Number(event.currentTarget.value),
                            }))
                          }
                        />
                        <small class="shrink-0 whitespace-nowrap tracking-normal normal-case text-xs text-ink-muted">
                          %
                        </small>
                      </div>
                    </label>
                    <Show when={!activeProjectID()}>
                      <label class="grid gap-2 text-sm min-w-0 [overflow-wrap:anywhere]">
                        {t("settingsCore.usageInstallationTimezone")}
                        <input
                          value={timezone()}
                          onInput={(event) => setTimezone(event.currentTarget.value)}
                        />
                      </label>
                    </Show>
                  </div>
                </fieldset>
                <Show when={error()}>
                  <p role="alert" class="model-settings-error">
                    {error()}
                  </p>
                </Show>
                <div class="control-actions">
                  <button
                    type="button"
                    class="quiet-button"
                    disabled={busy() || hasRetry()}
                    onClick={() => setLimitsOpen(false)}
                  >
                    {t("common.cancel")}
                  </button>
                  <button type="submit" class="primary-button" disabled={busy()}>
                    {busy()
                      ? t("common.saving")
                      : hasRetry()
                        ? t("settingsCore.usageRetryExactSave")
                        : t("settingsCore.usageSaveLimits")}
                  </button>
                </div>
              </form>
            </SettingsDialog>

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
