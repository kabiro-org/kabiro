import { createMemo, createSignal, For, Show, snapshot } from "solid-js";
import {
  type ComputeTier,
  isAllowedEgressHostname,
  type PersonalSandboxPolicy,
  type UsageSettingsView,
} from "#domain/usage";
import { formatNumber, type TranslationKey, t } from "../../app/i18n/client";
import type { SettingsRouteScope } from "../../app/navigation/params";
import { createAsyncRead, SYSTEM_SCOPE_PROJECT_ID } from "../../app/realtime/reads";
import { Button } from "../../app/ui/button";
import { Input } from "../../app/ui/input";
import { ChoiceSelect } from "../../app/ui/select";
import {
  createSettingsDraftStore,
  SettingsAuthorityBadge,
  SettingsCard,
  SettingsCardSkeleton,
  SettingsErrorBanner,
  SettingsScopeTabs,
} from "../../app/ui/settings-controls";
import { runtimeStateLabel } from "../../coding/runtime/runtime-workspace-state";
import { createSettingsAction } from "../../shared/settings-action";
import { rpc } from "../rpc/client";

const SANDBOX_PRESETS = [null, 2, 5, 10] as const;
const TOKEN_PRESETS = [null, 10_000_000, 50_000_000, 250_000_000, 1_000_000_000] as const;
const TIERS: ReadonlyArray<readonly [ComputeTier, TranslationKey, TranslationKey, TranslationKey]> =
  [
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
    [
      "xlarge",
      "settingsCore.usageComputeTierXlarge",
      "settingsCore.usageComputeTierXlargeSpec",
      "settingsCore.usageComputeTierXlargeDesc",
    ],
  ];
const PURPOSE_KEYS: Readonly<Record<string, TranslationKey>> = {
  coding: "settingsCore.usagePurposeCoding",
  research: "common.research",
  requirements: "common.requirements",
};
const inputTokens = (r: { input: string }) => Number(r.input);
const cacheHitPct = (r: { input: string; cacheRead: string }) => {
  const inp = Number(r.input);
  const cached = Number(r.cacheRead);
  return inp > 0 && cached > 0 ? Math.min(100, Math.round((cached / inp) * 100)) : 0;
};

export const resolveUsageSettingsScope = (
  projectID: string | undefined,
  scope: SettingsRouteScope | undefined,
  systemManager: boolean | undefined,
) => (!projectID ? "system" : scope === "system" && systemManager ? "system" : "project");

const SANDBOX_TOKEN_PRESETS = [
  { value: "1000000", label: "1,000,000" },
  { value: "2000000", label: "2,000,000" },
  { value: "5000000", label: "5,000,000" },
  { value: "10000000", label: "10,000,000" },
  { value: "unlimited", label: "Unlimited" },
] as const;

