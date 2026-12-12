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
  type SettingsScopeOption,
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
  saveUsage,
} from "../server-functions/usage";
import {
  type CurrentComputeSnapshot,
  UsageComputeCard,
  UsageLedgerCard,
  UsageSpendingCard,
} from "./settings-cards";

type SaveStatus<T> =
  | { readonly kind: "idle" }
  | { readonly kind: "saving"; readonly retry: T }
  | { readonly kind: "saved"; readonly notice: string }
  | { readonly kind: "error"; readonly message: string; readonly retry?: T };

function isClientValidationError(cause: unknown): boolean {
  const status =
    typeof cause === "object" && cause !== null && "status" in cause
      ? Number((cause as { status?: unknown }).status)
      : 0;
  return status >= 400 && status < 500;
}

function createSaveState<T>() {
  const [status, setStatus] = createSignal<SaveStatus<T>>({ kind: "idle" });
  const busy = () => status().kind === "saving";
  const pendingRetry = () => {
    const current = status();
    return current.kind === "saving" || current.kind === "error" ? current.retry : undefined;
  };
  const error = () => {
    const current = status();
    return current.kind === "error" ? current.message : "";
  };
  const notice = () => {
    const current = status();
    return current.kind === "saved" ? current.notice : "";
  };
  return {
    busy,
    hasRetry: () => Boolean(pendingRetry()),
    error,
    notice,
    reset: () => setStatus({ kind: "idle" }),
    setError: (message: string) => setStatus({ kind: "error", message }),
    async run(params: {
      buildCommand: () => T;
      execute: (command: T) => Promise<void>;
      isCurrent: () => boolean;
      successNotice: string;
      fallbackError: string;
    }) {
      let command = pendingRetry();
      try {
        command ??= params.buildCommand();
        setStatus({ kind: "saving", retry: command });
        await params.execute(command);
        if (params.isCurrent()) setStatus({ kind: "saved", notice: params.successNotice });
      } catch (cause) {
        if (!params.isCurrent()) return;
        const keepRetry = command && !isClientValidationError(cause) ? command : undefined;
        setStatus({
          kind: "error",
          message: cause instanceof Error ? plainErrorMessage(cause.message) : params.fallbackError,
          ...(keepRetry ? { retry: keepRetry } : {}),
        });
      }
    },
  };
}

function samePolicy(left: ExecutionPolicy, right: ExecutionPolicy) {
  return (
    left.codingUSD === right.codingUSD &&
    left.finishPercent === right.finishPercent &&
    left.sandboxes === right.sandboxes &&
    left.cpuMilli === right.cpuMilli &&
    left.memoryMiB === right.memoryMiB &&
    left.computeTier === right.computeTier &&
    left.overcommitPercent === right.overcommitPercent &&
    left.egressHosts.length === right.egressHosts.length &&
    left.egressHosts.every((host, index) => host === right.egressHosts[index])
  );
}

function initialUsagePolicyFor(
  value: UsageSettingsView,
  activeProjectID: string | undefined,
): ExecutionPolicy {
  return activeProjectID
    ? (value.project ??
        executionPolicy.parse({
          finishPercent: value.kabiro.finishPercent,
          computeTier: value.kabiro.computeTier,
          overcommitPercent: value.kabiro.overcommitPercent,
        }))
    : value.kabiro;
}

function resolveUsageAuthority(
  activeProjectID: string | undefined,
  current: UsageSettingsView | undefined,
) {
  if (!activeProjectID)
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
  if (!current.canEdit)
    return {
      label: t("settingsCore.usageAuthorityViewOnlyLabel"),
      tone: "readonly" as const,
      detail: t("settingsCore.usageAuthorityViewOnlyDetail"),
    };
  return {
    label: t("settingsCore.usageAuthorityProjectLabel"),
    tone: "project" as const,
    detail: t("settingsCore.usageAuthorityProjectDetail"),
  };
}

function buildUsageScopeOptions(
  effectiveProjectID: string | undefined,
  projectName: string | undefined,
  systemManager: boolean | undefined,
): SettingsScopeOption<"project" | "system">[] {
  const items: SettingsScopeOption<"project" | "system">[] = [];
  if (effectiveProjectID) {
    items.push({
      id: "project",
      label: t("settingsCore.navGroupProject", {
        name: projectName ?? t("settingsCore.usageActiveProjectFallback"),
      }),
    });
  }
  if (systemManager || !effectiveProjectID) {
    items.push({ id: "system", label: t("settingsCore.usageScopeKabiro") });
  }
  return items;
}

