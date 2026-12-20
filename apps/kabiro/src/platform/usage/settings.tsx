import { createMemo, createSignal, For, Show, snapshot } from "solid-js";
import { type ComputeTier, isAllowedEgressHostname, type UsageSettingsView } from "#domain/usage";
import { formatNumber, type TranslationKey, t } from "../../app/i18n/client";
import { createAsyncRead, SYSTEM_SCOPE_PROJECT_ID } from "../../app/realtime/reads";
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
};

type UsageDraft = {
  computeTier: ComputeTier;
  sandboxes: number | null;
  egressHosts: string[];
  timezone: string;
};

const inputTokens = (r: { input: string; cacheRead: string; cacheWrite: string }) =>
  Number(r.input) + Number(r.cacheRead) + Number(r.cacheWrite);

const pillClass = (active: boolean) =>
  `inline-flex h-8 px-3 min-h-0 items-center rounded-pill border text-xs font-medium transition-colors cursor-pointer disabled:cursor-not-allowed disabled:opacity-45 ${
    active
      ? "border-line-accent bg-accent text-river-deep"
      : "border-line-subtle bg-transparent text-ink-muted hover:text-ink hover:border-line-strong"
  }`;

const tierCardClass = (active: boolean) =>
  `flex flex-col items-start gap-1 p-3.5 rounded-sm border text-left transition-[background-color,border-color] duration-[var(--duration-fast)] ease-standard cursor-pointer disabled:cursor-not-allowed disabled:opacity-45 ${
    active
      ? "border-line-accent bg-accent text-ink"
      : "border-line-subtle bg-subpane hover:border-line-strong hover:bg-row-hover"
  }`;

function resolveAuthority(projectID: string | undefined, current: UsageSettingsView | undefined) {
  const [label, tone, detail]: [TranslationKey, "system" | "project" | "readonly", TranslationKey] =
    !projectID
      ? ["settingsCore.authorityKabiroAdmin", "system", "settingsCore.usageAuthorityKabiroDetail"]
      : !current
        ? ["common.loading", "readonly", "settingsCore.usageAuthorityLoadingDetail"]
        : current.canEdit
          ? [
              "settingsCore.usageAuthorityProjectLabel",
              "project",
              "settingsCore.usageAuthorityProjectDetail",
            ]
          : [
              "settingsCore.usageAuthorityViewOnlyLabel",
              "readonly",
              "settingsCore.usageAuthorityViewOnlyDetail",
            ];
  return { label: t(label), tone, detail: t(detail) };
}