function PersonalSandboxPolicyCard(props: { active: boolean }) {
  const query = createAsyncRead<PersonalSandboxPolicy, true>({
    scope: () => (props.active ? true : undefined),
    fetch: (_scope, signal) => rpc.getPersonalSandboxPolicy(undefined, signal),
    fallbackError: t("settingsCore.usageUnavailable"),
  });
  const saveAction = createSettingsAction({ fallbackError: t("settingsCore.usageUnavailable") });
  const [draft, setDraft] = createSignal<PersonalSandboxPolicy | undefined>();
  const current = createMemo(() => draft() ?? query.data());

  const patch = (next: PersonalSandboxPolicy) => {
    saveAction.reset();
    setDraft(next);
  };

  async function save(ev: SubmitEvent) {
    ev.preventDefault();
    const value = current();
    if (!value || saveAction.busy()) return;
    await saveAction.run(
      async () => {
        const saved = await rpc.savePersonalSandboxPolicy(value);
        if (!saveAction.disposed()) {
          query.mutate(saved);
          setDraft(undefined);
        }
      },
      { notice: t("settingsCore.sandboxPolicySaved") },
    );
  }

  return (
    <SettingsCard
      title={t("settingsCore.sandboxPolicyTitle")}
      description={t("settingsCore.sandboxPolicyDescription")}
    >
      <Show
        when={current()}
        fallback={
          <Show
            when={query.error()}
            fallback={
              <SettingsCardSkeleton rows={2} label={t("settingsCore.sandboxPolicyTitle")} />
            }
          >
            {(err) => (
              <SettingsErrorBanner
                error={err()}
                retryLabel={t("common.retry")}
                onRetry={() => void query.reload()}
              />
            )}
          </Show>
        }
      >
        {(cfg) => (
          <form class="grid gap-3" onSubmit={(ev) => void save(ev)}>
            <div class="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <div class="control-field">
                <span class="text-xs font-medium text-ink-muted">
                  {t("settingsCore.sandboxPolicyEnableLabel")}
                </span>
                <ChoiceSelect
                  aria-label={t("settingsCore.sandboxPolicyEnableLabel")}
                  value={cfg().enabled ? "enabled" : "disabled"}
                  disabled={saveAction.busy()}
                  options={[
                    { value: "enabled", label: t("common.enabled") },
                    { value: "disabled", label: t("common.disabled") },
                  ]}
                  onChange={(v) => patch({ ...cfg(), enabled: v === "enabled" })}
                />
              </div>
              <div class="control-field">
                <span class="text-xs font-medium text-ink-muted">
                  {t("settingsCore.sandboxPolicyTierLabel")}
                </span>
                <ChoiceSelect
                  aria-label={t("settingsCore.sandboxPolicyTierLabel")}
                  value={cfg().policy.computeTier}
                  disabled={!cfg().enabled || saveAction.busy()}
                  options={[
                    { value: "small", label: t("settingsCore.usageComputeTierSmall") },
                    { value: "medium", label: t("settingsCore.usageComputeTierMedium") },
                  ]}
                  onChange={(tier) =>
                    patch({
                      ...cfg(),
                      policy: { ...cfg().policy, computeTier: tier as ComputeTier },
                    })
                  }
                />
              </div>
              <div class="control-field">
                <span class="text-xs font-medium text-ink-muted">
                  {t("settingsCore.sandboxPolicyTokenLabel")}
                </span>
                <ChoiceSelect
                  aria-label={t("settingsCore.sandboxPolicyTokenLabel")}
                  value={
                    cfg().policy.monthlyTokens === null
                      ? "unlimited"
                      : String(cfg().policy.monthlyTokens)
                  }
                  disabled={!cfg().enabled || saveAction.busy()}
                  options={SANDBOX_TOKEN_PRESETS.map((p) => ({ value: p.value, label: p.label }))}
                  onChange={(raw) =>
                    patch({
                      ...cfg(),
                      policy: {
                        ...cfg().policy,
                        monthlyTokens: raw === "unlimited" ? null : Number(raw),
                      },
                    })
                  }
                />
              </div>
            </div>
            <Show when={saveAction.error()}>
              <p role="alert" class="m-0 text-xs text-danger">
                {saveAction.error()}
              </p>
            </Show>
            <Show when={saveAction.notice()}>
              <p role="status" class="m-0 text-xs text-river-deep">
                {saveAction.notice()}
              </p>
            </Show>
            <div class="flex justify-end">
              <Button
                type="submit"
                variant="primary"
                size="md"
                disabled={saveAction.busy() || !draft()}
              >
                {saveAction.busy() ? t("common.saving") : t("settingsCore.usageSaveChanges")}
              </Button>
            </div>
          </form>
        )}
      </Show>
    </SettingsCard>
  );
}

