import {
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
  type SpendingCapOverride,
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
import { ChoiceSelect } from "../../app/ui/select";
import {
  SettingsAuthorityBadge,
  SettingsCardSkeleton,
  type SettingsScopeOption,
  SettingsScopeTabs,
} from "../../app/ui/settings-controls";
import { SettingsDialog } from "../../app/ui/settings-dialog";
import { createSettingsAction } from "../../shared/settings-action";
import {
  getContractPrices,
  getUsage,
  saveContractPrices,
  saveMemberSpendingCap,
  saveUsage,
} from "../server-functions/platform";
import { UsageDevelopersCard, UsageExportDialog, UsageProjectsCard } from "./settings-breakdowns";
import { UsageComputeCard, UsageLedgerCard, UsageSpendingCard } from "./settings-cards";

const samePolicy = (left: ExecutionPolicy, right: ExecutionPolicy) =>
  left.spendingUSD === right.spendingUSD &&
  left.defaultUserUSD === right.defaultUserUSD &&
  left.sandboxes === right.sandboxes &&
  left.cpuMilli === right.cpuMilli &&
  left.memoryMiB === right.memoryMiB &&
  left.computeTier === right.computeTier &&
  left.overcommitPercent === right.overcommitPercent &&
  left.egressHosts.length === right.egressHosts.length &&
  left.egressHosts.every((host, index) => host === right.egressHosts[index]);

const initialUsagePolicyFor = (
  value: UsageSettingsView,
  activeProjectID: string | undefined,
): ExecutionPolicy =>
  activeProjectID
    ? (value.project ??
      executionPolicy.parse({
        computeTier: value.kabiro.computeTier,
        overcommitPercent: value.kabiro.overcommitPercent,
      }))
    : value.kabiro;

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

const buildUsageScopeOptions = (
  effectiveProjectID: string | undefined,
  projectName: string | undefined,
  systemManager: boolean | undefined,
): SettingsScopeOption<"project" | "system">[] => [
  ...(effectiveProjectID
    ? [
        {
          id: "project" as const,
          label: t("common.projectNamed", {
            name: projectName ?? t("settingsCore.usageActiveProjectFallback"),
          }),
        },
      ]
    : []),
  ...(systemManager || !effectiveProjectID
    ? [{ id: "system" as const, label: t("common.brandName") }]
    : []),
];

export function UsageSettings(props: {
  active?: boolean | undefined;
  projectID?: string | undefined;
  project?: { id: string; name: string } | undefined;
  systemManager?: boolean | undefined;
  onSelectProject?: ((project: { id: string; name: string }) => void) | undefined;
}) {
  const [drilledProject, setDrilledProject] = createSignal<
    { id: string; name: string } | undefined
  >(undefined);
  const effectiveProject = () => drilledProject() ?? props.project;
  const effectiveProjectID = () => effectiveProject()?.id ?? props.projectID;
  const [selectedScope, setSelectedScope] = createSignal<"project" | "system">(
    untrack(() => (effectiveProjectID() ? "project" : "system")),
  );
  const [selectedMonth, setSelectedMonth] = createSignal<string | null>(null);

  createChangeEffect(
    () => [props.project?.id ?? props.projectID, props.systemManager] as const,
    ([projectID, systemManager]) => {
      setDrilledProject(undefined);
      if (!projectID && systemManager) setSelectedScope("system");
      else if (projectID && !systemManager) setSelectedScope("project");
    },
  );

  const activeProjectID = () => (selectedScope() === "project" ? effectiveProjectID() : undefined);
  const scope = () => activeProjectID() ?? null;
  const queryKey = () =>
    props.active !== false ? ({ projectID: scope(), month: selectedMonth() } as const) : undefined;

  const [draft, setDraft] = createStore({
    policy: executionPolicy.parse({}),
    savedPolicy: executionPolicy.parse({}),
    timezone: "UTC",
    syncKey: 0,
    pricesOpen: false,
    exportOpen: false,
  });
  const saveState = createSettingsAction();
  let epoch = 0;
  let syncedScope: string | null | undefined;
  const [failedCommand, setFailedCommand] = createSignal<
    | {
        target: string | null;
        command: {
          commandID: string;
          version: number;
          policy: ExecutionPolicy;
          timezone?: string;
        };
      }
    | undefined
  >(undefined);

  function syncDraft(value: UsageSettingsView, target: string | null = scope()) {
    const baseline = initialUsagePolicyFor(value, target ?? undefined);
    syncedScope = target;
    setFailedCommand(undefined);
    setDraft((state) => {
      state.savedPolicy = structuredClone(baseline);
      state.policy = structuredClone(baseline);
      state.timezone = value.timezone;
      state.syncKey += 1;
    });
  }

  const usage = createLiveQuery<
    UsageSettingsView,
    { readonly projectID: string | null; readonly month: string | null }
  >({
    scope: queryKey,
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
      if (!value || (syncedScope === currentScope && untrack(isDirty))) return;
      syncDraft(value, currentScope);
    },
  );

  createChangeEffect(scope, () => {
    epoch++;
    setFailedCommand(undefined);
    setDraft((state) => {
      state.pricesOpen = false;
      state.exportOpen = false;
    });
    saveState.reset();
  });

  const applySavedView = (next: UsageSettingsView) =>
    selectedMonth() !== null ? void usage.reload() : usage.mutate(next);

  async function save(retryExact = false) {
    const current = view();
    if (!current?.canEdit || saveState.busy()) return;
    const target = scope();
    const generation = epoch;
    const prior = failedCommand();
    const command =
      retryExact && prior && prior.target === target
        ? prior.command
        : {
            commandID: crypto.randomUUID(),
            version: current.version,
            policy: snapshot(draft.policy),
            ...(!activeProjectID() ? { timezone: draft.timezone } : {}),
          };
    setFailedCommand({ target, command });
    await saveState.run(
      async () => {
        const next = await saveUsage({ data: [target, command] });
        if (generation !== epoch) return;
        setFailedCommand(undefined);
        syncDraft(next, target);
        applySavedView(next);
      },
      {
        isCurrent: () => generation === epoch,
        notice: t("settingsCore.usageSaved"),
        fallbackError: t("settingsCore.usageSaveFailed"),
      },
    );
  }

  async function saveMemberCap(
    userID: string,
    version: number,
    cap: SpendingCapOverride,
  ): Promise<boolean> {
    const target = scope();
    const generation = epoch;
    let succeeded = false;
    await saveState.run(
      async () => {
        const next = await saveMemberSpendingCap({
          data: [target, { commandID: crypto.randomUUID(), version, userID, cap }],
        });
        if (generation !== epoch) return;
        succeeded = true;
        applySavedView(next);
      },
      {
        isCurrent: () => generation === epoch,
        notice: t("settingsCore.usageMemberCapSaved"),
        fallbackError: t("settingsCore.usageMemberCapSaveFailed"),
      },
    );
    return succeeded;
  }

  const primaryScope = () =>
    view()?.scopes.find((s) => (scope() ? s.kind === "project" : s.kind === "installation"));
  const scopeOptions = createMemo(() =>
    buildUsageScopeOptions(effectiveProjectID(), effectiveProject()?.name, props.systemManager),
  );
  const monthOptions = createMemo(() =>
    (view()?.availableMonths ?? []).map((month) => ({ value: month, label: month })),
  );
  const authority = () => resolveUsageAuthority(activeProjectID(), view());
  const disabled = () => !view()?.canEdit || saveState.busy();
  const setDialog = (key: "pricesOpen" | "exportOpen", open: boolean) =>
    setDraft((state) => {
      state[key] = open;
    });
  const patchPolicy = (patch: Partial<ExecutionPolicy>) => {
    setFailedCommand(undefined);
    setDraft((state) => {
      state.policy = { ...snapshot(state.policy), ...patch };
    });
  };
  const saveControls = () => ({
    visible: Boolean(view()?.canEdit && isDirty()),
    busy: saveState.busy(),
    onDiscard: () => {
      const current = view();
      if (!current || saveState.busy()) return;
      syncDraft(current);
      saveState.reset();
    },
    onSave: () => void save(false),
  });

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
            onChange={setSelectedScope}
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
          <Show when={view()?.canExport}>
            <button
              type="button"
              class="quiet-button h-8! min-h-0! text-xs!"
              onClick={() => setDialog("exportOpen", true)}
            >
              {t("settingsCore.usageExportButton")}
            </button>
          </Show>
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
        <div class="flex flex-wrap items-center gap-2">
          <p role="alert" class="m-0 text-sm text-danger">
            {error()}
          </p>
          <Show when={failedCommand()?.target === scope()}>
            <button
              type="button"
              class="quiet-button h-7! min-h-0! text-xs!"
              disabled={saveState.busy()}
              onClick={() => void save(true)}
            >
              {t("settingsCore.usageRetryExactSave")}
            </button>
          </Show>
        </div>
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
              primaryScope={primaryScope()}
              activeProjectID={activeProjectID()}
              policy={draft.policy}
              syncKey={draft.syncKey}
              disabled={disabled()}
              saveControls={saveControls()}
              onOpenPrices={() => setDialog("pricesOpen", true)}
              onPatchPolicy={patchPolicy}
            />
            <Show when={!activeProjectID() && value().projects.length > 0}>
              <UsageProjectsCard
                rows={value().projects}
                onSelectProject={(project) => {
                  props.onSelectProject?.(project);
                  setDrilledProject(project);
                  setSelectedScope("project");
                }}
              />
            </Show>
            <UsageDevelopersCard
              value={value()}
              activeProjectID={activeProjectID()}
              busy={saveState.busy()}
              onSaveMemberCap={saveMemberCap}
            />
            <UsageComputeCard
              value={value()}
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
            <UsageExportDialog
              open={draft.exportOpen}
              projectID={scope()}
              selectedMonth={value().selectedMonth}
              canAnonymize={value().detailScope !== "own"}
              onClose={() => setDialog("exportOpen", false)}
            />
            <SettingsDialog
              open={draft.pricesOpen && !activeProjectID()}
              title={t("settingsCore.usageContractPrices")}
              subtitle={t("settingsCore.usageContractPricesSubtitle")}
              wide
              onClose={() => setDialog("pricesOpen", false)}
            >
              <ContractPrices />
            </SettingsDialog>
          </>
        )}
      </Show>
    </section>
  );
}

