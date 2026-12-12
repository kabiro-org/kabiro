import {
  createEffect,
  createMemo,
  createSignal,
  createStore,
  For,
  onSettled,
  Show,
  snapshot,
  untrack,
} from "solid-js";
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

type UsageDraftState = {
  policy: ExecutionPolicy;
  savedPolicy: ExecutionPolicy;
  timezone: string;
  customCapOpen: boolean;
  customSandboxesOpen: boolean;
  advancedOpen: boolean;
  pricesOpen: boolean;
};

type UsageSaveStatus =
  | { readonly kind: "idle" }
  | { readonly kind: "saving"; readonly retry: RetryUsageSave }
  | { readonly kind: "saved"; readonly notice: string }
  | { readonly kind: "error"; readonly message: string; readonly retry?: RetryUsageSave };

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

  const [draft, setDraft] = createStore<UsageDraftState>({
    policy: executionPolicy.parse({}),
    savedPolicy: executionPolicy.parse({}),
    timezone: "UTC",
    customCapOpen: false,
    customSandboxesOpen: false,
    advancedOpen: false,
    pricesOpen: false,
  });
  const [saveStatus, setSaveStatus] = createSignal<UsageSaveStatus>({ kind: "idle" });
  let epoch = 0;

  const busy = () => saveStatus().kind === "saving";
  const hasRetry = () => {
    const status = saveStatus();
    return (status.kind === "saving" || status.kind === "error") && Boolean(status.retry);
  };
  const saveError = () => {
    const status = saveStatus();
    return status.kind === "error" ? status.message : "";
  };
  const notice = () => {
    const status = saveStatus();
    return status.kind === "saved" ? status.notice : "";
  };

  const scope = () => activeProjectID() ?? null;
  const activeScope = () => (props.active !== false ? scope() : undefined);
  let syncedScope: string | null | undefined;

  function syncDraft(value: UsageSettingsView, target: string | null = scope()) {
    const baseline = initialUsagePolicyFor(value, target ?? undefined);
    syncedScope = target;
    setDraft((state) => {
      state.savedPolicy = structuredClone(baseline);
      state.policy = structuredClone(baseline);
      state.timezone = value.timezone;
      state.customCapOpen = isPresetValue(baseline.codingUSD, SPENDING_PRESETS);
      state.customSandboxesOpen = isPresetValue(baseline.sandboxes, SANDBOX_PRESETS);
    });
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
    isUsagePolicyDirty(
      view(),
      draft.policy,
      draft.savedPolicy,
      activeProjectID(),
      draft.timezone,
      samePolicy,
    ),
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
    setDraft((state) => {
      state.advancedOpen = false;
      state.pricesOpen = false;
    });
    setSaveStatus({ kind: "idle" });
  });

  function discardChanges() {
    const current = view();
    if (!current || hasRetry()) return;
    syncDraft(current);
    setSaveStatus({ kind: "idle" });
  }

  async function save(event?: Event) {
    event?.preventDefault();
    const current = view();
    if (!current?.canEdit || busy()) return;
    const generation = epoch;
    const status = saveStatus();
    const pendingRetry =
      (status.kind === "error" ? status.retry : undefined) ??
      createUsageRetry(current, snapshot(draft.policy), activeProjectID(), draft.timezone);
    let clientValidationFailed = false;
    let settled = false;
    setSaveStatus({ kind: "saving", retry: pendingRetry });
    await submitUsagePolicy({
      target: scope(),
      retry: pendingRetry,
      isCurrent: () => generation === epoch,
      onSuccess: (value) => {
        settled = true;
        usage.mutate(value);
        syncDraft(value);
        setSaveStatus({ kind: "saved", notice: t("settingsCore.usageSaved") });
      },
      onClientError: () => {
        clientValidationFailed = true;
      },
      onError: (message) => {
        settled = true;
        setSaveStatus(
          clientValidationFailed
            ? { kind: "error", message }
            : { kind: "error", message, retry: pendingRetry },
        );
      },
      onBusy: (active) => {
        if (!active && !settled) setSaveStatus({ kind: "idle" });
      },
    });
  }

  const coding = () => view()?.scopes.find((s) => s.scope === (activeProjectID() ?? null));
  const scopeOptions = createMemo(() =>
    buildUsageScopeOptions(effectiveProjectID(), props.project?.name, props.systemManager),
  );
  const authority = () => resolveUsageAuthority(activeProjectID(), view());
  const disabled = () => !view()?.canEdit || busy() || hasRetry();
  const patchPolicy = (patch: Partial<ExecutionPolicy>) =>
    setDraft((state) => {
      state.policy = { ...snapshot(state.policy), ...patch };
    });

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
          if (saveStatus().kind === "error") setSaveStatus({ kind: "idle" });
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
              policy={draft.policy}
              customCapOpen={draft.customCapOpen}
              disabled={disabled()}
              isDirty={isDirty()}
              hasRetry={hasRetry()}
              busy={busy()}
              onOpenPrices={() =>
                setDraft((state) => {
                  state.pricesOpen = true;
                })
              }
              onDiscard={discardChanges}
              onSave={() => void save()}
              onSelectPreset={(preset) => {
                setDraft((state) => {
                  state.customCapOpen = false;
                  state.policy = { ...snapshot(state.policy), codingUSD: preset };
                });
              }}
              onOpenCustomCap={() =>
                setDraft((state) => {
                  state.customCapOpen = true;
                })
              }
              onCodingUsdChange={(codingUSD) => patchPolicy({ codingUSD })}
            />
            <UsageComputeCard
              value={value()}
              compute={compute()}
              policy={draft.policy}
              timezone={draft.timezone}
              activeProjectID={activeProjectID()}
              customSandboxesOpen={draft.customSandboxesOpen}
              advancedOpen={draft.advancedOpen}
              disabled={disabled()}
              isDirty={isDirty()}
              hasRetry={hasRetry()}
              busy={busy()}
              onToggleAdvanced={() =>
                setDraft((state) => {
                  state.advancedOpen = !state.advancedOpen;
                })
              }
              onDiscard={discardChanges}
              onSave={() => void save()}
              onSelectTier={(computeTier) => patchPolicy({ computeTier })}
              onSelectOvercommit={(overcommitPercent) => patchPolicy({ overcommitPercent })}
              onSelectSandboxPreset={(sandboxes) => {
                setDraft((state) => {
                  state.customSandboxesOpen = false;
                  state.policy = { ...snapshot(state.policy), sandboxes };
                });
              }}
              onOpenCustomSandboxes={() =>
                setDraft((state) => {
                  state.customSandboxesOpen = true;
                })
              }
              onPatchPolicy={patchPolicy}
              onTimezoneChange={(next) =>
                setDraft((state) => {
                  state.timezone = next;
                })
              }
            />
            <UsageLedgerCard value={value()} />
            <SettingsDialog
              open={draft.pricesOpen && !activeProjectID()}
              title={t("settingsCore.usageContractPrices")}
              subtitle={t("settingsCore.usageContractPricesSubtitle")}
              wide
              onClose={() =>
                setDraft((state) => {
                  state.pricesOpen = false;
                })
              }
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