export function UsageSettings(props: {
  active?: boolean | undefined;
  projectID?: string | undefined;
  project?: { id: string; name: string } | undefined;
  systemManager?: boolean | undefined;
  canDevelop?: boolean | undefined;
  scope?: SettingsRouteScope | undefined;
  onScopeChange: (scope: "project" | "system") => void;
}) {
  const effectiveProjectID = () => props.project?.id ?? props.projectID;
  const selectedScope = createMemo(() =>
    resolveUsageSettingsScope(effectiveProjectID(), props.scope, props.systemManager),
  );
  const [selectedMonth, setSelectedMonth] = createSignal<string | null>(null);
  const [egressInput, setEgressInput] = createSignal("");
  const [egressError, setEgressError] = createSignal("");
  const [pausingID, setPausingID] = createSignal<string | null>(null);

  const scope = createMemo(() =>
    selectedScope() === "project" ? (effectiveProjectID() ?? null) : null,
  );
  const saveState = createSettingsAction({ scope });
  const workspacesRead = createAsyncRead({
    scope: () => (props.active !== false ? { projectID: scope() } : undefined),
    readSource: ({ projectID }) =>
      projectID
        ? { projectId: projectID, scope: "lifecycle" as const, resourceId: projectID }
        : null,
    fetch: (target, signal) => rpc.listWorkspaces({ projectId: target.projectID }, signal),
    fallbackError: t("settingsCore.usageUnavailable"),
  });
  const activeWorkspaces = createMemo(() =>
    (workspacesRead.data() ?? []).filter((w) => w.state !== "stopped" && w.state !== "deleted"),
  );
  const canPauseAny = () => (scope() ? Boolean(props.canDevelop) : Boolean(props.systemManager));
  const pauseWorkspace = (workspaceID: string) => {
    if (pausingID()) return;
    const targetScope = scope();
    setPausingID(workspaceID);
    void rpc
      .pauseWorkspace(workspaceID)
      .then(() => {
        if (scope() === targetScope) void workspacesRead.reload();
      })
      .catch((cause) => {
        if (scope() === targetScope)
          saveState.setError(cause instanceof Error ? cause.message : t("common.unexpectedError"));
      })
      .finally(() => setPausingID((cur) => (cur === workspaceID ? null : cur)));
  };
  const workspaceLabel = (w: {
    workspaceKind?: string | undefined;
    runtimeKind?: string | undefined;
  }) =>
    w.runtimeKind === "staging"
      ? t("settingsCore.usageWorkspaceKindStaging")
      : (w.workspaceKind ?? w.runtimeKind) === "ticket"
        ? t("settingsCore.usageWorkspaceKindTicket")
        : t("settingsCore.usageWorkspaceKindPersonal");
  const usage = createAsyncRead({
    scope: () =>
      props.active !== false
        ? ({ projectID: scope(), month: selectedMonth() } as const)
        : undefined,
    readSource: ({ projectID }) => ({
      projectId: projectID ?? SYSTEM_SCOPE_PROJECT_ID,
      scope: "usage" as const,
      resourceId: projectID ?? SYSTEM_SCOPE_PROJECT_ID,
    }),
    fetch: (target, signal) =>
      rpc.getUsage({ projectId: target.projectID, month: target.month }, signal),
    fallbackError: t("settingsCore.usageUnavailable"),
  });

  const view = usage.data;
  const PARALLEL_BUILD_PRESETS = [1, 2, 3, 4, 6, 8] as const;

  const baselineFor = (v: UsageSettingsView | undefined) => {
    const p = v ? (scope() ? v.project : v.kabiro) : null;
    return {
      computeTier: (p?.computeTier ?? v?.kabiro.computeTier ?? "small") as ComputeTier,
      sandboxes: (p?.sandboxes ?? null) as number | null,
      monthlyTokens: p?.monthlyTokens ?? null,
      parallelBuilds: p?.parallelBuilds ?? v?.kabiro.parallelBuilds ?? 3,
      autoQueueLowBlastRadius:
        p?.autoQueueLowBlastRadius ?? v?.kabiro.autoQueueLowBlastRadius ?? true,
      egressHosts: [...(p?.egressHosts ?? [])],
      timezone: v?.timezone ?? "UTC",
    };
  };
  const draftKey = (d: ReturnType<typeof baselineFor>) =>
    JSON.stringify([
      d.computeTier,
      d.sandboxes,
      d.monthlyTokens,
      d.parallelBuilds,
      d.autoQueueLowBlastRadius,
      d.egressHosts,
      scope() ? "" : d.timezone,
    ]);
  const form = createSettingsDraftStore({
    scope,
    source: view,
    toDraft: baselineFor,
    isDirty: (d, cur) => Boolean(cur?.canEdit && draftKey(d) !== draftKey(baselineFor(cur))),
    onScopeChange: () => {
      setEgressInput("");
      setEgressError("");
      setPausingID(null);
      saveState.reset();
    },
  });

  const disabled = () => !view()?.canEdit || saveState.busy();
  const error = () => saveState.error() || usage.error() || workspacesRead.error();
  const authority = () => {
    const [label, tone, detail]: [
      TranslationKey,
      "system" | "project" | "readonly",
      TranslationKey,
    ] = !scope()
      ? ["settingsCore.authorityKabiroAdmin", "system", "settingsCore.usageAuthorityKabiroDetail"]
      : !view()
        ? ["common.loading", "readonly", "settingsCore.usageAuthorityLoadingDetail"]
        : view()?.canEdit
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
  };

  const addEgressHost = () => {
    const host = egressInput().trim().toLowerCase();
    if (!host) return;
    if (!isAllowedEgressHostname(host))
      return setEgressError(t("settingsCore.usageEgressHostsInvalid"));
    setEgressError("");
    setEgressInput("");
    if (!form.draft.egressHosts.includes(host))
      form.patch({ egressHosts: [...form.draft.egressHosts, host] });
  };

  const saveChanges = () => {
    const target = scope();
    void saveState.run(
      async () => {
        const next = await rpc.saveUsage({
          projectId: target,
          input: {
            policy: {
              computeTier: form.draft.computeTier,
              sandboxes: form.draft.sandboxes,
              monthlyTokens: form.draft.monthlyTokens,
              parallelBuilds: form.draft.parallelBuilds,
              autoQueueLowBlastRadius: form.draft.autoQueueLowBlastRadius,
              egressHosts: snapshot(form.draft.egressHosts),
            },
            ...(!target ? { timezone: form.draft.timezone } : {}),
          },
        });
        if (scope() !== target) return;
        form.sync(next, target);
        selectedMonth() !== null ? void usage.reload() : usage.mutate(next);
      },
      {
        notice: t("settingsCore.usageSaved"),
        fallbackError: t("settingsCore.usageSaveFailed"),
        isCurrent: () => scope() === target,
      },
    );
  };

  return (
    <section
      class="usage-settings grid gap-4 min-w-0 max-[760px]:px-4 [&>section]:min-w-0 [&_small]:text-xs [&_small]:text-ink-muted"
      aria-label={t("settingsCore.navUsageLimits")}
    >
      <div class="settings-scope-bar flex-wrap gap-2">
        <Show when={Boolean(effectiveProjectID() && props.systemManager)}>
          <SettingsScopeTabs
            label={t("settingsCore.usageScopeLabel")}
            options={[
              {
                id: "project" as const,
                label: t("common.projectNamed", {
                  name: props.project?.name ?? t("settingsCore.usageActiveProjectFallback"),
                }),
              },
              { id: "system" as const, label: t("common.brandName") },
            ]}
            value={selectedScope()}
            onChange={props.onScopeChange}
          />
        </Show>
        <div class="settings-scope-bar-controls flex flex-wrap items-center gap-2">
          <Show when={(view()?.availableMonths ?? []).length > 0}>
            <ChoiceSelect
              size="compact"
              aria-label={t("settingsCore.usageMonthSelectAria")}
              options={(view()?.availableMonths ?? []).map((m) => ({ value: m, label: m }))}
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
              <div class="flex flex-wrap items-end justify-between gap-4">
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
                    <Show when={Number(current().totalTokens.cacheRead) > 0}>
                      {" · "}
                      {t("settingsCore.usageColCacheReads")}{" "}
                      {formatNumber(Number(current().totalTokens.cacheRead))} (
                      {cacheHitPct(current().totalTokens)}%)
                    </Show>
                  </span>
                </div>
                <Show when={!scope() && current().canEdit}>
                  <label class="grid gap-1 text-xs text-ink-muted w-full max-w-52">
                    {t("settingsCore.usageInstallationTimezone")}
                    <Input
                      disabled={disabled()}
                      value={form.draft.timezone}
                      onValueChange={(timezone) => form.patch({ timezone })}
                    />
                  </label>
                </Show>
              </div>
              <Show
                when={current().effective.monthlyTokens !== null && current().detailScope !== "own"}
              >
                <div class="mt-3 grid gap-1.5">
                  <span class="text-xs tabular-nums text-ink-muted">
                    {t("settingsCore.usageTokenQuotaProgress", {
                      used: formatNumber(
                        Number(current().totalTokens.input) + Number(current().totalTokens.output),
                      ),
                      cap: formatNumber(current().effective.monthlyTokens ?? 0),
                    })}
                  </span>
                  <progress
                    class="h-1 w-full overflow-hidden rounded-pill accent-river-deep"
                    aria-label={t("settingsCore.usageFieldMonthlyTokens")}
                    max={current().effective.monthlyTokens ?? 1}
                    value={Math.min(
                      current().effective.monthlyTokens ?? 1,
                      Number(current().totalTokens.input) + Number(current().totalTokens.output),
                    )}
                  />
                </div>
              </Show>
            </SettingsCard>

            <SettingsCard title={t("settingsCore.usageComputeTitle")}>
              <div class="grid gap-4">
                <fieldset
                  aria-label={t("settingsCore.usageComputeTier")}
                  class="grid grid-cols-1 @min-[520px]/workspace:grid-cols-2 @min-[760px]/workspace:grid-cols-4 gap-2 border-0 p-0 m-0"
                >
                  <For each={TIERS} keyed={([tier]) => tier}>
                    {(entry) => (
                      <button
                        type="button"
                        class={`flex flex-col items-start gap-1 p-3.5 rounded-sm border text-left transition-[background-color,border-color] duration-[var(--duration-fast)] ease-standard cursor-pointer disabled:cursor-not-allowed disabled:opacity-45 ${
                          form.draft.computeTier === entry()[0]
                            ? "border-line-accent bg-accent text-ink"
                            : "border-line-subtle bg-subpane hover:border-line-strong hover:bg-row-hover"
                        }`}
                        aria-pressed={form.draft.computeTier === entry()[0] ? "true" : "false"}
                        disabled={disabled()}
                        onClick={() => form.patch({ computeTier: entry()[0] })}
                      >
                        <strong class="text-sm text-ink">{t(entry()[1])}</strong>
                        <span class="text-xs font-medium tabular-nums text-river-deep">
                          {t(entry()[2])}
                        </span>
                        <span class="text-xs text-ink-muted">{t(entry()[3])}</span>
                      </button>
                    )}
                  </For>
                </fieldset>
                <div class="grid gap-2">
                  <span class="text-xs font-medium text-ink">
                    {t("settingsCore.usageFieldSandboxes")}
                  </span>
                  <div class="flex flex-wrap gap-1.5">
                    <For each={SANDBOX_PRESETS} keyed={(preset) => String(preset)}>
                      {(preset) => (
                        <button
                          type="button"
                          class={`inline-flex h-8 px-3 min-h-0 items-center rounded-pill border text-xs font-medium tabular-nums transition-colors cursor-pointer disabled:cursor-not-allowed disabled:opacity-45 ${
                            form.draft.sandboxes === preset()
                              ? "border-line-accent bg-accent text-river-deep"
                              : "border-line-subtle bg-transparent text-ink-muted hover:text-ink hover:border-line-strong"
                          }`}
                          aria-pressed={form.draft.sandboxes === preset() ? "true" : "false"}
                          disabled={disabled()}
                          onClick={() => form.patch({ sandboxes: preset() })}
                        >
                          {preset() === null
                            ? t("settingsCore.usageCapUnlimited")
                            : String(preset())}
                        </button>
                      )}
                    </For>
                  </div>
                </div>
                <div class="grid gap-2">
                  <span class="text-xs font-medium text-ink">
                    {t("settingsCore.usageFieldMonthlyTokens")}
                  </span>
                  <p class="m-0 text-xs text-ink-muted">
                    {t("settingsCore.usageMonthlyTokensDescription")}
                  </p>
                  <div class="flex flex-wrap gap-1.5">
                    <For each={TOKEN_PRESETS} keyed={(preset) => String(preset)}>
                      {(preset) => (
                        <button
                          type="button"
                          class={`inline-flex h-8 px-3 min-h-0 items-center rounded-pill border text-xs font-medium tabular-nums transition-colors cursor-pointer disabled:cursor-not-allowed disabled:opacity-45 ${form.draft.monthlyTokens === preset() ? "border-line-accent bg-accent text-river-deep" : "border-line-subtle bg-transparent text-ink-muted hover:text-ink hover:border-line-strong"}`}
                          aria-pressed={form.draft.monthlyTokens === preset() ? "true" : "false"}
                          disabled={disabled()}
                          onClick={() => form.patch({ monthlyTokens: preset() })}
                        >
                          {preset() === null
                            ? t("settingsCore.usageCapUnlimited")
                            : preset() === 1_000_000_000
                              ? "1B"
                              : `${Number(preset()) / 1_000_000}M`}
                        </button>
                      )}
                    </For>
                  </div>
                </div>
                <div class="grid gap-2">
                  <span class="text-xs font-medium text-ink">
                    {t("settingsCore.usageFieldParallelBuilds")}
                  </span>
                  <p class="m-0 text-xs text-ink-muted">
                    {t("settingsCore.usageParallelBuildsDescription")}
                  </p>
                  <div class="flex flex-wrap gap-1.5">
                    <For each={PARALLEL_BUILD_PRESETS} keyed={(preset) => String(preset)}>
                      {(preset) => {
                        const exceedsGlobal = () =>
                          Boolean(scope() && preset() > current().kabiro.parallelBuilds);
                        return (
                          <button
                            type="button"
                            class={`inline-flex h-8 px-3 min-h-0 items-center rounded-pill border text-xs font-medium tabular-nums transition-colors cursor-pointer disabled:cursor-not-allowed disabled:opacity-45 ${form.draft.parallelBuilds === preset() ? "border-line-accent bg-accent text-river-deep" : "border-line-subtle bg-transparent text-ink-muted hover:text-ink hover:border-line-strong"}`}
                            aria-pressed={form.draft.parallelBuilds === preset() ? "true" : "false"}
                            disabled={disabled() || exceedsGlobal()}
                            onClick={() => form.patch({ parallelBuilds: preset() })}
                          >
                            {String(preset())}
                          </button>
                        );
                      }}
                    </For>
                  </div>
                </div>
                <div class="grid gap-2">
                  <span class="text-xs font-medium text-ink">
                    {t("settingsCore.usageFieldAutoQueue")}
                  </span>
                  <p class="m-0 text-xs text-ink-muted">
                    {scope() && !current().kabiro.autoQueueLowBlastRadius
                      ? t("settingsCore.usageAutoQueueLockedByAdmin")
                      : t("settingsCore.usageAutoQueueDescription")}
                  </p>
                  <div class="flex flex-wrap gap-1.5">
                    <For each={[true, false] as const} keyed={(val) => String(val)}>
                      {(val) => {
                        const lockedByAdmin = () =>
                          Boolean(scope() && val() && !current().kabiro.autoQueueLowBlastRadius);
                        return (
                          <button
                            type="button"
                            class={`inline-flex h-8 px-3 min-h-0 items-center rounded-pill border text-xs font-medium transition-colors cursor-pointer disabled:cursor-not-allowed disabled:opacity-45 ${form.draft.autoQueueLowBlastRadius === val() ? "border-line-accent bg-accent text-river-deep" : "border-line-subtle bg-transparent text-ink-muted hover:text-ink hover:border-line-strong"}`}
                            aria-pressed={
                              form.draft.autoQueueLowBlastRadius === val() ? "true" : "false"
                            }
                            disabled={disabled() || lockedByAdmin()}
                            onClick={() => form.patch({ autoQueueLowBlastRadius: val() })}
                          >
                            {t(
                              val()
                                ? "settingsCore.usageAutoQueueOn"
                                : "settingsCore.usageAutoQueueOff",
                            )}
                          </button>
                        );
                      }}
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
                        <Button
                          variant="quiet"
                          size="md"
                          class="shrink-0 whitespace-nowrap"
                          disabled={disabled()}
                          onClick={addEgressHost}
                        >
                          {t("settingsCore.usageEgressHostsAdd")}
                        </Button>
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
                    <Button
                      variant="quiet"
                      size="md"
                      disabled={saveState.busy()}
                      onClick={() => {
                        form.sync(current());
                        setEgressInput("");
                        setEgressError("");
                        saveState.reset();
                      }}
                    >
                      {t("common.discard")}
                    </Button>
                    <Button
                      variant="primary"
                      size="md"
                      disabled={saveState.busy()}
                      onClick={saveChanges}
                    >
                      {t("settingsCore.usageSaveChanges")}
                    </Button>
                  </div>
                </Show>
              </div>
            </SettingsCard>

            <SettingsCard
              title={t("settingsCore.usageWorkspacesTitle")}
              description={t("settingsCore.usageWorkspacesDescription")}
            >
              <Show
                when={activeWorkspaces().length > 0}
                fallback={
                  <p class="m-0 text-sm text-ink-muted">{t("settingsCore.usageWorkspacesEmpty")}</p>
                }
              >
                <div class="divide-y divide-line-subtle">
                  <For each={activeWorkspaces()} keyed={(w) => w.id}>
                    {(ws) => {
                      const canPause = () =>
                        canPauseAny() && (ws().state === "ready" || ws().state === "starting");
                      const busy = () => pausingID() === ws().id;
                      return (
                        <div class="flex flex-wrap items-center justify-between gap-2 py-2.5 text-xs transition-colors hover:bg-row-hover">
                          <div class="flex min-w-0 items-center gap-2.5">
                            <span
                              class={`size-2 flex-none rounded-full ${
                                ws().state === "ready"
                                  ? "bg-success"
                                  : ws().state === "starting"
                                    ? "bg-warning"
                                    : ws().state === "failed"
                                      ? "bg-danger"
                                      : "bg-ink-faint/50"
                              }`}
                            />
                            <span class="font-medium text-ink">{workspaceLabel(ws())}</span>
                            <span class="font-mono text-ink-faint tabular-nums">
                              {(ws().revision ?? ws().id).slice(0, 8)}
                            </span>
                            <span class="text-ink-muted">{runtimeStateLabel(ws().state)}</span>
                          </div>
                          <Show when={canPause()}>
                            <Button
                              variant="quiet"
                              size="sm"
                              disabled={Boolean(pausingID())}
                              onClick={() => pauseWorkspace(ws().id)}
                            >
                              {busy()
                                ? t("settingsCore.usageWorkspacePausing")
                                : t("settingsCore.usageWorkspacePause")}
                            </Button>
                          </Show>
                        </div>
                      );
                    }}
                  </For>
                </div>
              </Show>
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
                        <th class="py-2 pr-3 text-right">{t("settingsCore.usageColCacheReads")}</th>
                      </tr>
                    </thead>
                    <tbody>
                      <For
                        each={current().summary}
                        keyed={(r) => `${r.purpose}:${r.provider}:${r.model}`}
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
                            <td class="py-2 pr-3 text-right tabular-nums text-ink-muted">
                              {Number(row().cacheRead) > 0
                                ? `${formatNumber(Number(row().cacheRead))} (${cacheHitPct(row())}%)`
                                : "—"}
                            </td>
                          </tr>
                        )}
                      </For>
                    </tbody>
                  </table>
                </div>
              </Show>
            </SettingsCard>
            <Show when={selectedScope() === "system" && props.systemManager}>
              <PersonalSandboxPolicyCard active={props.active !== false} />
            </Show>
          </>
        )}
      </Show>
    </section>
  );
}
