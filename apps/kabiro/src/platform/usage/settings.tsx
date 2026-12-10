import { createEffect, createMemo, createSignal, For, onSettled, Show, untrack } from "solid-js";
import {
  type ExecutionPolicy,
  executionPolicy,
  type UsageRate,
  type UsageSettingsView,
  usageRate,
} from "#domain/usage";
import { type TranslationKey, t } from "../../app/i18n/client";
import {
  createChangeEffect,
  createLiveQuery,
  SYSTEM_SCOPE_PROJECT_ID,
} from "../../app/realtime/reads";
import { Input } from "../../app/ui/input";
import {
  SettingsAuthorityBadge,
  SettingsCardSkeleton,
  SettingsScopeTabs,
} from "../../app/ui/settings-controls";
import { SettingsDialog } from "../../app/ui/settings-dialog";
import { plainErrorMessage } from "../../shared/command-error";
import { serverCall } from "../server-functions/result";
import {
  getContractPrices,
  getCurrentCompute,
  getUsage,
  saveContractPrices,
} from "../server-functions/usage";
import { UsageComputeCard, UsageLedgerCard, UsageSpendingCard } from "./settings-cards";
import {
  buildUsageScopeOptions,
  type CurrentComputeSnapshot,
  createUsageRetry,
  initialUsagePolicyFor,
  isClientValidationError,
  isPresetValue,
  isUsagePolicyDirty,
  type RetryUsageSave,
  resolveForcedScope,
  resolveUsageAuthority,
  SANDBOX_PRESETS,
  SPENDING_PRESETS,
  samePolicy,
  submitUsagePolicy,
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
  createChangeEffect(
    () => [effectiveProjectID(), props.systemManager] as const,
    ([projectID, systemManager]) => {
      const forced = resolveForcedScope(projectID, systemManager);
      if (forced) setSelectedScope(forced);
    },
  );
  const activeProjectID = () => (selectedScope() === "project" ? effectiveProjectID() : undefined);

  const [policy, setPolicy] = createSignal<ExecutionPolicy>(executionPolicy.parse({}));
  const [savedPolicy, setSavedPolicy] = createSignal<ExecutionPolicy>(executionPolicy.parse({}));
  const [timezone, setTimezone] = createSignal("UTC");
  const [customCapOpen, setCustomCapOpen] = createSignal(false);
  const [customSandboxesOpen, setCustomSandboxesOpen] = createSignal(false);
  const [advancedOpen, setAdvancedOpen] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [saveError, setSaveError] = createSignal("");
  const [notice, setNotice] = createSignal("");
  const [pricesOpen, setPricesOpen] = createSignal(false);
  const [hasRetry, setHasRetry] = createSignal(false);
  let epoch = 0;
  let retry: RetryUsageSave | undefined;

  const scope = () => activeProjectID() ?? null;
  const activeScope = () => (props.active !== false ? scope() : undefined);
  let syncedScope: string | null | undefined;

  function syncDraft(value: UsageSettingsView, target: string | null = scope()) {
    const baseline = initialUsagePolicyFor(value, target ?? undefined);
    syncedScope = target;
    setSavedPolicy(baseline);
    setPolicy(baseline);
    setTimezone(value.timezone);
    setCustomCapOpen(isPresetValue(baseline.codingUSD, SPENDING_PRESETS));
    setCustomSandboxesOpen(isPresetValue(baseline.sandboxes, SANDBOX_PRESETS));
  }

  const usage = createLiveQuery<UsageSettingsView, string | null>({
    scope: activeScope,
    readSource: () => null,
    fetch: (target, signal) =>
      serverCall(getUsage({ data: [target], ...(signal ? { signal } : {}) })),
    fallbackError: t("settingsCore.usageUnavailable"),
    staleCacheKey: (target) => `usage:${target ?? "system"}`,
  });

  const computeQuery = createLiveQuery<CurrentComputeSnapshot, string | null>({
    scope: activeScope,
    readSource: (target) => ({
      projectId: target ?? SYSTEM_SCOPE_PROJECT_ID,
      scope: "lifecycle",
      resourceId: target ?? SYSTEM_SCOPE_PROJECT_ID,
    }),
    fetch: (target, signal) =>
      serverCall(getCurrentCompute({ data: [target], ...(signal ? { signal } : {}) })),
    fallbackError: "",
    staleCacheKey: (target) => `usage-compute:${target ?? "system"}`,
  });

  const view = usage.data;
  const compute = computeQuery.data;
  const error = () => saveError() || usage.error();

  const isDirty = createMemo(() =>
    isUsagePolicyDirty(view(), policy(), savedPolicy(), activeProjectID(), timezone(), samePolicy),
  );

  const initialUsage = untrack(view);
  if (initialUsage) syncDraft(initialUsage, untrack(scope));

  createChangeEffect(
    () => [scope(), view()] as const,
    ([currentScope, value]) => {
      if (!value) return;
      if (syncedScope === currentScope && untrack(isDirty)) return;
      syncDraft(value, currentScope);
    },
  );

  createEffect(scope, () => {
    epoch++;
    setSaveError("");
    setNotice("");
    setAdvancedOpen(false);
    setPricesOpen(false);
    retry = undefined;
    setHasRetry(false);
    setBusy(false);
  });

  function discardChanges() {
    const current = view();
    if (!current || hasRetry()) return;
    syncDraft(current);
    setSaveError("");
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
    setSaveError("");
    setNotice("");
    await submitUsagePolicy({
      target: scope(),
      retry,
      isCurrent: () => generation === epoch,
      onSuccess: (value) => {
        retry = undefined;
        setHasRetry(false);
        usage.mutate(value);
        syncDraft(value);
        setNotice(t("settingsCore.usageSaved"));
      },
      onClientError: () => {
        retry = undefined;
        setHasRetry(false);
      },
      onError: setSaveError,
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
          setSaveError("");
          void usage.reload();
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

type ContractPriceRows = Extract<
  Awaited<ReturnType<typeof getContractPrices>>,
  { ok: true }
>["value"]["rates"];
type Tier = UsageRate["tiers"][number];
const emptyTier = (): Tier => ({
  above: 0,
  input: null,
  output: null,
  cacheRead: null,
  cacheWrite: null,
});
const buckets: ReadonlyArray<{
  readonly key: "input" | "output" | "cacheRead" | "cacheWrite";
  readonly labelKey: TranslationKey;
}> = [
  { key: "input", labelKey: "settingsCore.usageBucketInput" },
  { key: "output", labelKey: "settingsCore.usageBucketOutput" },
  { key: "cacheRead", labelKey: "settingsCore.usageBucketCacheRead" },
  { key: "cacheWrite", labelKey: "settingsCore.usageBucketCacheWrite" },
];

type PriceSaveCommand = {
  commandID: string;
  version: number;
  provider: string;
  model: string;
  tiers: Tier[] | null;
};

function buildPriceSaveCommand(
  identity: { provider: string; model: string },
  version: number,
  currentTiers: Tier[],
  restore: boolean,
): PriceSaveCommand {
  if (!restore) {
    usageRate.parse({
      ...identity,
      source: "contract",
      fetchedAt: new Date().toISOString(),
      tiers: currentTiers,
    });
  }
  return {
    commandID: crypto.randomUUID(),
    version,
    ...identity,
    tiers: restore ? null : currentTiers.map((tier) => ({ ...tier })),
  };
}

function ContractPrices() {
  const [rates, setRates] = createSignal<ContractPriceRows>([]);
  const [provider, setProvider] = createSignal("openai"),
    [model, setModel] = createSignal("");
  const [tiers, setTiers] = createSignal<Tier[]>([emptyTier()]);
  const [busy, setBusy] = createSignal(false),
    [error, setError] = createSignal(""),
    [notice, setNotice] = createSignal("");
  let disposed = false;
  let retry: PriceSaveCommand | undefined;
  onSettled(() => {
    void serverCall(getContractPrices({ data: [] }))
      .then((value) => {
        if (!disposed) setRates(value.rates);
      })
      .catch(() => {
        if (!disposed) setError(t("settingsCore.usagePricesUnavailable"));
      });
    return () => {
      disposed = true;
    };
  });
  const current = () =>
    rates().find((row) => row.provider === provider().trim() && row.model === model().trim());
  function choose(providerID: string, modelID: string) {
    if (busy() || retry) return;
    setProvider(providerID);
    setModel(modelID);
    setTiers(
      rates()
        .find((row) => row.provider === providerID && row.model === modelID)
        ?.rate?.tiers.map((tier) => ({ ...tier })) ?? [emptyTier()],
    );
    setNotice("");
    setError("");
  }
  async function save(restore = false) {
    if (busy() || !model().trim()) return;
    const identity = { provider: provider().trim(), model: model().trim() };
    try {
      retry ??= buildPriceSaveCommand(identity, current()?.version ?? 0, tiers(), restore);
      setBusy(true);
      setError("");
      await serverCall(saveContractPrices({ data: [retry] }));
      const value = await serverCall(getContractPrices({ data: [] }));
      if (disposed) return;
      setRates(value.rates);
      retry = undefined;
      setNotice(t("settingsCore.usagePricesSaved"));
    } catch (cause) {
      if (!disposed) {
        if (isClientValidationError(cause)) retry = undefined;
        setError(
          cause instanceof Error
            ? plainErrorMessage(cause.message)
            : t("settingsCore.usagePricesSaveFailed"),
        );
      }
    } finally {
      if (!disposed) setBusy(false);
    }
  }
  return (
    <div class="usage-contract-prices">
      <p class="usage-note text-ink-muted text-xs leading-[var(--leading-body)] m-0">
        {t("settingsCore.usagePricesNote")}
      </p>
      <Show when={rates().length}>
        <div class="usage-price-models flex flex-wrap gap-2 my-3">
          <For each={rates()}>
            {(row) => (
              <button
                type="button"
                class="quiet-button"
                disabled={busy() || Boolean(retry)}
                onClick={() => choose(row.provider, row.model)}
              >
                {row.provider} / {row.model}
                {row.rate ? "" : t("settingsCore.usageCatalogueSuffix")}
              </button>
            )}
          </For>
        </div>
      </Show>
      <form
        class="grid grid-cols-[minmax(0,1fr)] min-w-0 gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <fieldset class="m-0 p-0 border-0 min-w-0" disabled={busy() || Boolean(retry)}>
          <legend class="text-sm font-medium mb-2">
            {t("settingsCore.usageExactProviderModel")}
          </legend>
          <div class="usage-fields grid grid-cols-[repeat(2,minmax(0,1fr))] gap-3 mt-3 max-[760px]:grid-cols-[minmax(0,1fr)]">
            <label class="grid gap-2 text-sm min-w-0 [overflow-wrap:anywhere]">
              {t("settingsCore.modelsProviderLabel")}
              <Input value={provider()} onValueChange={(next) => choose(next, model())} />
            </label>
            <label class="grid gap-2 text-sm min-w-0 [overflow-wrap:anywhere]">
              {t("settingsCore.modelsModelLabel")}
              <Input value={model()} onValueChange={(next) => choose(provider(), next)} />
            </label>
          </div>
          <For each={tiers()}>
            {(tier, index) => (
              <div class="usage-fields grid grid-cols-[repeat(2,minmax(0,1fr))] gap-3 mt-3 max-[760px]:grid-cols-[minmax(0,1fr)]">
                <label class="grid gap-2 text-sm min-w-0 [overflow-wrap:anywhere]">
                  {index() === 0
                    ? t("settingsCore.usageBaseContext")
                    : t("settingsCore.usageAboveContextTokens")}
                  <Input
                    type="number"
                    min="0"
                    step="1"
                    value={String(tier.above)}
                    disabled={index() === 0}
                    onValueChange={(next) =>
                      setTiers((previous) =>
                        previous.map((value, i) =>
                          i === index() ? { ...value, above: Number(next) } : value,
                        ),
                      )
                    }
                  />
                </label>
                <For each={buckets}>
                  {(bucket) => (
                    <label class="grid gap-2 text-sm min-w-0 [overflow-wrap:anywhere]">
                      {t(bucket.labelKey)}
                      <Input
                        type="number"
                        min="0"
                        step="any"
                        placeholder={t("settingsCore.usageRateUnknownPlaceholder")}
                        value={tier[bucket.key] == null ? "" : String(tier[bucket.key])}
                        onValueChange={(value) => {
                          setTiers((previous) =>
                            previous.map((tier, i) =>
                              i === index()
                                ? { ...tier, [bucket.key]: value === "" ? null : Number(value) }
                                : tier,
                            ),
                          );
                        }}
                      />
                    </label>
                  )}
                </For>
                <Show when={index() > 0}>
                  <button
                    type="button"
                    class="quiet-button justify-self-start"
                    onClick={() => setTiers((previous) => previous.filter((_, i) => i !== index()))}
                  >
                    {t("settingsCore.usageRemoveContextTier")}
                  </button>
                </Show>
              </div>
            )}
          </For>
          <button
            type="button"
            class="quiet-button justify-self-start"
            disabled={tiers().length >= 8}
            onClick={() =>
              setTiers((previous) => [
                ...previous,
                { ...emptyTier(), above: (previous.at(-1)?.above ?? 0) + 200000 },
              ])
            }
          >
            {t("settingsCore.usageAddContextTier")}
          </button>
        </fieldset>
        <div class="usage-price-actions flex flex-wrap gap-2 my-3">
          <Show when={current()?.rate && !retry}>
            <button
              type="button"
              class="quiet-button"
              disabled={busy()}
              onClick={() => void save(true)}
            >
              {t("settingsCore.usageUseCataloguePrices")}
            </button>
          </Show>
          <button type="submit" class="primary-button" disabled={busy() || !model().trim()}>
            {busy()
              ? t("common.saving")
              : retry
                ? t("settingsCore.usageRetryExactSave")
                : t("settingsCore.usageSaveContractPrices")}
          </button>
        </div>
        <Show when={error()}>
          <p role="alert">{error()}</p>
        </Show>
        <Show when={notice()}>
          <p role="status">{notice()}</p>
        </Show>
      </form>
    </div>
  );
}