type ContractPricesDraft = {
  rates: ContractPriceRows;
  provider: string;
  model: string;
  tiers: Tier[];
};

type ContractPriceSaveStatus =
  | { readonly kind: "idle" }
  | { readonly kind: "saving"; readonly retry: PriceSaveCommand }
  | { readonly kind: "saved"; readonly notice: string }
  | { readonly kind: "error"; readonly message: string; readonly retry?: PriceSaveCommand };

function ContractPrices() {
  const [draft, setDraft] = createStore<ContractPricesDraft>({
    rates: [],
    provider: "openai",
    model: "",
    tiers: [emptyTier()],
  });
  const [saveStatus, setSaveStatus] = createSignal<ContractPriceSaveStatus>({ kind: "idle" });
  let disposed = false;

  const busy = () => saveStatus().kind === "saving";
  const pendingRetry = () => {
    const status = saveStatus();
    return status.kind === "saving" || status.kind === "error" ? status.retry : undefined;
  };
  const error = () => {
    const status = saveStatus();
    return status.kind === "error" ? status.message : "";
  };
  const notice = () => {
    const status = saveStatus();
    return status.kind === "saved" ? status.notice : "";
  };

  onSettled(() => {
    void serverCall(getContractPrices({ data: [] }))
      .then((value) => {
        if (!disposed) {
          setDraft((state) => {
            state.rates = value.rates;
          });
        }
      })
      .catch(() => {
        if (!disposed) {
          setSaveStatus({ kind: "error", message: t("settingsCore.usagePricesUnavailable") });
        }
      });
    return () => {
      disposed = true;
    };
  });
  const current = () =>
    draft.rates.find(
      (row) => row.provider === draft.provider.trim() && row.model === draft.model.trim(),
    );
  function choose(providerID: string, modelID: string) {
    if (busy() || pendingRetry()) return;
    setDraft((state) => {
      state.provider = providerID;
      state.model = modelID;
      state.tiers = state.rates
        .find((row) => row.provider === providerID && row.model === modelID)
        ?.rate?.tiers.map((tier) => ({ ...tier })) ?? [emptyTier()];
    });
    setSaveStatus({ kind: "idle" });
  }
  async function save(restore = false) {
    if (busy() || !draft.model.trim()) return;
    const identity = { provider: draft.provider.trim(), model: draft.model.trim() };
    let command = pendingRetry();
    try {
      command ??= buildPriceSaveCommand(
        identity,
        current()?.version ?? 0,
        snapshot(draft.tiers),
        restore,
      );
      setSaveStatus({ kind: "saving", retry: command });
      await serverCall(saveContractPrices({ data: [command] }));
      const value = await serverCall(getContractPrices({ data: [] }));
      if (disposed) return;
      setDraft((state) => {
        state.rates = value.rates;
      });
      setSaveStatus({ kind: "saved", notice: t("settingsCore.usagePricesSaved") });
    } catch (cause) {
      if (!disposed) {
        const keepRetry = command && !isClientValidationError(cause) ? command : undefined;
        setSaveStatus({
          kind: "error",
          message:
            cause instanceof Error
              ? plainErrorMessage(cause.message)
              : t("settingsCore.usagePricesSaveFailed"),
          ...(keepRetry ? { retry: keepRetry } : {}),
        });
      }
    }
  }
  return (
    <div class="usage-contract-prices">
      <p class="usage-note text-ink-muted text-xs leading-[var(--leading-body)] m-0">
        {t("settingsCore.usagePricesNote")}
      </p>
      <Show when={draft.rates.length}>
        <div class="usage-price-models flex flex-wrap gap-2 my-3">
          <For each={draft.rates}>
            {(row) => (
              <button
                type="button"
                class="quiet-button"
                disabled={busy() || Boolean(pendingRetry())}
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
        <fieldset class="m-0 p-0 border-0 min-w-0" disabled={busy() || Boolean(pendingRetry())}>
          <legend class="text-sm font-medium mb-2">
            {t("settingsCore.usageExactProviderModel")}
          </legend>
          <div class="usage-fields grid grid-cols-[repeat(2,minmax(0,1fr))] gap-3 mt-3 max-[760px]:grid-cols-[minmax(0,1fr)]">
            <label class="grid gap-2 text-sm min-w-0 [overflow-wrap:anywhere]">
              {t("settingsCore.modelsProviderLabel")}
              <Input value={draft.provider} onValueChange={(next) => choose(next, draft.model)} />
            </label>
            <label class="grid gap-2 text-sm min-w-0 [overflow-wrap:anywhere]">
              {t("settingsCore.modelsModelLabel")}
              <Input value={draft.model} onValueChange={(next) => choose(draft.provider, next)} />
            </label>
          </div>
          <For each={draft.tiers}>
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
                      setDraft((state) => {
                        const item = state.tiers[index()];
                        if (item) item.above = Number(next);
                      })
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
                          setDraft((state) => {
                            const item = state.tiers[index()];
                            if (item) item[bucket.key] = value === "" ? null : Number(value);
                          });
                        }}
                      />
                    </label>
                  )}
                </For>
                <Show when={index() > 0}>
                  <button
                    type="button"
                    class="quiet-button justify-self-start"
                    onClick={() =>
                      setDraft((state) => {
                        state.tiers = state.tiers.filter((_, i) => i !== index());
                      })
                    }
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
            disabled={draft.tiers.length >= 8}
            onClick={() =>
              setDraft((state) => {
                state.tiers.push({
                  ...emptyTier(),
                  above: (state.tiers.at(-1)?.above ?? 0) + 200000,
                });
              })
            }
          >
            {t("settingsCore.usageAddContextTier")}
          </button>
        </fieldset>
        <div class="usage-price-actions flex flex-wrap gap-2 my-3">
          <Show when={current()?.rate && !pendingRetry()}>
            <button
              type="button"
              class="quiet-button"
              disabled={busy()}
              onClick={() => void save(true)}
            >
              {t("settingsCore.usageUseCataloguePrices")}
            </button>
          </Show>
          <button type="submit" class="primary-button" disabled={busy() || !draft.model.trim()}>
            {busy()
              ? t("common.saving")
              : pendingRetry()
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