export function UsageSettings(props: {
  active?: boolean | undefined;
  projectID?: string | undefined;
  project?: { id: string; name: string } | undefined;
  systemManager?: boolean | undefined;
}) {
  const effectiveProjectID = () => props.project?.id ?? props.projectID;
  const [rawScope, setRawScope] = createSignal<"project" | "system">(() =>
    effectiveProjectID() ? "project" : "system",
  );
  const selectedScope = createMemo<"project" | "system">(() => {
    const cur = rawScope();
    if (cur === "system" && effectiveProjectID() && !props.systemManager) return "project";
    return cur === "project" && !effectiveProjectID() ? "system" : cur;
  });
  const [selectedMonth, setSelectedMonth] = createSignal<string | null>(null);
  const [egressInput, setEgressInput] = createSignal("");
  const [egressError, setEgressError] = createSignal("");

  const activeProjectID = () => (selectedScope() === "project" ? effectiveProjectID() : undefined);
  const scope = createMemo(() => activeProjectID() ?? null);
  const saveState = createSettingsAction({ scope });

  const usage = createAsyncRead({
    scope: () =>
      props.active !== false
        ? ({ projectID: scope(), month: selectedMonth() } as const)
        : undefined,
    readSource: (target) => {
      const id = target.projectID ?? SYSTEM_SCOPE_PROJECT_ID;
      return { projectId: id, scope: "usage" as const, resourceId: id };
    },
    fetch: (target, signal) =>
      getUsage({
        data: { projectId: target.projectID, month: target.month },
        ...(signal ? { signal } : {}),
      }),
    fallbackError: t("settingsCore.usageUnavailable"),
  });

  const view = usage.data;
  const baselineFor = (value: UsageSettingsView | undefined): UsageDraft => {
    if (!value) return { computeTier: "small", sandboxes: null, egressHosts: [], timezone: "UTC" };
    const policy = activeProjectID() ? value.project : value.kabiro;
    return {
      computeTier: policy?.computeTier ?? value.kabiro.computeTier,
      sandboxes: policy?.sandboxes ?? null,
      egressHosts: [...(policy?.egressHosts ?? [])],
      timezone: value.timezone,
    };
  };

  const form = createSettingsDraftStore({
    scope,
    source: view,
    toDraft: baselineFor,
    isDirty: (draft, current) => {
      if (!current?.canEdit) return false;
      const base = baselineFor(current);
      return (
        draft.computeTier !== base.computeTier ||
        draft.sandboxes !== base.sandboxes ||
        draft.egressHosts.length !== base.egressHosts.length ||
        draft.egressHosts.some((host, i) => host !== base.egressHosts[i]) ||
        (!activeProjectID() && draft.timezone !== base.timezone)
      );
    },
    onScopeChange: () => {
      setEgressInput("");
      setEgressError("");
      saveState.reset();
    },
  });

  async function save() {
    const current = view();
    if (!current?.canEdit || saveState.busy()) return;
    const target = scope();
    const command = {
      commandID: crypto.randomUUID(),
      version: current.version,
      policy: {
        computeTier: form.draft.computeTier,
        sandboxes: form.draft.sandboxes,
        egressHosts: snapshot(form.draft.egressHosts),
      },
      ...(!target ? { timezone: form.draft.timezone } : {}),
    };
    await saveState.run(
      async () => {
        const next = await saveUsage({ data: { projectId: target, input: command } });
        if (scope() !== target) return;
        form.sync(next, target);
        if (selectedMonth() !== null) void usage.reload();
        else usage.mutate(next);
      },
      {
        notice: t("settingsCore.usageSaved"),
        fallbackError: t("settingsCore.usageSaveFailed"),
        isCurrent: () => scope() === target,
      },
    );
  }

  function addEgressHost() {
    const host = egressInput().trim().toLowerCase();
    if (!host) return;
    if (!isAllowedEgressHostname(host))
      return setEgressError(t("settingsCore.usageEgressHostsInvalid"));
    setEgressError("");
    setEgressInput("");
    if (!form.draft.egressHosts.includes(host))
      form.patch({ egressHosts: [...form.draft.egressHosts, host] });
  }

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
              onChange={(v) => setSelectedMonth(v === view()?.currentMonth ? null : v)}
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
                <div class="flex flex-wrap items-baseline gap-2">
                  <strong class="text-xl font-semibold tabular-nums text-ink">
                    {formatNumber(
                      inputTokens(current().totalTokens) + Number(current().totalTokens.output),
                    )}
                  </strong>
                  <span class="text-xs tabular-nums text-ink-muted">
                    {t("settingsCore.usageColInputOutput")} (
                    {formatNumber(inputTokens(current().totalTokens))} /{" "}
                    {formatNumber(Number(current().totalTokens.output))})
                  </span>
                </div>
                <Show when={!activeProjectID() && current().canEdit}>
                  <label class="grid gap-1 text-xs text-ink-muted max-w-64">
                    {t("settingsCore.usageInstallationTimezone")}
                    <Input
                      disabled={disabled()}
                      value={form.draft.timezone}
                      onValueChange={(timezone) => form.patch({ timezone })}
                    />
                  </label>
                </Show>
              </div>
            </SettingsCard>

            <SettingsCard title={t("settingsCore.usageComputeTitle")}>
              <div class="grid gap-4">
                <fieldset
                  aria-label={t("settingsCore.usageComputeTier")}
                  class="grid grid-cols-1 @min-[520px]/workspace:grid-cols-3 gap-2 border-0 p-0 m-0"
                >
                  <For each={COMPUTE_TIERS}>
                    {([tier, labelKey, specKey, descKey]) => (
                      <button
                        type="button"
                        class={tierCardClass(form.draft.computeTier === tier)}
                        aria-pressed={form.draft.computeTier === tier ? "true" : "false"}
                        disabled={disabled()}
                        onClick={() => form.patch({ computeTier: tier })}
                      >
                        <strong class="text-sm text-ink">{t(labelKey)}</strong>
                        <span class="text-xs font-medium tabular-nums text-river-deep">
                          {t(specKey)}
                        </span>
                        <span class="text-xs text-ink-muted">{t(descKey)}</span>
                      </button>
                    )}
                  </For>
                </fieldset>
                <div class="grid gap-2">
                  <span class="text-xs font-medium text-ink">
                    {t("settingsCore.usageFieldSandboxes")}
                  </span>
                  <div class="flex flex-wrap gap-1.5">
                    <For each={SANDBOX_PRESETS}>
                      {(preset) => (
                        <button
                          type="button"
                          class={`${pillClass(form.draft.sandboxes === preset)} tabular-nums`}
                          aria-pressed={form.draft.sandboxes === preset ? "true" : "false"}
                          disabled={disabled()}
                          onClick={() => form.patch({ sandboxes: preset })}
                        >
                          {preset === null ? t("settingsCore.usageCapUnlimited") : String(preset)}
                        </button>
                      )}
                    </For>
                  </div>
                </div>
                <Show when={current().canEdit || form.draft.egressHosts.length > 0}>
                  <div class="grid gap-2">
                    <span class="text-xs font-medium text-ink">
                      {t("settingsCore.usageEgressHostsLabel")}
                    </span>
                    <Show when={current().canEdit}>
                      <div class="flex gap-2 max-w-md">
                        <Input
                          placeholder={t("settingsCore.usageEgressHostsPlaceholder")}
                          disabled={disabled()}
                          value={egressInput()}
                          onValueChange={setEgressInput}
                        />
                        <button
                          type="button"
                          class="quiet-button shrink-0 whitespace-nowrap"
                          disabled={disabled()}
                          onClick={addEgressHost}
                        >
                          {t("settingsCore.usageEgressHostsAdd")}
                        </button>
                      </div>
                    </Show>
                    <Show when={egressError()}>
                      <p role="alert" class="m-0 text-xs text-danger">
                        {egressError()}
                      </p>
                    </Show>
                    <Show when={form.draft.egressHosts.length > 0}>
                      <div class="flex flex-wrap gap-1.5">
                        <For each={form.draft.egressHosts} keyed={(host) => host}>
                          {(host) => (
                            <span class="inline-flex items-center gap-1.5 rounded-pill border border-line-subtle px-2.5 py-1 text-xs">
                              {host()}
                              <Show when={current().canEdit}>
                                <button
                                  type="button"
                                  aria-label={t("settingsCore.usageEgressHostsRemoveAria", {
                                    host: host(),
                                  })}
                                  class="border-0 bg-transparent p-0 text-ink-muted cursor-pointer"
                                  disabled={disabled()}
                                  onClick={() =>
                                    form.patch({
                                      egressHosts: form.draft.egressHosts.filter(
                                        (h) => h !== host(),
                                      ),
                                    })
                                  }
                                >
                                  ×
                                </button>
                              </Show>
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
                        setEgressInput("");
                        setEgressError("");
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
                  <p class="m-0 text-sm text-ink-muted">{t("settingsCore.usageNoModelUsage")}</p>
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
                      </tr>
                    </thead>
                    <tbody>
                      <For
                        each={current().summary}
                        keyed={(row) => `${row.purpose}:${row.provider}:${row.model}`}
                      >
                        {(row) => (
                          <tr class="border-b border-line-subtle/60 transition-colors hover:bg-row-hover">
                            <td class="py-2 pr-3">
                              {PURPOSE_KEYS[row().purpose]
                                ? t(PURPOSE_KEYS[row().purpose] as TranslationKey)
                                : row().purpose}
                            </td>
                            <td class="py-2 pr-3 font-mono">
                              {row().provider}/{row().model}
                            </td>
                            <td class="py-2 pr-3 text-right tabular-nums">
                              {formatNumber(inputTokens(row()))} /{" "}
                              {formatNumber(Number(row().output))}
                            </td>
                          </tr>
                        )}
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
