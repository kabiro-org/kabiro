import { createMemo, createSignal, For, Show, snapshot } from "solid-js";
import { formatUsdFromMicroUsd } from "#domain/pricing";
import {
  type ComputeTier,
  type DeliveryPolicy,
  isAllowedEgressHostname,
  type PersonalSandboxPolicy,
  type PolicySettingsView,
} from "#domain/usage";
import { formatNumber, type TranslationKey, t } from "../../app/i18n/client";
import type { SettingsRouteScope } from "../../app/navigation/params";
import { createAsyncRead, SYSTEM_SCOPE_PROJECT_ID } from "../../app/realtime/reads";
import { Button } from "../../app/ui/button";
import { Icon } from "../../app/ui/icon";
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
import { Toggle, ToggleGroup } from "../../app/ui/tabs";
import { runtimeStateLabel } from "../../coding/runtime/runtime-workspace-state";
import { createSettingsAction } from "../../shared/settings-action";
import { rpc } from "../rpc/client";

const SANDBOX_PRESETS = [null, 2, 5, 10] as const;
const PARALLEL_BUILD_PRESETS = [1, 2, 3, 4, 6, 8] as const;
const TOKEN_PRESETS = [null, 10_000_000, 50_000_000, 250_000_000, 1_000_000_000] as const;
const MONTHLY_USD_PRESETS = [null, 50, 250, 1_000, 5_000] as const;
const PER_RUN_USD_PRESETS = [null, 2, 5, 15, 50] as const;
const PER_RUN_TOKEN_PRESETS = [null, 500_000, 2_000_000, 10_000_000] as const;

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

const DELIVERY_POLICIES: ReadonlyArray<
  readonly [DeliveryPolicy, "play" | "user" | "users", TranslationKey, TranslationKey]
