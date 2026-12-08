import { createEffect, createMemo, createSignal, Show, untrack } from "solid-js";
import { type ExecutionPolicy, executionPolicy } from "#domain/conversation/execution-policy";
import type { UsageSettingsView } from "#domain/conversation/usage-view";
import { t } from "../../app/i18n/client";
import {
  SettingsAuthorityBadge,
  SettingsCardSkeleton,
  SettingsScopeTabs,
} from "../../app/ui/settings-controls";
import { SettingsDialog } from "../../app/ui/settings-dialog";
import { observeKabiroRead } from "../../app/realtime/reads";
import { ContractPrices } from "./contract-prices";
import { UsageComputeCard, UsageLedgerCard, UsageSpendingCard } from "./settings-cards";
import {
  buildUsageScopeOptions,
  type CurrentComputeSnapshot,
  createUsageRetry,
  fetchUsageSnapshot,
  initialUsagePolicyFor,
  isPresetValue,
  isUsagePolicyDirty,
  lifecycleReadScope,
  type RetryUsageSave,
  refreshComputeSilently,
  resolveForcedScope,
  resolveUsageAuthority,
  SANDBOX_PRESETS,
  SPENDING_PRESETS,
  samePolicy,
  submitUsagePolicy,
  subscribeComputeRefresh,
} from "./settings-state";

function UsageSettingsScopeBar(props: {
  canSwitchScope: boolean;
  scopeOptions: ReturnType<typeof buildUsageScopeOptions>;
  selectedScope: "project" | "system";
  authority: ReturnType<typeof resolveUsageAuthority>;
  onChangeScope: (next: "project" | "system") => void;
}) {
  return (
    <div class="settings-scope-bar">
      <Show when={props.canSwitchScope}>
        <SettingsScopeTabs
          label={t("settingsCore.usageScopeLabel")}
          options={props.scopeOptions}
          value={props.selectedScope}
          onChange={props.onChangeScope}
        />
      </Show>
      <div class="settings-scope-bar-controls">
        <SettingsAuthorityBadge
          label={props.authority.label}
          tone={props.authority.tone}
          detail={props.authority.detail}
        />
      </div>
    </div>
  );
}

function UsageSettingsBanners(props: {
  error: string;
  hasView: boolean;
  notice: string;
  onReload: () => void;
}) {
  return (
    <>
      <Show when={props.error && !props.hasView}>
        <div class="usage-load-error grid gap-2 justify-items-start [&_p]:m-0">
          <p role="alert">{props.error}</p>
          <button
            type="button"
            class="quiet-button justify-self-start"
            onClick={() => props.onReload()}
          >
            {t("settingsCore.usageReloadButton")}
          </button>
        </div>
      </Show>
      <Show when={props.error && props.hasView}>
        <p role="alert" class="m-0 text-sm text-danger">
          {props.error}
        </p>
      </Show>
      <Show when={props.notice}>
        <p
          role="status"
          class="usage-note text-ink-muted text-xs leading-[var(--leading-body)] m-0"
        >
          {props.notice}
        </p>
      </Show>
    </>
  );
}

