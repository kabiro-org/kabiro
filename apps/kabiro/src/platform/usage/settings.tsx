import { createMemo, createSignal, For, Show, snapshot } from "solid-js";
import {
  type ComputeTier,
  type ExecutionPolicy,
  executionPolicy,
  isAllowedEgressHostname,
  type UsageSettingsView,
} from "#domain/usage";
import {
  formatCurrency,
  formatDate,
  formatNumber,
  type TranslationKey,
  t,
} from "../../app/i18n/client";
import { createLiveQuery, SYSTEM_SCOPE_PROJECT_ID } from "../../app/realtime/reads";
import { Input } from "../../app/ui/input";
import { ChoiceSelect } from "../../app/ui/select";
import {
  createSettingsDraftStore,
  SettingsAuthorityBadge,
  SettingsCard,
  SettingsCardSkeleton,
  SettingsErrorBanner,
  type SettingsScopeOption,
  SettingsScopeTabs,
} from "../../app/ui/settings-controls";
import { createSettingsAction } from "../../shared/settings-action";
import { getUsage, saveUsage } from "../server-functions/platform";

const SPENDING_PRESETS = [null, 50, 200, 500] as const;
const SANDBOX_PRESETS = [null, 2, 5, 10] as const;

const COMPUTE_TIERS: ReadonlyArray<
  readonly [ComputeTier, TranslationKey, TranslationKey, TranslationKey]
> = [
  [
    "small",
    "settingsCore.usageComputeTierSmall",
    "settingsCore.usageComputeTierSmallSpec",
    "settingsCore.usageComputeTierSmallDesc",
  ],
  [
    "medium",
    "settingsCore.usageComputeTierMedium",
    "settingsCore.usageComputeTierMediumSpec",
    "settingsCore.usageComputeTierMediumDesc",
  ],
  [
    "large",
    "settingsCore.usageComputeTierLarge",
    "settingsCore.usageComputeTierLargeSpec",
    "settingsCore.usageComputeTierLargeDesc",
  ],
];

const PURPOSE_KEYS: Readonly<Record<string, TranslationKey>> = {
  coding: "settingsCore.usagePurposeCoding",
  research: "common.research",
  requirements: "common.requirements",
  wiki: "common.wiki",
  setup: "settingsCore.navSetup",
  probe: "settingsCore.usagePurposeProbe",
  learning: "settingsCore.usagePurposeLearning",
};

const POLICY_KEYS = [
  "spendingUSD",
  "sandboxes",
  "cpuMilli",
  "memoryMiB",
  "computeTier",
  "overcommitPercent",
] as const;
const samePolicy = (a: ExecutionPolicy, b: ExecutionPolicy) =>
  POLICY_KEYS.every((k) => a[k] === b[k]) &&
  a.egressHosts.length === b.egressHosts.length &&
  a.egressHosts.every((host, i) => host === b.egressHosts[i]);

const usd = (nano: string, maximumFractionDigits = 4) =>
  formatCurrency(Number(nano) / 1_000_000_000, "USD", { maximumFractionDigits });
const usdCap = (amount: number) =>
  formatCurrency(amount, "USD", { maximumFractionDigits: Number.isInteger(amount) ? 0 : 2 });

const pillClass = (active: boolean) =>
  `inline-flex h-8 px-3 min-h-0 items-center rounded-pill border text-xs font-medium transition-colors cursor-pointer disabled:cursor-not-allowed disabled:opacity-45 ${
    active
      ? "border-line-accent bg-accent text-river-deep"
      : "border-line-subtle bg-transparent text-ink-muted hover:text-ink hover:border-line-strong"
  }`;

const tierCardClass = (active: boolean) =>
  `flex flex-col items-start gap-1 p-3.5 rounded-md border text-left transition-all cursor-pointer disabled:cursor-not-allowed disabled:opacity-45 ${
    active
      ? "border-line-accent bg-[color-mix(in_srgb,var(--material-accent)_55%,var(--material-card))] shadow-card"
      : "border-line-subtle bg-[color-mix(in_srgb,var(--material-panel)_35%,transparent)] hover:border-line-strong"
  }`;

const initialPolicyFor = (
  value: UsageSettingsView,
  projectID: string | undefined,
): ExecutionPolicy =>
  projectID
    ? (value.project ??
      executionPolicy.parse({
        computeTier: value.kabiro.computeTier,
        overcommitPercent: value.kabiro.overcommitPercent,
      }))
    : value.kabiro;