> = [
  [
    "standard",
    "play",
    "settingsCore.limitsDeliveryPolicyStandard",
    "settingsCore.limitsDeliveryPolicyStandardDesc",
  ],
  [
    "human-approval",
    "user",
    "settingsCore.limitsDeliveryPolicyHuman",
    "settingsCore.limitsDeliveryPolicyHumanDesc",
  ],
  [
    "four-eyes",
    "users",
    "settingsCore.limitsDeliveryPolicyFourEyes",
    "settingsCore.limitsDeliveryPolicyFourEyesDesc",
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

const formatTokenPreset = (preset: number | null) =>
  preset === null
    ? t("settingsCore.usageCapUnlimited")
    : preset >= 1_000_000_000
      ? `${preset / 1_000_000_000}B`
      : preset >= 1_000_000
        ? `${preset / 1_000_000}M`
        : `${preset / 1_000}k`;

const formatUsdPreset = (preset: number | null) =>
  preset === null ? t("settingsCore.usageCapUnlimited") : `$${formatNumber(preset)}`;

const CARD_TOGGLE_CLASS =
  "group/card flex flex-col items-start gap-1 p-3.5 rounded-sm border text-left transition-[background-color,border-color] duration-[var(--duration-fast)] ease-standard cursor-pointer disabled:cursor-not-allowed disabled:opacity-45 border-line-subtle bg-subpane text-ink hover:border-line-strong hover:bg-row-hover aria-pressed:border-line-accent aria-pressed:bg-accent aria-pressed:text-ink";

const encodeOptNum = (v: number | null) => (v === null ? "__none__" : String(v));
const decodeOptNum = (v: string): number | null => (v === "__none__" ? null : Number(v));

function PolicySelectRow(p: {
  id: string;
  label: string;
  description?: string | undefined;
  presets: readonly (number | null)[];
  value: number | null;
  disabled: boolean;
  format: (preset: number | null) => string;
  onChange: (next: number | null) => void;
}) {
  const options = createMemo(() => {
    const vals = p.presets.includes(p.value) ? p.presets : [...p.presets, p.value];
    return vals.map((preset) => ({
      value: encodeOptNum(preset),
      label: p.format(preset),
    }));
  });
  return (
    <div class="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-3.5 py-3">
      <div class="grid min-w-0 flex-1 gap-0.5">
        <label for={p.id} class="text-sm font-medium text-ink">
          {p.label}
        </label>
        <Show when={p.description}>
          {(desc) => <p class="m-0 text-xs text-ink-muted">{desc()}</p>}
        </Show>
      </div>
      <div class="w-40 flex-none max-[520px]:w-full">
        <ChoiceSelect
          id={p.id}
          aria-label={p.label}
          class="w-full"
          options={options()}
          value={encodeOptNum(p.value)}
          disabled={p.disabled}
          onChange={(next) => {
            const decoded = decodeOptNum(next);
            if (decoded !== p.value) p.onChange(decoded);
          }}
        />
      </div>
    </div>
  );
}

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
  { value: "unlimited", label: "" },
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
                  options={SANDBOX_TOKEN_PRESETS.map((p) => ({
                    value: p.value,
                    label: p.value === "unlimited" ? t("common.unlimited") : p.label,
                  }))}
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

function resolveAuthority(scopeID: string | null, current: PolicySettingsView | undefined) {
  const [label, tone, detail]: [TranslationKey, "system" | "project" | "readonly", TranslationKey] =
    !scopeID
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
  canDevelop?: boolean | undefined;
  scope?: SettingsRouteScope | undefined;
  onScopeChange: (scope: "project" | "system") => void;
}) {
  const effectiveProjectID = () => props.project?.id ?? props.projectID;
  const selectedScope = createMemo(() =>
    resolveUsageSettingsScope(effectiveProjectID(), props.scope, props.systemManager),
  );
  const [selectedMonth, setSelectedMonth] = createSignal<string | null>(null);
  const [pausingID, setPausingID] = createSignal<string | null>(null);
  const [actionError, setActionError] = createSignal("");

  const scope = createMemo(() =>
    selectedScope() === "project" ? (effectiveProjectID() ?? null) : null,
  );
  const workspacesRead = createAsyncRead({
    scope: () => (props.active !== false ? { projectID: scope() } : undefined),
    readSource: ({ projectID }) =>
      projectID
        ? { projectId: projectID, scope: "lifecycle" as const, resourceId: projectID }
        : null,
    fetch: (target, signal) => rpc.listWorkspaces({ projectId: target.projectID }, signal),
    fallbackError: t("settingsCore.usageUnavailable"),
  });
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
  const activeWorkspaces = createMemo(() =>
    (workspacesRead.data() ?? []).filter((w) => w.state !== "stopped" && w.state !== "deleted"),
  );
  const canPauseAny = () => (scope() ? Boolean(props.canDevelop) : Boolean(props.systemManager));
  const pauseWorkspace = (workspaceID: string) => {
    if (pausingID()) return;
    const targetScope = scope();
    setActionError("");
    setPausingID(workspaceID);
    void rpc
      .pauseWorkspace(workspaceID)
      .then(() => {
        if (scope() === targetScope) void workspacesRead.reload();
      })
      .catch((cause) => {
        if (scope() === targetScope)
          setActionError(cause instanceof Error ? cause.message : t("common.unexpectedError"));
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

  const error = () => actionError() || usage.error() || workspacesRead.error();
  const authority = () => resolveAuthority(scope(), view());

  return (
    <section
      class="usage-settings grid gap-0 min-w-0 [&>section]:min-w-0 [&_small]:text-xs [&_small]:text-ink-muted"
      aria-label={t("settingsCore.navUsage")}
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
          setActionError("");
          void usage.reload();
        }}
      />
      <Show when={error() && view()}>
        <p role="alert" class="m-0 text-sm text-danger">
          {error()}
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
        {(current) => {
          const totalTok = () =>
            inputTokens(current().totalTokens) + Number(current().totalTokens.output);
          const totalCostMicro = () => current().metrics.totalCostMicroUsd;
          const totalCostUsd = () =>
            totalCostMicro() !== null ? Number(totalCostMicro()) / 1_000_000 : 0;
          return (
            <>
              <SettingsCard
                title={t("settingsCore.usageMonthlyTitle")}
                description={t("settingsCore.usageMonthlyDescription", {
                  month: current().selectedMonth,
                  timezone: current().timezone,
                })}
              >
                <div
                  class={`grid gap-3 ${
                    current().detailScope === "own"
                      ? "grid-cols-1 sm:grid-cols-2"
                      : "grid-cols-2 @min-[680px]/workspace:grid-cols-4"
                  }`}
                >
                  <div class="grid gap-0.5 rounded-sm border border-line-subtle bg-subpane px-3 py-2.5">
                    <span class="text-xs text-ink-muted">
                      {t("settingsCore.usageMetricEstSpend")}
                    </span>
                    <strong class="text-lg font-semibold tabular-nums text-ink">
                      {totalCostMicro() !== null
                        ? formatUsdFromMicroUsd(totalCostMicro() as string)
                        : "—"}
                    </strong>
                    <Show when={current().metrics.unpricedOperations > 0}>
                      <span class="text-2xs text-ink-muted">
                        {t("settingsCore.usageMetricUnpricedHint", {
                          count: formatNumber(current().metrics.unpricedOperations),
                        })}
                      </span>
                    </Show>
                  </div>
                  <Show when={current().detailScope !== "own"}>
                    <div class="grid gap-0.5 rounded-sm border border-line-subtle bg-subpane px-3 py-2.5">
                      <span class="text-xs text-ink-muted">
                        {t("settingsCore.usageMetricCostPerTicket")}
                      </span>
                      <strong class="text-lg font-semibold tabular-nums text-ink">
                        {current().metrics.costPerDeliveredTicketMicroUsd !== null
                          ? formatUsdFromMicroUsd(
                              current().metrics.costPerDeliveredTicketMicroUsd as string,
                            )
                          : "—"}
                      </strong>
                      <span class="text-2xs tabular-nums text-ink-muted">
                        {t("settingsCore.usageMetricDeliveredCount", {
                          count: formatNumber(current().metrics.deliveredTickets),
                        })}
                      </span>
                    </div>
                    <div class="grid gap-0.5 rounded-sm border border-line-subtle bg-subpane px-3 py-2.5">
                      <span class="text-xs text-ink-muted">
                        {t("settingsCore.usageMetricFirstPassRate")}
                      </span>
                      <strong class="text-lg font-semibold tabular-nums text-ink">
                        {current().metrics.firstPassRate !== null
                          ? `${current().metrics.firstPassRate}%`
                          : "—"}
                      </strong>
                      <Show when={current().metrics.firstPassEligibleTickets > 0}>
                        <span class="text-2xs tabular-nums text-ink-muted">
                          {current().metrics.firstPassVerifiedTickets} /{" "}
                          {current().metrics.firstPassEligibleTickets}
                        </span>
                      </Show>
                    </div>
                  </Show>
                  <div class="grid gap-0.5 rounded-sm border border-line-subtle bg-subpane px-3 py-2.5">
                    <span class="text-xs text-ink-muted">
                      {t("settingsCore.usageMetricTokens")}
                    </span>
                    <strong class="text-lg font-semibold tabular-nums text-ink">
                      {formatNumber(totalTok())}
                    </strong>
                    <span class="text-2xs tabular-nums text-ink-muted">
                      {formatNumber(inputTokens(current().totalTokens))} /{" "}
                      {formatNumber(Number(current().totalTokens.output))}
                      <Show when={Number(current().totalTokens.cacheRead) > 0}>
                        {" · "}
                        {cacheHitPct(current().totalTokens)}% {t("settingsCore.usageColCacheReads")}
                      </Show>
                    </span>
                  </div>
                </div>

                <Show
                  when={current().effective.monthlyUsd !== null && current().detailScope !== "own"}
                >
                  <div class="mt-3 grid gap-1.5">
                    <span class="text-xs tabular-nums text-ink-muted">
                      {t("settingsCore.usageUsdQuotaProgress", {
                        used:
                          totalCostMicro() !== null
                            ? formatUsdFromMicroUsd(totalCostMicro() as string)
                            : "$0.00",
                        cap: formatUsdPreset(current().effective.monthlyUsd),
                      })}
                    </span>
                    <progress
                      class="h-1 w-full overflow-hidden rounded-pill accent-river-deep"
                      aria-label={t("settingsCore.limitsFieldMonthlyUsd")}
                      max={current().effective.monthlyUsd ?? 1}
                      value={Math.min(current().effective.monthlyUsd ?? 1, totalCostUsd())}
                    />
                  </div>
                </Show>

                <Show
                  when={
                    current().effective.monthlyTokens !== null && current().detailScope !== "own"
                  }
                >
                  <div class="mt-3 grid gap-1.5">
                    <span class="text-xs tabular-nums text-ink-muted">
                      {t("settingsCore.usageTokenQuotaProgress", {
                        used: formatNumber(totalTok()),
                        cap: formatNumber(current().effective.monthlyTokens ?? 0),
                      })}
                    </span>
                    <progress
                      class="h-1 w-full overflow-hidden rounded-pill accent-river-deep"
                      aria-label={t("settingsCore.usageFieldMonthlyTokens")}
                      max={current().effective.monthlyTokens ?? 1}
                      value={Math.min(current().effective.monthlyTokens ?? 1, totalTok())}
                    />
                  </div>
                </Show>
              </SettingsCard>

              <SettingsCard
                title={t("settingsCore.usageWorkspacesTitle")}
                description={t("settingsCore.usageWorkspacesDescription")}
              >
                <Show
                  when={activeWorkspaces().length > 0}
                  fallback={
                    <p class="m-0 text-sm text-ink-muted">
                      {t("settingsCore.usageWorkspacesEmpty")}
                    </p>
                  }
                >
                  <div class="divide-y divide-line-subtle">
                    <For each={activeWorkspaces()} keyed={(w) => w.id}>
                      {(ws) => {
                        const canPause = () =>
                          canPauseAny() && (ws().state === "ready" || ws().state === "starting");
                        const busy = () => pausingID() === ws().id;
                        return (
                          <div class="flex flex-wrap items-center justify-between gap-2 px-2 py-2.5 text-xs transition-colors hover:bg-row-hover">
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
                      class="w-full border-collapse text-left text-xs text-ink"
                    >
                      <thead>
                        <tr class="border-b border-line-subtle text-ink-muted">
                          <th class="py-2 pr-3">{t("settingsCore.usageColWork")}</th>
                          <th class="py-2 pr-3">{t("common.model")}</th>
                          <th class="py-2 pr-3 text-right">
                            {t("settingsCore.usageColInputOutput")}
                          </th>
                          <th class="py-2 pr-3 text-right">
                            {t("settingsCore.usageColCacheReads")}
                          </th>
                          <th class="py-2 pr-3 text-right">
                            {t("settingsCore.usageMetricEstSpend")}
                          </th>
                        </tr>
                      </thead>
                      <tbody>
                        <For
                          each={current().summary}
                          keyed={(r) => `${r.purpose}:${r.provider}:${r.model}`}
                        >
                          {(row) => (
                            <tr class="border-b border-line-subtle/60 transition-colors hover:bg-row-hover">
                              <td class="py-2 pr-3 text-ink">
                                {PURPOSE_KEYS[row().purpose]
                                  ? t(PURPOSE_KEYS[row().purpose] as TranslationKey)
                                  : row().purpose}
                              </td>
                              <td class="py-2 pr-3 font-mono text-ink">
                                {row().provider}/{row().model}
                              </td>
                              <td class="py-2 pr-3 text-right tabular-nums text-ink">
                                {formatNumber(inputTokens(row()))} /{" "}
                                {formatNumber(Number(row().output))}
                              </td>
                              <td class="py-2 pr-3 text-right tabular-nums text-ink-muted">
                                {Number(row().cacheRead) > 0
                                  ? `${formatNumber(Number(row().cacheRead))} (${cacheHitPct(row())}%)`
                                  : "—"}
                              </td>
                              <td class="py-2 pr-3 text-right tabular-nums text-ink-muted">
                                {row().costMicroUsd !== null
                                  ? formatUsdFromMicroUsd(row().costMicroUsd as string)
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
            </>
          );
        }}
      </Show>
    </section>
  );
}

type PolicyDraft = {
  computeTier: ComputeTier;
  sandboxes: number | null;
  parallelBuilds: number;
  monthlyTokens: number | null;
  monthlyUsd: number | null;
  perRunTokens: number | null;
  perRunUsd: number | null;
  deliveryPolicy: DeliveryPolicy;
  egressHosts: string[];
  timezone: string;
};

function isPolicyDraftDirty(a: PolicyDraft, b: PolicyDraft, checkTimezone: boolean): boolean {
  if (
    a.computeTier !== b.computeTier ||
    a.sandboxes !== b.sandboxes ||
    a.parallelBuilds !== b.parallelBuilds ||
    a.monthlyTokens !== b.monthlyTokens ||
    a.monthlyUsd !== b.monthlyUsd ||
    a.perRunTokens !== b.perRunTokens ||
    a.perRunUsd !== b.perRunUsd ||
    a.deliveryPolicy !== b.deliveryPolicy ||
    (checkTimezone && a.timezone !== b.timezone) ||
    a.egressHosts.length !== b.egressHosts.length
  )
    return true;
  return a.egressHosts.some((h, i) => h !== b.egressHosts[i]);
}

export function LimitsPoliciesSettings(props: {
  active?: boolean | undefined;
  projectID?: string | undefined;
  project?: { id: string; name: string } | undefined;
  systemManager?: boolean | undefined;
  scope?: SettingsRouteScope | undefined;
  onScopeChange: (scope: "project" | "system") => void;
}) {
  const effectiveProjectID = () => props.project?.id ?? props.projectID;
  const selectedScope = createMemo(() =>
    resolveUsageSettingsScope(effectiveProjectID(), props.scope, props.systemManager),
  );
  const [egressInput, setEgressInput] = createSignal("");
  const [egressError, setEgressError] = createSignal("");

  const scope = createMemo(() =>
    selectedScope() === "project" ? (effectiveProjectID() ?? null) : null,
  );
  const saveState = createSettingsAction({ scope });
  const policies = createAsyncRead<PolicySettingsView, { readonly projectID: string | null }>({
    scope: () => (props.active !== false ? ({ projectID: scope() } as const) : undefined),
    readSource: ({ projectID }) => ({
      projectId: projectID ?? SYSTEM_SCOPE_PROJECT_ID,
      scope: "policy" as const,
      resourceId: projectID ?? SYSTEM_SCOPE_PROJECT_ID,
    }),
    fetch: (target, signal) => rpc.getPolicies({ projectId: target.projectID }, signal),
    fallbackError: t("settingsCore.usageUnavailable"),
  });

  const view = policies.data;
  const baselineFor = (v: PolicySettingsView | undefined): PolicyDraft => {
    const p = v ? (scope() ? v.project : v.kabiro) : null;
    const rawDelivery = (p?.deliveryPolicy ??
      v?.kabiro.deliveryPolicy ??
      "standard") as DeliveryPolicy;
    const autoQ = p?.autoQueueLowBlastRadius ?? v?.kabiro.autoQueueLowBlastRadius ?? true;
    const deliveryPolicy: DeliveryPolicy =
      rawDelivery === "standard" && !autoQ ? "human-approval" : rawDelivery;
    return {
      computeTier: (p?.computeTier ?? v?.kabiro.computeTier ?? "small") as ComputeTier,
      sandboxes: (p?.sandboxes ?? null) as number | null,
      parallelBuilds: p?.parallelBuilds ?? v?.kabiro.parallelBuilds ?? 3,
      monthlyTokens: p?.monthlyTokens ?? null,
      monthlyUsd: p?.monthlyUsd ?? null,
      perRunTokens: p?.perRunTokens ?? null,
      perRunUsd: p?.perRunUsd ?? null,
      deliveryPolicy,
      egressHosts: [...(p?.egressHosts ?? [])],
      timezone: v?.timezone ?? "UTC",
    };
  };
  const form = createSettingsDraftStore({
    scope,
    source: view,
    toDraft: baselineFor,
    isDirty: (d, cur) => Boolean(cur?.canEdit && isPolicyDraftDirty(d, baselineFor(cur), !scope())),
    onScopeChange: () => {
      setEgressInput("");
      setEgressError("");
      saveState.reset();
    },
  });

  const disabled = () => !view()?.canEdit || saveState.busy();
  const error = () => saveState.error() || policies.error();
  const authority = () => resolveAuthority(scope(), view());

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
    const current = form.baseline();
    if (!current) return;
    void saveState.run(
      async () => {
        const next = await rpc
          .saveUsage({
            projectId: target,
            input: {
              expectedVersion: current.version,
              policy: {
                computeTier: form.draft.computeTier,
                sandboxes: form.draft.sandboxes,
                parallelBuilds: form.draft.parallelBuilds,
                autoQueueLowBlastRadius: form.draft.deliveryPolicy === "standard",
                monthlyTokens: form.draft.monthlyTokens,
                monthlyUsd: form.draft.monthlyUsd,
                perRunTokens: form.draft.perRunTokens,
                perRunUsd: form.draft.perRunUsd,
                deliveryPolicy: form.draft.deliveryPolicy,
                egressHosts: snapshot(form.draft.egressHosts),
              },
              ...(!target ? { timezone: form.draft.timezone } : {}),
            },
          })
          .catch(async (cause: unknown) => {
            if (
              cause &&
              typeof cause === "object" &&
              (("code" in cause && cause.code === "conflict") ||
                ("status" in cause && cause.status === 409)) &&
              !saveState.disposed() &&
              scope() === target
            ) {
              await policies.reload();
              if (!saveState.disposed() && scope() === target && !policies.error())
                form.rebase(policies.data(), target);
            }
            throw cause;
          });
        if (scope() !== target) return;
        form.sync(next, target);
        policies.mutate(next);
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
      class="usage-settings limits-policies-settings grid gap-0 min-w-0 [&>section]:min-w-0 [&_small]:text-xs [&_small]:text-ink-muted"
      aria-label={t("settingsCore.navLimitsPolicies")}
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
          void policies.reload();
        }}
      />
      <Show when={error() && view()}>
        <p role="alert" class="m-0 text-sm text-danger">
          {error()}
        </p>
      </Show>

      <Show
        when={view()}
        fallback={
          <Show when={policies.loading() && !error()}>
            <SettingsCardSkeleton />
            <SettingsCardSkeleton />
          </Show>
        }
      >
        {(current) => (
          <form
            class="grid min-w-0 gap-0"
            onSubmit={(e) => {
              e.preventDefault();
              if (current().canEdit && form.dirty() && !saveState.busy()) saveChanges();
            }}
          >
            <SettingsCard title={t("settingsCore.usageComputeTitle")}>
              <div class="grid gap-4">
                <fieldset aria-label={t("settingsCore.usageComputeTier")} class="m-0 border-0 p-0">
                  <ToggleGroup
                    aria-label={t("settingsCore.usageComputeTier")}
                    deselectable={false}
                    value={[form.draft.computeTier]}
                    disabled={disabled()}
                    class="grid grid-cols-1 @min-[520px]/workspace:grid-cols-2 @min-[760px]/workspace:grid-cols-4 gap-2"
                    onValueChange={([next]) => {
                      if (next && next !== form.draft.computeTier)
                        form.patch({ computeTier: next as ComputeTier });
                    }}
                  >
                    <For each={TIERS} keyed={([tier]) => tier}>
                      {(entry) => (
                        <Toggle value={entry()[0]} class={CARD_TOGGLE_CLASS} disabled={disabled()}>
                          <strong class="text-sm text-ink">{t(entry()[1])}</strong>
                          <span class="text-xs font-medium tabular-nums text-river-deep">
                            {t(entry()[2])}
                          </span>
                          <span class="text-xs text-ink-muted">{t(entry()[3])}</span>
                        </Toggle>
                      )}
                    </For>
                  </ToggleGroup>
                </fieldset>

                <div class="divide-y divide-line-subtle rounded-sm border border-line-subtle bg-subpane/40">
                  <PolicySelectRow
                    id="limits-sandboxes"
                    label={t("settingsCore.usageFieldSandboxes")}
                    presets={SANDBOX_PRESETS}
                    value={form.draft.sandboxes}
                    disabled={disabled()}
                    format={(preset) =>
                      preset === null ? t("settingsCore.usageCapUnlimited") : String(preset)
                    }
                    onChange={(sandboxes) => form.patch({ sandboxes })}
                  />
                  <PolicySelectRow
                    id="limits-parallel-builds"
                    label={t("settingsCore.usageFieldParallelBuilds")}
                    description={t("settingsCore.usageParallelBuildsDescription")}
                    presets={
                      scope()
                        ? PARALLEL_BUILD_PRESETS.filter((n) => n <= current().kabiro.parallelBuilds)
                        : PARALLEL_BUILD_PRESETS
                    }
                    value={form.draft.parallelBuilds}
                    disabled={disabled()}
                    format={(preset) => String(preset ?? 3)}
                    onChange={(next) => next !== null && form.patch({ parallelBuilds: next })}
                  />
                  <Show when={current().canEdit || form.draft.egressHosts.length > 0}>
                    <div class="grid gap-2.5 px-3.5 py-3">
                      <span class="text-sm font-medium text-ink">
                        {t("settingsCore.usageEgressHostsLabel")}
                      </span>
                      <Show when={current().canEdit}>
                        <div class="flex gap-2 max-w-md">
                          <Input
                            placeholder={t("settingsCore.usageEgressHostsPlaceholder")}
                            disabled={disabled()}
                            value={egressInput()}
                            onValueChange={setEgressInput}
                            onKeyDown={(e) => {
                              if (e.key === "Enter") {
                                e.preventDefault();
                                addEgressHost();
                              }
                            }}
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
                        <div class="divide-y divide-line-subtle rounded-xs border border-line-subtle bg-input/60">
                          <For each={form.draft.egressHosts} keyed={(host) => host}>
                            {(host) => (
                              <div class="flex items-center justify-between gap-2 px-3 py-1.5 text-xs">
                                <span class="font-mono text-ink">{host()}</span>
                                <Show when={current().canEdit}>
                                  <Button
                                    variant="icon"
                                    size="xs"
                                    aria-label={t("settingsCore.usageEgressHostsRemoveAria", {
                                      host: host(),
                                    })}
                                    class="rounded-xs text-ink-muted hover:text-ink"
                                    disabled={disabled()}
                                    onClick={() =>
                                      form.patch({
                                        egressHosts: form.draft.egressHosts.filter(
                                          (h) => h !== host(),
                                        ),
                                      })
                                    }
                                  >
                                    <Icon name="close" />
                                  </Button>
                                </Show>
                              </div>
                            )}
                          </For>
                        </div>
                      </Show>
                    </div>
                  </Show>
                </div>
              </div>
            </SettingsCard>

            <SettingsCard
              title={t("settingsCore.limitsBudgetCapsTitle")}
              description={t("settingsCore.limitsBudgetCapsDesc")}
            >
              <div class="divide-y divide-line-subtle rounded-sm border border-line-subtle bg-subpane/40">
                <PolicySelectRow
                  id="limits-monthly-usd"
                  label={t("settingsCore.limitsFieldMonthlyUsd")}
                  presets={MONTHLY_USD_PRESETS}
                  value={form.draft.monthlyUsd}
                  disabled={disabled()}
                  format={formatUsdPreset}
                  onChange={(monthlyUsd) => form.patch({ monthlyUsd })}
                />
                <PolicySelectRow
                  id="limits-per-run-usd"
                  label={t("settingsCore.limitsFieldPerRunUsd")}
                  description={t("settingsCore.limitsPerRunUsdDesc")}
                  presets={PER_RUN_USD_PRESETS}
                  value={form.draft.perRunUsd}
                  disabled={disabled()}
                  format={formatUsdPreset}
                  onChange={(perRunUsd) => form.patch({ perRunUsd })}
                />
                <PolicySelectRow
                  id="limits-monthly-tokens"
                  label={t("settingsCore.usageFieldMonthlyTokens")}
                  description={t("settingsCore.usageMonthlyTokensDescription")}
                  presets={TOKEN_PRESETS}
                  value={form.draft.monthlyTokens}
                  disabled={disabled()}
                  format={formatTokenPreset}
                  onChange={(monthlyTokens) => form.patch({ monthlyTokens })}
                />
                <PolicySelectRow
                  id="limits-per-run-tokens"
                  label={t("settingsCore.limitsFieldPerRunTokens")}
                  presets={PER_RUN_TOKEN_PRESETS}
                  value={form.draft.perRunTokens}
                  disabled={disabled()}
                  format={formatTokenPreset}
                  onChange={(perRunTokens) => form.patch({ perRunTokens })}
                />
                <Show when={!scope() && current().canEdit}>
                  <div class="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-3.5 py-3">
                    <label for="limits-timezone" class="text-sm font-medium text-ink">
                      {t("settingsCore.usageInstallationTimezone")}
                    </label>
                    <div class="w-48 flex-none max-[520px]:w-full">
                      <Input
                        id="limits-timezone"
                        disabled={disabled()}
                        value={form.draft.timezone}
                        onValueChange={(timezone) => form.patch({ timezone })}
                      />
                    </div>
                  </div>
                </Show>
              </div>
            </SettingsCard>

            <SettingsCard
              title={t("settingsCore.limitsDeliveryPolicyTitle")}
              description={t("settingsCore.limitsDeliveryPolicyDesc")}
            >
              <ToggleGroup
                aria-label={t("settingsCore.limitsDeliveryPolicyTitle")}
                deselectable={false}
                value={[form.draft.deliveryPolicy]}
                disabled={disabled()}
                class="grid grid-cols-1 @min-[680px]/workspace:grid-cols-3 gap-2.5"
                onValueChange={([next]) => {
                  if (next && next !== form.draft.deliveryPolicy)
                    form.patch({ deliveryPolicy: next as DeliveryPolicy });
                }}
              >
                <For each={DELIVERY_POLICIES} keyed={([policy]) => policy}>
                  {(entry) => (
                    <Toggle value={entry()[0]} class={CARD_TOGGLE_CLASS} disabled={disabled()}>
                      <div class="mb-1.5 flex w-full items-center justify-between gap-2">
                        <span class="inline-grid size-7 place-items-center rounded-xs border border-line-subtle bg-input/70 text-ink-muted group-aria-pressed/card:border-line-accent group-aria-pressed/card:bg-river-soft group-aria-pressed/card:text-river-deep [&_svg]:size-4">
                          <Icon name={entry()[1]} />
                        </span>
                        <span
                          class="inline-grid size-4 place-items-center rounded-pill border border-line-default text-transparent transition-colors group-aria-pressed/card:border-river-deep group-aria-pressed/card:bg-river-deep group-aria-pressed/card:text-ink-inverse [&_svg]:size-2.5"
                          aria-hidden="true"
                        >
                          <Icon name="check" />
                        </span>
                      </div>
                      <strong class="text-sm text-ink">{t(entry()[2])}</strong>
                      <span class="text-xs leading-relaxed text-ink-muted">{t(entry()[3])}</span>
                    </Toggle>
                  )}
                </For>
              </ToggleGroup>
            </SettingsCard>

            <Show when={current().canEdit}>
              <footer
                class={`mt-6 flex max-w-[var(--settings-canvas-max,52rem)] flex-wrap items-center justify-between gap-3 ${
                  form.dirty()
                    ? "sticky bottom-3 z-10 rounded-md border border-line-subtle bg-popover/95 px-4 py-2.5 shadow-float backdrop-blur-md"
                    : "border-t border-line-subtle pt-3"
                }`}
              >
                <span role="status" class="text-xs text-ink-muted">
                  {form.dirty()
                    ? t("settingsCore.limitsUnsavedNotice")
                    : saveState.notice() || t("settingsCore.limitsAppliesNewWork")}
                </span>
                <Show when={form.dirty()}>
                  <div class="flex items-center gap-2">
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
                    <Button type="submit" variant="primary" size="md" disabled={saveState.busy()}>
                      {t(saveState.busy() ? "common.saving" : "settingsCore.usageSaveChanges")}
                    </Button>
                  </div>
                </Show>
              </footer>
            </Show>
          </form>
        )}
      </Show>
      <Show when={selectedScope() === "system" && props.systemManager}>
        <PersonalSandboxPolicyCard active={props.active !== false} />
      </Show>
    </section>
  );
}