export function UsageSettings(props: {
  active?: boolean | undefined;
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
      const forced = resolveForcedScope(projectID, systemManager);
      if (forced) setSelectedScope(forced);
    },
  );
  const activeProjectID = () => (selectedScope() === "project" ? effectiveProjectID() : undefined);

  const [view, setView] = createSignal<UsageSettingsView>();
  const [compute, setCompute] = createSignal<CurrentComputeSnapshot>();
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
  const [hasRetry, setHasRetry] = createSignal(false);
  let epoch = 0;
  let retry: RetryUsageSave | undefined;

  const scope = () => activeProjectID() ?? null;
  const usageRead = createMemo(() => {
    attempt();
    return fetchUsageSnapshot(scope());
  });

  function publish(value: UsageSettingsView) {
    const baseline = initialUsagePolicyFor(value, activeProjectID());
    setView(value);
    setSavedPolicy(baseline);
    setPolicy(baseline);
    setTimezone(value.timezone);
    setCustomCapOpen(isPresetValue(baseline.codingUSD, SPENDING_PRESETS));
    setCustomSandboxesOpen(isPresetValue(baseline.sandboxes, SANDBOX_PRESETS));
  }

  createEffect(scope, (target) => {
    const current = ++epoch;
    setView(undefined);
    setCompute(undefined);
    setError("");
    setNotice("");
    setAdvancedOpen(false);
    setPricesOpen(false);
    retry = undefined;
    setHasRetry(false);
    setBusy(false);
    return subscribeComputeRefresh(
      target,
      () => current === epoch && props.active !== false,
      setCompute,
    );
  });

  observeKabiroRead(
    () => (props.active !== false ? lifecycleReadScope(activeProjectID()) : null),
    () => refreshComputeSilently(scope(), setCompute),
  );

  createEffect(
    () => [usageRead(), scope()] as const,
    ([result, current]) => {
      if (result.target !== current) return;
      if (result.ok) publish(result.value);
      else setError(result.message);
    },
  );

  const isDirty = createMemo(() =>
    isUsagePolicyDirty(view(), policy(), savedPolicy(), activeProjectID(), timezone(), samePolicy),
  );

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
      retry = createUsageRetry(current, policy(), activeProjectID(), timezone());
      setHasRetry(true);
    }
    setError("");
    setNotice("");
    await submitUsagePolicy({
      target: scope(),
      retry,
      isCurrent: () => generation === epoch,
      onSuccess: (value) => {
        retry = undefined;
        setHasRetry(false);
        publish(value);
        setNotice(t("settingsCore.usageSaved"));
      },
      onClientError: () => {
        retry = undefined;
        setHasRetry(false);
      },
      onError: setError,
      onBusy: setBusy,
    });
  }

  const coding = () => view()?.scopes.find((s) => s.scope === (activeProjectID() ?? null));
  const scopeOptions = createMemo(() =>
    buildUsageScopeOptions(effectiveProjectID(), props.project?.name, props.systemManager),
  );
  const authority = () => resolveUsageAuthority(activeProjectID(), view());
  const disabled = () => !view()?.canEdit || busy() || hasRetry();
  const patchPolicy = (patch: Partial<ExecutionPolicy>) =>
    setPolicy((prev) => ({ ...prev, ...patch }));

  return (
    <section
      class="usage-settings grid gap-4 min-w-0 max-[760px]:px-4 [&>section]:min-w-0 [&_small]:text-xs [&_small]:text-ink-muted"
      aria-label={t("settingsCore.navUsageLimits")}
    >
      <UsageSettingsScopeBar
        canSwitchScope={canSwitchScope()}
        scopeOptions={scopeOptions()}
        selectedScope={selectedScope()}
        authority={authority()}
        onChangeScope={setSelectedScope}
      />

      <UsageSettingsBanners
        error={error()}
        hasView={Boolean(view())}
        notice={notice()}
        onReload={() => {
          setError("");
          setAttempt((count) => count + 1);
        }}
      />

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
            <UsageSpendingCard
              value={value()}
              coding={coding()}
              activeProjectID={activeProjectID()}
              policy={policy()}
              customCapOpen={customCapOpen()}
              disabled={disabled()}
              isDirty={isDirty()}
              hasRetry={hasRetry()}
              busy={busy()}
              onOpenPrices={() => setPricesOpen(true)}
              onDiscard={discardChanges}
              onSave={() => void save()}
              onSelectPreset={(preset) => {
                setCustomCapOpen(false);
                patchPolicy({ codingUSD: preset });
              }}
              onOpenCustomCap={() => setCustomCapOpen(true)}
              onCodingUsdChange={(codingUSD) => patchPolicy({ codingUSD })}
            />
            <UsageComputeCard
              value={value()}
              compute={compute()}
              policy={policy()}
              timezone={timezone()}
              activeProjectID={activeProjectID()}
              customSandboxesOpen={customSandboxesOpen()}
              advancedOpen={advancedOpen()}
              disabled={disabled()}
              isDirty={isDirty()}
              hasRetry={hasRetry()}
              busy={busy()}
              onToggleAdvanced={() => setAdvancedOpen((open) => !open)}
              onDiscard={discardChanges}
              onSave={() => void save()}
              onSelectTier={(computeTier) => patchPolicy({ computeTier })}
              onSelectOvercommit={(overcommitPercent) => patchPolicy({ overcommitPercent })}
              onSelectSandboxPreset={(sandboxes) => {
                setCustomSandboxesOpen(false);
                patchPolicy({ sandboxes });
              }}
              onOpenCustomSandboxes={() => setCustomSandboxesOpen(true)}
              onPatchPolicy={patchPolicy}
              onTimezoneChange={setTimezone}
            />
            <UsageLedgerCard value={value()} />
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
