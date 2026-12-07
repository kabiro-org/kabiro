import { createSignal, For, onSettled, Show } from "solid-js";
import { type UsageRate, usageRate } from "#domain/conversation/usage";
import { plainErrorMessage } from "../command-error";
import { type TranslationKey, t } from "../i18n/client";
import { serverCall } from "../server-functions/result";
import { getContractPrices, saveContractPrices } from "../server-functions/usage";
import { Input } from "../ui/input";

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

function isClientRejection(cause: unknown): boolean {
  const status =
    typeof cause === "object" && cause !== null && "status" in cause
      ? Number((cause as { status?: unknown }).status)
      : 0;
  return status >= 400 && status < 500;
}

export function ContractPrices() {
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
        if (isClientRejection(cause)) retry = undefined;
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