function resolveAuthority(projectID: string | undefined, current: UsageSettingsView | undefined) {
  if (!projectID)
    return {
      label: t("settingsCore.authorityKabiroAdmin"),
      tone: "system" as const,
      detail: t("settingsCore.usageAuthorityKabiroDetail"),
    };
  if (!current)
    return {
      label: t("common.loading"),
      tone: "readonly" as const,
      detail: t("settingsCore.usageAuthorityLoadingDetail"),
    };
  return current.canEdit
    ? {
        label: t("settingsCore.usageAuthorityProjectLabel"),
        tone: "project" as const,
        detail: t("settingsCore.usageAuthorityProjectDetail"),
      }
    : {
        label: t("settingsCore.usageAuthorityViewOnlyLabel"),
        tone: "readonly" as const,
        detail: t("settingsCore.usageAuthorityViewOnlyDetail"),
      };
}

export function UsageSettings(props: {
  active?: boolean | undefined;
  projectID?: string | undefined;
  project?: { id: string; name: string } | undefined;
  systemManager?: boolean | undefined;
  onSelectProject?: ((project: { id: string; name: string }) => void) | undefined;
}) {
  const effectiveProjectID = () => props.project?.id ?? props.projectID;
  const [rawScope, setRawScope] = createSignal<"project" | "system">(() =>
    effectiveProjectID() ? "project" : "system",
  );
  const selectedScope = createMemo<"project" | "system">(() => {
    const cur = rawScope();
    if (cur === "system" && effectiveProjectID() && !props.systemManager) return "project";
    if (cur === "project" && !effectiveProjectID()) return "system";
    return cur;
  });
  const [selectedMonth, setSelectedMonth] = createSignal<string | null>(null);
  const [customSpending, setCustomSpending] = createSignal(false);
  const [egressInput, setEgressInput] = createSignal("");
  const [egressError, setEgressError] = createSignal("");

  const activeProjectID = () => (selectedScope() === "project" ? effectiveProjectID() : undefined);
  const scope = createMemo(() => activeProjectID() ?? null);
  const saveState = createSettingsAction();
  let epoch = 0;

  const usage = createLiveQuery<
    UsageSettingsView,
    { readonly projectID: string | null; readonly month: string | null }
  >({
    scope: () =>
      props.active !== false
        ? ({ projectID: scope(), month: selectedMonth() } as const)
        : undefined,
    readSource: (target) => {
      const id = target.projectID ?? SYSTEM_SCOPE_PROJECT_ID;
      return { projectId: id, scope: "usage" as const, resourceId: id };
    },
    fetch: (target, signal) =>
      getUsage({ data: [target.projectID, target.month], ...(signal ? { signal } : {}) }),
    fallbackError: t("settingsCore.usageUnavailable"),
    staleCacheKey: (target) => `usage:${target.projectID ?? "system"}:${target.month ?? "current"}`,
  });

  const view = usage.data;
  const form = createSettingsDraftStore({
    scope,
    source: view,
    toDraft: (value) => {
      const baseline = value
        ? initialPolicyFor(value, scope() ?? undefined)
        : executionPolicy.parse({});
      return {
        policy: structuredClone(baseline),
        savedPolicy: structuredClone(baseline),
        timezone: value?.timezone ?? "UTC",
      };
    },
    isDirty: (draft, current) =>
      Boolean(
        current?.canEdit &&
          (!samePolicy(draft.policy, draft.savedPolicy) ||
            (!activeProjectID() && draft.timezone !== current.timezone)),
      ),
    onScopeChange: () => {
      epoch++;
      setCustomSpending(false);
      setEgressInput("");
      setEgressError("");
      saveState.reset();
    },
  });

  const patchPolicy = (patch: Partial<ExecutionPolicy>) =>
    form.update((s) => {
      s.policy = { ...snapshot(s.policy), ...patch };
    });

  async function save() {
    const current = view();
    if (!current?.canEdit || saveState.busy()) return;
    const target = scope();
    const generation = epoch;
    const command = {
      commandID: crypto.randomUUID(),
      version: current.version,
      policy: snapshot(form.draft.policy),
      ...(!activeProjectID() ? { timezone: form.draft.timezone } : {}),
    };
    await saveState.run(
      async () => {
        const next = await saveUsage({ data: [target, command] });
        if (generation !== epoch) return;
        form.sync(next, target);
        if (selectedMonth() !== null) void usage.reload();
        else usage.mutate(next);
      },
      {
        isCurrent: () => generation === epoch,
        notice: t("settingsCore.usageSaved"),
        fallbackError: t("settingsCore.usageSaveFailed"),
      },
    );
  }

  function addEgressHost() {
    const host = egressInput().trim().toLowerCase();
    if (!host) return;
    if (!isAllowedEgressHostname(host)) {
      setEgressError(t("settingsCore.usageEgressHostsInvalid"));
      return;
    }
    setEgressError("");
    setEgressInput("");
    if (!form.draft.policy.egressHosts.includes(host))
      patchPolicy({ egressHosts: [...form.draft.policy.egressHosts, host] });
  }

  const primaryScope = () =>
    view()?.scopes.find((s) => (scope() ? s.kind === "project" : s.kind === "installation"));
  const scopeOptions = createMemo<SettingsScopeOption<"project" | "system">[]>(() => [
    ...(effectiveProjectID()
      ? [
          {
            id: "project" as const,
            label: t("common.projectNamed", {
              name: props.project?.name ?? t("settingsCore.usageActiveProjectFallback"),
            }),
          },
        ]
      : []),
    ...(props.systemManager || !effectiveProjectID()
      ? [{ id: "system" as const, label: t("common.brandName") }]
      : []),
  ]);
  const monthOptions = createMemo(() =>
    (view()?.availableMonths ?? []).map((month) => ({ value: month, label: month })),
  );
  const authority = () => resolveAuthority(activeProjectID(), view());
  const disabled = () => !view()?.canEdit || saveState.busy();
  const error = () => saveState.error() || usage.error();
  const showCustomSpending = () =>
    customSpending() ||
    (form.draft.policy.spendingUSD !== null &&
      !SPENDING_PRESETS.includes(form.draft.policy.spendingUSD as 50 | 200 | 500));

  return (
    <section
      class="usage-settings grid gap-4 min-w-0 max-[760px]:px-4 [&>section]:min-w-0 [&_small]:text-xs [&_small]:text-ink-muted"
      aria-label={t("settingsCore.navUsageLimits")}
    >
      <div class="settings-scope-bar flex-wrap gap-2">
        <Show when={Boolean(effectiveProjectID() && props.systemManager)}>
          <SettingsScopeTabs
            label={t("settingsCore.usageScopeLabel")}
            options={scopeOptions()}
            value={selectedScope()}
            onChange={setRawScope}
          />
        </Show>
        <div class="settings-scope-bar-controls flex flex-wrap items-center gap-2">
          <Show when={monthOptions().length > 0}>
            <ChoiceSelect
              size="compact"
              aria-label={t("settingsCore.usageMonthSelectAria")}
              options={monthOptions()}
              value={selectedMonth() ?? view()?.selectedMonth ?? ""}
              onChange={(value) => setSelectedMonth(value === view()?.currentMonth ? null : value)}
            />
          </Show>
          <SettingsAuthorityBadge
            label={authority().label}
            tone={authority().tone}
            detail={authority().detail}
          />
        </div>
      </div>

      <SettingsErrorBanner
        error={error() && !view() ? error() : ""}
        retryLabel={t("settingsCore.usageReloadButton")}
        class="usage-load-error mt-0! grid gap-2 justify-items-start"
        onRetry={() => {
          if (saveState.error()) saveState.reset();
          void usage.reload();
        }}
      />
      <Show when={error() && view()}>
        <p role="alert" class="m-0 text-sm text-danger">
          {error()}
        </p>
      </Show>
      <Show when={saveState.notice()}>
        <p role="status" class="m-0 text-sm text-river-deep">
          {saveState.notice()}
        </p>
      </Show>

      <Show
        when={view()}
        fallback={
          <Show when={usage.loading() && !error()}>
            <SettingsCardSkeleton />
            <SettingsCardSkeleton />
          </Show>
        }
      >
        {(current) => (
          <>
            <SettingsCard
              title={t("settingsCore.usageMonthlyTitle")}
              description={t("settingsCore.usageMonthlyDescription", {
                month: current().selectedMonth,
                timezone: current().timezone,
              })}
            >
              <div class="grid gap-4">
                <div class="flex flex-wrap items-baseline justify-between gap-2">
                  <div class="flex items-baseline gap-2">
                    <strong class="text-xl font-semibold text-ink">
                      {usd(current().totalSpend.knownNanoUSD, 2)}
                    </strong>
                    <Show
                      when={primaryScope()?.capUSD !== null && primaryScope()?.capUSD !== undefined}
                    >
                      <span class="text-xs text-ink-muted">
                        / {usdCap(primaryScope()?.capUSD ?? 0)}
                      </span>
                    </Show>
                  </div>
                  <Show when={primaryScope()?.reset}>
                    {(reset) => (
                      <span class="text-xs text-ink-muted">
                        {t("settingsCore.usageResets", {
                          when: formatDate(reset(), { dateStyle: "medium" }),
                        })}
                      </span>
                    )}
                  </Show>
                  <Show when={!current().allowed}>
                    <span class="text-xs font-medium text-danger">
                      {t(
                        current().blockingKind === "installation"
                          ? "settingsCore.usageBlockedInstallation"
                          : "settingsCore.usageBlockedProject",
                      )}
                    </span>
                  </Show>
                </div>

                <Show when={current().canEdit}>
                  <div class="grid gap-2">
                    <span class="text-xs font-medium text-ink">
                      {t("settingsCore.usageFieldSpendingUsd")}
                    </span>
                    <div class="flex flex-wrap gap-1.5">
                      <For each={SPENDING_PRESETS}>
                        {(preset) => (
                          <button
                            type="button"
                            class={pillClass(
                              !showCustomSpending() && form.draft.policy.spendingUSD === preset,
                            )}
                            aria-pressed={
                              !showCustomSpending() && form.draft.policy.spendingUSD === preset
                                ? "true"
                                : "false"
                            }
                            disabled={disabled()}
                            onClick={() => {
                              setCustomSpending(false);
                              patchPolicy({ spendingUSD: preset });
                            }}
                          >
                            {preset === null ? t("settingsCore.usageCapUnlimited") : usdCap(preset)}
                          </button>
                        )}
                      </For>
                      <button
                        type="button"
                        class={pillClass(showCustomSpending())}
                        aria-pressed={showCustomSpending() ? "true" : "false"}
                        disabled={disabled()}
                        onClick={() => setCustomSpending(true)}
                      >
                        {t("settingsCore.usageCapCustom")}
                      </button>
                    </div>
                    <Show when={showCustomSpending()}>
                      <label class="grid gap-1 text-xs text-ink-muted max-w-56">
                        {t("settingsCore.usageFieldSpendingUsd")}
                        <Input
                          type="number"
                          min="0"
                          step="1"
                          disabled={disabled()}
                          value={
                            form.draft.policy.spendingUSD === null
                              ? ""
                              : String(form.draft.policy.spendingUSD)
                          }
                          onValueChange={(raw) => {
                            const trimmed = raw.trim();
                            if (!trimmed) return patchPolicy({ spendingUSD: null });
                            const n = Number(trimmed);
                            if (Number.isFinite(n) && n >= 0) patchPolicy({ spendingUSD: n });
                          }}
                        />
                      </label>
                    </Show>
                  </div>
                </Show>

                <Show when={!activeProjectID() && current().canEdit}>
                  <label class="grid gap-1 text-xs text-ink-muted max-w-64">
                    {t("settingsCore.usageInstallationTimezone")}
                    <Input
                      disabled={disabled()}
                      value={form.draft.timezone}
                      onValueChange={(timezone) =>
                        form.update((s) => {
                          s.timezone = timezone;
                        })
                      }
                    />
                  </label>
                </Show>
              </div>
            </SettingsCard>

            <SettingsCard title={t("settingsCore.usageComputeTitle")}>
              <div class="grid gap-4">
                <fieldset
                  aria-label={t("settingsCore.usageComputeTier")}
                  class="grid grid-cols-1 sm:grid-cols-3 gap-2 border-0 p-0 m-0"
                >
                  <For each={COMPUTE_TIERS}>
                    {([tier, labelKey, specKey, descKey]) => (
                      <button
                        type="button"
                        class={tierCardClass(form.draft.policy.computeTier === tier)}
                        aria-pressed={form.draft.policy.computeTier === tier ? "true" : "false"}
                        disabled={disabled()}
                        onClick={() => patchPolicy({ computeTier: tier })}
                      >
                        <strong class="text-sm text-ink">{t(labelKey)}</strong>
                        <span class="text-xs font-medium text-river-deep">{t(specKey)}</span>
                        <span class="text-xs text-ink-muted">{t(descKey)}</span>
                      </button>
                    )}
                  </For>
                </fieldset>

                <Show when={current().canEdit}>
                  <div class="grid gap-2">
                    <span class="text-xs font-medium text-ink">
                      {t("settingsCore.usageFieldSandboxes")}
                    </span>
                    <div class="flex flex-wrap gap-1.5">
                      <For each={SANDBOX_PRESETS}>
                        {(preset) => (
                          <button
                            type="button"
                            class={pillClass(form.draft.policy.sandboxes === preset)}
                            aria-pressed={form.draft.policy.sandboxes === preset ? "true" : "false"}
                            disabled={disabled()}
                            onClick={() => patchPolicy({ sandboxes: preset })}
                          >
                            {preset === null ? t("settingsCore.usageCapUnlimited") : String(preset)}
                          </button>
                        )}
                      </For>
                    </div>
                  </div>

                  <div class="grid gap-2">
                    <span class="text-xs font-medium text-ink">
                      {t("settingsCore.usageEgressHostsLabel")}
                    </span>
                    <div class="flex gap-2 max-w-md">
                      <Input
                        placeholder={t("settingsCore.usageEgressHostsPlaceholder")}
                        disabled={disabled()}
                        value={egressInput()}
                        onValueChange={setEgressInput}
                      />
                      <button
                        type="button"
                        class="quiet-button"
                        disabled={disabled()}
                        onClick={addEgressHost}
                      >
                        {t("settingsCore.usageEgressHostsAdd")}
                      </button>
                    </div>
                    <Show when={egressError()}>
                      <p role="alert" class="m-0 text-xs text-danger">
                        {egressError()}
                      </p>
                    </Show>
                    <Show when={form.draft.policy.egressHosts.length > 0}>
                      <div class="flex flex-wrap gap-1.5">
                        <For each={form.draft.policy.egressHosts}>
                          {(host) => (
                            <span class="inline-flex items-center gap-1.5 rounded-pill border border-line-subtle px-2.5 py-1 text-xs">
                              {host}
                              <button
                                type="button"
                                aria-label={t("settingsCore.usageEgressHostsRemoveAria", { host })}
                                class="border-0 bg-transparent p-0 text-ink-muted cursor-pointer"
                                disabled={disabled()}
                                onClick={() =>
                                  patchPolicy({
                                    egressHosts: form.draft.policy.egressHosts.filter(
                                      (h) => h !== host,
                                    ),
                                  })
                                }
                              >
                                ×
                              </button>
                            </span>
                          )}
                        </For>
                      </div>
                    </Show>
                  </div>
                </Show>

                <Show when={current().canEdit && form.dirty()}>
                  <div class="flex justify-end gap-2 pt-2 border-t border-line-subtle">
                    <button
                      type="button"
                      class="quiet-button"
                      disabled={saveState.busy()}
                      onClick={() => {
                        form.sync(current());
                        saveState.reset();
                      }}
                    >
                      {t("common.discard")}
                    </button>
                    <button
                      type="button"
                      class="primary-button"
                      disabled={saveState.busy()}
                      onClick={() => void save()}
                    >
                      {t("settingsCore.usageSaveChanges")}
                    </button>
                  </div>
                </Show>
              </div>
            </SettingsCard>

            <SettingsCard
              title={t("settingsCore.usageModelUsage")}
              description={t("settingsCore.usageModelUsageDescription")}
            >
              <Show
                when={current().summary.length > 0}
                fallback={
                  <p class="m-0 text-sm text-ink-muted">
                    {t("settingsCore.usageMonthlyFooterHint")}
                  </p>
                }
              >
                <div class="overflow-x-auto">
                  <table
                    aria-label={t("settingsCore.usageModelTableAria")}
                    class="w-full border-collapse text-left text-xs"
                  >
                    <thead>
                      <tr class="border-b border-line-subtle text-ink-muted">
                        <th class="py-2 pr-3">{t("settingsCore.usageColWork")}</th>
                        <th class="py-2 pr-3">{t("common.model")}</th>
                        <th class="py-2 pr-3 text-right">
                          {t("settingsCore.usageColInputOutput")}
                        </th>
                        <th class="py-2 text-right">{t("settingsCore.usageColEstimate")}</th>
                      </tr>
                    </thead>
                    <tbody>
                      <For each={current().summary}>
                        {(row) => {
                          const purposeKey = PURPOSE_KEYS[row.purpose];
                          return (
                            <tr class="border-b border-line-subtle/60">
                              <td class="py-2 pr-3">{purposeKey ? t(purposeKey) : row.purpose}</td>
                              <td class="py-2 pr-3 font-mono">
                                {row.provider}/{row.model}
                              </td>
                              <td class="py-2 pr-3 text-right">
                                {formatNumber(Number(row.input))} /{" "}
                                {formatNumber(Number(row.output))}
                              </td>
                              <td class="py-2 text-right font-medium">
                                {usd(row.knownNanoUSD, 4)}
                              </td>
                            </tr>
                          );
                        }}
                      </For>
                    </tbody>
                  </table>
                </div>
              </Show>
            </SettingsCard>
          </>
        )}
      </Show>
    </section>
  );
}