type ContractPriceRows = Awaited<ReturnType<typeof getContractPrices>>["rates"];
type Tier = UsageRate["tiers"][number];

const compareRateKey = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const emptyTier = (above = 0): Tier => ({
  above,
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

const FIELD_GRID_CLASS =
  "usage-fields grid grid-cols-[repeat(2,minmax(0,1fr))] gap-3 mt-3 max-[760px]:grid-cols-[minmax(0,1fr)]";
const FIELD_LABEL_CLASS = "grid gap-2 text-sm min-w-0 [overflow-wrap:anywhere]";

function ContractPrices() {
  const [draft, setDraft] = createStore<{
    rates: ContractPriceRows;
    provider: string;
    model: string;
    tiers: Tier[];
  }>({ rates: [], provider: "openai", model: "", tiers: [emptyTier()] });
  const saveState = createSettingsAction();

  onSettled(() => {
    void getContractPrices({ data: [] })
      .then((value) => {
        if (!saveState.disposed())
          setDraft((state) => {
            state.rates = value.rates;
          });
      })
      .catch(() => saveState.setError(t("settingsCore.usagePricesUnavailable")));
  });

  const current = () =>
    draft.rates.find(
      (row) => row.provider === draft.provider.trim() && row.model === draft.model.trim(),
    );

  function choose(providerID: string, modelID: string) {
    if (saveState.busy()) return;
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
    await saveState.run(
      async () => {
        const tiers = snapshot(draft.tiers);
        if (!restore) {
          usageRate.parse({
            ...identity,
            source: "contract",
            fetchedAt: new Date().toISOString(),
            tiers,
          });
        }
        const saved = await saveContractPrices({
          data: [
            {
              commandID: crypto.randomUUID(),
              version: current()?.version ?? 0,
              ...identity,
              tiers: restore ? null : tiers.map((tier) => ({ ...tier })),
            },
          ],
        });
        if (saveState.disposed()) return;
        setDraft((state) => {
          state.rates = [
            ...state.rates.filter(
              (row) => !(row.provider === saved.provider && row.model === saved.model),
            ),
            saved,
          ].sort(
            (a, b) => compareRateKey(a.provider, b.provider) || compareRateKey(a.model, b.model),
          );
        });
      },
      {
        notice: t("settingsCore.usagePricesSaved"),
        fallbackError: t("settingsCore.usagePricesSaveFailed"),
      },
    );
  }

  const locked = saveState.busy;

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
          <div class={FIELD_GRID_CLASS}>
            <label class={FIELD_LABEL_CLASS}>
              {t("settingsCore.modelsProviderLabel")}
              <Input value={draft.provider} onValueChange={(next) => choose(next, draft.model)} />
            </label>
            <label class={FIELD_LABEL_CLASS}>
              {t("common.model")}
              <Input value={draft.model} onValueChange={(next) => choose(draft.provider, next)} />
            </label>
          </div>
          <For each={draft.tiers}>
            {(tier, index) => (
              <div class={FIELD_GRID_CLASS}>
                <label class={FIELD_LABEL_CLASS}>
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
                    <label class={FIELD_LABEL_CLASS}>
                      {t(bucket.labelKey)}
                      <Input
                        type="number"
                        min="0"
                        step="any"
                        placeholder={t("common.unknown")}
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
                state.tiers.push(emptyTier((state.tiers.at(-1)?.above ?? 0) + 200000));
              })
            }
          >
            {t("settingsCore.usageAddContextTier")}
          </button>
        </fieldset>
        <div class="usage-price-actions flex flex-wrap gap-2 my-3">
          <Show when={current()?.rate}>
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
            {saveState.busy() ? t("common.saving") : t("settingsCore.usageSaveContractPrices")}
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