type RetryUsageSave = {
  commandID: string;
  version: number;
  policy: ExecutionPolicy;
  timezone?: string;
};

export function UsageSettings(props: {
  active?: boolean | undefined;
  projectID?: string | undefined;
  project?: { id: string; name: string } | undefined;
  systemManager?: boolean | undefined;
}) {
  const effectiveProjectID = () => props.project?.id ?? props.projectID;
  const [selectedScope, setSelectedScope] = createSignal<"project" | "system">(
    untrack(() => (effectiveProjectID() ? "project" : "system")),
  );
  createChangeEffect(
    () => [effectiveProjectID(), props.systemManager] as const,
    ([projectID, systemManager]) => {
      if (!projectID && systemManager) setSelectedScope("system");
      else if (projectID && !systemManager) setSelectedScope("project");
    },
  );
  const activeProjectID = () => (selectedScope() === "project" ? effectiveProjectID() : undefined);
  const scope = () => activeProjectID() ?? null;
  const activeScope = () => (props.active !== false ? scope() : undefined);

  const [draft, setDraft] = createStore({
    policy: executionPolicy.parse({}),
    savedPolicy: executionPolicy.parse({}),
    timezone: "UTC",
    syncKey: 0,
    pricesOpen: false,
  });
  const saveState = createSaveState<RetryUsageSave>();
  let epoch = 0;
  let syncedScope: string | null | undefined;

  function syncDraft(value: UsageSettingsView, target: string | null = scope()) {
    const baseline = initialUsagePolicyFor(value, target ?? undefined);
    syncedScope = target;
    setDraft((state) => {
      state.savedPolicy = structuredClone(baseline);
      state.policy = structuredClone(baseline);
      state.timezone = value.timezone;
      state.syncKey += 1;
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
  const error = () => saveState.error() || usage.error();
  const isDirty = createMemo(() => {
    const current = view();
    if (!current?.canEdit) return false;
    return (
      !samePolicy(draft.policy, draft.savedPolicy) ||
      (!activeProjectID() && draft.timezone !== current.timezone)
    );
  });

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
      state.pricesOpen = false;
    });
    saveState.reset();
  });

  function discardChanges() {
    const current = view();
    if (!current || saveState.hasRetry()) return;
    syncDraft(current);
    saveState.reset();
  }

  async function save() {
    const current = view();
    if (!current?.canEdit || saveState.busy()) return;
    const target = scope();
    const generation = epoch;
    await saveState.run({
      buildCommand: () => ({
        commandID: crypto.randomUUID(),
        version: current.version,
        policy: snapshot(draft.policy),
        ...(!activeProjectID() ? { timezone: draft.timezone } : {}),
      }),
      execute: async (command) => {
        await serverCall(saveUsage({ data: [target, command] }));
        const next = await serverCall(getUsage({ data: [target] }));
        if (generation !== epoch) return;
        usage.mutate(next);
        syncDraft(next, target);
      },
      isCurrent: () => generation === epoch,
      successNotice: t("settingsCore.usageSaved"),
      fallbackError: t("settingsCore.usageSaveFailed"),
    });
  }

  const coding = () => view()?.scopes.find((s) => s.scope === scope());
  const scopeOptions = createMemo(() =>
    buildUsageScopeOptions(effectiveProjectID(), props.project?.name, props.systemManager),
  );
  const authority = () => resolveUsageAuthority(activeProjectID(), view());
  const disabled = () => !view()?.canEdit || saveState.busy() || saveState.hasRetry();
  const patchPolicy = (patch: Partial<ExecutionPolicy>) =>
    setDraft((state) => {
      state.policy = { ...snapshot(state.policy), ...patch };
    });
  const saveControls = () => ({
    visible: Boolean(view()?.canEdit && (isDirty() || saveState.hasRetry())),
    hasRetry: saveState.hasRetry(),
    busy: saveState.busy(),
    onDiscard: discardChanges,
    onSave: () => void save(),
  });

  return (
    <section
      class="usage-settings grid gap-4 min-w-0 max-[760px]:px-4 [&>section]:min-w-0 [&_small]:text-xs [&_small]:text-ink-muted"
      aria-label={t("settingsCore.navUsageLimits")}
    >
      <div class="settings-scope-bar">
        <Show when={Boolean(effectiveProjectID() && props.systemManager)}>
          <SettingsScopeTabs
            label={t("settingsCore.usageScopeLabel")}
            options={scopeOptions()}
            value={selectedScope()}
            onChange={setSelectedScope}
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
              if (saveState.error()) saveState.reset();
              void usage.reload();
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
      <Show when={saveState.notice()}>
        <p
          role="status"
          class="usage-note text-ink-muted text-xs leading-[var(--leading-body)] m-0"
        >
          {saveState.notice()}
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
            <UsageSpendingCard
              value={value()}
              coding={coding()}
              activeProjectID={activeProjectID()}
              policy={draft.policy}
              syncKey={draft.syncKey}
              disabled={disabled()}
              saveControls={saveControls()}
              onOpenPrices={() =>
                setDraft((state) => {
                  state.pricesOpen = true;
                })
              }
              onPatchPolicy={patchPolicy}
            />
            <UsageComputeCard
              value={value()}
              compute={computeQuery.data()}
              policy={draft.policy}
              timezone={draft.timezone}
              activeProjectID={activeProjectID()}
              syncKey={draft.syncKey}
              disabled={disabled()}
              saveControls={saveControls()}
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
type PriceSaveCommand = {
  commandID: string;
  version: number;
  provider: string;
  model: string;
  tiers: Tier[] | null;
};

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

function ContractPrices() {
  const [draft, setDraft] = createStore<{
    rates: ContractPriceRows;
    provider: string;
    model: string;
    tiers: Tier[];
  }>({
    rates: [],
    provider: "openai",
    model: "",
    tiers: [emptyTier()],
  });
  const saveState = createSaveState<PriceSaveCommand>();
  let disposed = false;

  onSettled(() => {
    void serverCall(getContractPrices({ data: [] }))
      .then((value) => {
        if (!disposed)
          setDraft((state) => {
            state.rates = value.rates;
          });
      })
      .catch(() => {
        if (!disposed) saveState.setError(t("settingsCore.usagePricesUnavailable"));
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
    if (saveState.busy() || saveState.hasRetry()) return;
    setDraft((state) => {
      state.provider = providerID;
      state.model = modelID;
      state.tiers = state.rates
        .find((row) => row.provider === providerID && row.model === modelID)
        ?.rate?.tiers.map((tier) => ({ ...tier })) ?? [emptyTier()];
    });
    saveState.reset();
  }

  async function save(restore = false) {
    if (saveState.busy() || !draft.model.trim()) return;
    const identity = { provider: draft.provider.trim(), model: draft.model.trim() };
    await saveState.run({
      buildCommand: () => {
        const tiers = snapshot(draft.tiers);
        if (!restore) {
          usageRate.parse({
            ...identity,
            source: "contract",
            fetchedAt: new Date().toISOString(),
            tiers,
          });
        }
        return {
          commandID: crypto.randomUUID(),
          version: current()?.version ?? 0,
          ...identity,
          tiers: restore ? null : tiers.map((tier) => ({ ...tier })),
        };
      },
      execute: async (command) => {
        await serverCall(saveContractPrices({ data: [command] }));
        const value = await serverCall(getContractPrices({ data: [] }));
        if (disposed) return;
        setDraft((state) => {
          state.rates = value.rates;
        });
      },
      isCurrent: () => !disposed,
      successNotice: t("settingsCore.usagePricesSaved"),
      fallbackError: t("settingsCore.usagePricesSaveFailed"),
    });
  }

  const locked = () => saveState.busy() || saveState.hasRetry();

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
                disabled={locked()}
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
        <fieldset class="m-0 p-0 border-0 min-w-0" disabled={locked()}>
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
                        onValueChange={(value) =>
                          setDraft((state) => {
                            const item = state.tiers[index()];
                            if (item) item[bucket.key] = value === "" ? null : Number(value);
                          })
                        }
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
          <Show when={current()?.rate && !saveState.hasRetry()}>
            <button
              type="button"
              class="quiet-button"
              disabled={saveState.busy()}
              onClick={() => void save(true)}
            >
              {t("settingsCore.usageUseCataloguePrices")}
            </button>
          </Show>
          <button
            type="submit"
            class="primary-button"
            disabled={saveState.busy() || !draft.model.trim()}
          >
            {saveState.busy()
              ? t("common.saving")
              : saveState.hasRetry()
                ? t("settingsCore.usageRetryExactSave")
                : t("settingsCore.usageSaveContractPrices")}
          </button>
        </div>
        <Show when={saveState.error()}>
          <p role="alert">{saveState.error()}</p>
        </Show>
        <Show when={saveState.notice()}>
          <p role="status">{saveState.notice()}</p>
        </Show>
      </form>
    </div>
  );
}
