import type { UsageCounters } from "./usage";

export type ModelPricingRate = {
  /** USD per 1,000,000 non-cached input tokens */
  readonly inputPerMillion: number;
  /** USD per 1,000,000 output tokens */
  readonly outputPerMillion: number;
  /** USD per 1,000,000 cached input tokens */
  readonly cacheReadPerMillion?: number;
};

type ProviderPricingTable = ReadonlyArray<readonly [RegExp, ModelPricingRate]>;

/**
 * Bundled build-time snapshot of exact, provider-qualified USD/1M token rates
 * (models.dev compatible) for offline/air-gapped sovereign installations.
 * Unknown providers or unknown model versions return null (never $0.00).
 */
const BUNDLED_PROVIDER_PRICING: Readonly<Record<string, ProviderPricingTable>> = {
  openai: [
    [
      /^gpt-5\.4-mini(?:-\d{4}-\d{2}-\d{2})?$/,
      { inputPerMillion: 0.4, outputPerMillion: 1.6, cacheReadPerMillion: 0.1 },
    ],
    [
      /^gpt-5\.4-nano(?:-\d{4}-\d{2}-\d{2})?$/,
      { inputPerMillion: 0.1, outputPerMillion: 0.4, cacheReadPerMillion: 0.025 },
    ],
    [
      /^gpt-5\.4(?:-\d{4}-\d{2}-\d{2})?$/,
      { inputPerMillion: 2.5, outputPerMillion: 15.0, cacheReadPerMillion: 0.25 },
    ],
    [
      /^gpt-5-mini(?:-\d{4}-\d{2}-\d{2})?$/,
      { inputPerMillion: 0.25, outputPerMillion: 2.0, cacheReadPerMillion: 0.025 },
    ],
    [
      /^gpt-5-nano(?:-\d{4}-\d{2}-\d{2})?$/,
      { inputPerMillion: 0.05, outputPerMillion: 0.4, cacheReadPerMillion: 0.005 },
    ],
    [
      /^gpt-5(?:-\d{4}-\d{2}-\d{2})?$/,
      { inputPerMillion: 1.25, outputPerMillion: 10.0, cacheReadPerMillion: 0.125 },
    ],
    [
      /^gpt-4\.1-mini(?:-\d{4}-\d{2}-\d{2})?$/,
      { inputPerMillion: 0.4, outputPerMillion: 1.6, cacheReadPerMillion: 0.1 },
    ],
    [
      /^gpt-4\.1-nano(?:-\d{4}-\d{2}-\d{2})?$/,
      { inputPerMillion: 0.1, outputPerMillion: 0.4, cacheReadPerMillion: 0.025 },
    ],
    [
      /^gpt-4\.1(?:-\d{4}-\d{2}-\d{2})?$/,
      { inputPerMillion: 2.0, outputPerMillion: 8.0, cacheReadPerMillion: 0.5 },
    ],
    [
      /^gpt-4o-mini(?:-\d{4}-\d{2}-\d{2})?$/,
      { inputPerMillion: 0.15, outputPerMillion: 0.6, cacheReadPerMillion: 0.075 },
    ],
    [
      /^gpt-4o(?:-\d{4}-\d{2}-\d{2})?$/,
      { inputPerMillion: 2.5, outputPerMillion: 10.0, cacheReadPerMillion: 1.25 },
    ],
    [
      /^o3-mini(?:-\d{4}-\d{2}-\d{2})?$/,
      { inputPerMillion: 1.1, outputPerMillion: 4.4, cacheReadPerMillion: 0.55 },
    ],
    [
      /^o3(?:-\d{4}-\d{2}-\d{2})?$/,
      { inputPerMillion: 2.0, outputPerMillion: 8.0, cacheReadPerMillion: 0.5 },
    ],
    [
      /^o4-mini(?:-\d{4}-\d{2}-\d{2})?$/,
      { inputPerMillion: 1.1, outputPerMillion: 4.4, cacheReadPerMillion: 0.275 },
    ],
  ],
  anthropic: [
    [
      /^claude-opus-4(?:-[0-6])?(?:-\d{8})?$/,
      { inputPerMillion: 15.0, outputPerMillion: 75.0, cacheReadPerMillion: 1.5 },
    ],
    [
      /^claude-sonnet-4(?:-[0-6])?(?:-\d{8})?$/,
      { inputPerMillion: 3.0, outputPerMillion: 15.0, cacheReadPerMillion: 0.3 },
    ],
    [
      /^claude-haiku-4(?:-[0-5])?(?:-\d{8})?$/,
      { inputPerMillion: 0.8, outputPerMillion: 4.0, cacheReadPerMillion: 0.08 },
    ],
    [
      /^claude-3-7-sonnet(?:-\d{8}|-latest)?$/,
      { inputPerMillion: 3.0, outputPerMillion: 15.0, cacheReadPerMillion: 0.3 },
    ],
    [
      /^claude-3-5-sonnet(?:-\d{8}|-latest)?$/,
      { inputPerMillion: 3.0, outputPerMillion: 15.0, cacheReadPerMillion: 0.3 },
    ],
    [
      /^claude-3-5-haiku(?:-\d{8}|-latest)?$/,
      { inputPerMillion: 0.8, outputPerMillion: 4.0, cacheReadPerMillion: 0.08 },
    ],
  ],
  google: [
    [
      /^gemini-2\.5-pro(?:-(?:preview|exp)(?:-[\w.-]+)?)?$/,
      { inputPerMillion: 1.25, outputPerMillion: 10.0, cacheReadPerMillion: 0.31 },
    ],
    [
      /^gemini-2\.5-flash-lite(?:-(?:preview|exp)(?:-[\w.-]+)?)?$/,
      { inputPerMillion: 0.1, outputPerMillion: 0.4, cacheReadPerMillion: 0.025 },
    ],
    [
      /^gemini-2\.5-flash(?:-(?:preview|exp)(?:-[\w.-]+)?)?$/,
      { inputPerMillion: 0.3, outputPerMillion: 2.5, cacheReadPerMillion: 0.075 },
    ],
    [
      /^gemini-2\.0-flash(?:-(?:lite|\d{3}))?$/,
      { inputPerMillion: 0.1, outputPerMillion: 0.4, cacheReadPerMillion: 0.025 },
    ],
  ],
  deepseek: [
    [
      /^deepseek-reasoner$/,
      { inputPerMillion: 0.55, outputPerMillion: 2.19, cacheReadPerMillion: 0.14 },
    ],
    [
      /^deepseek-chat$/,
      { inputPerMillion: 0.27, outputPerMillion: 1.1, cacheReadPerMillion: 0.07 },
    ],
  ],
};

export function resolveModelPricing(
  provider: string,
  model: string,
  overrides?: Readonly<Record<string, ModelPricingRate>>,
): ModelPricingRate | null {
  const normProvider = provider.trim().toLowerCase();
  const rawModel = model.trim().toLowerCase();
  const qualifiedKey = `${normProvider}/${rawModel}`;
  if (overrides) {
    const direct = overrides[qualifiedKey] ?? overrides[rawModel];
    if (direct) return direct;
  }
  const slash = rawModel.indexOf("/");
  if (slash >= 0) {
    const prefix = rawModel.slice(0, slash);
    if (prefix !== normProvider) return null;
  }
  const bareModel = slash >= 0 ? rawModel.slice(slash + 1) : rawModel;
  const table = BUNDLED_PROVIDER_PRICING[normProvider];
  if (!table) return null;
  for (const [pattern, rate] of table) {
    if (pattern.test(bareModel)) return rate;
  }
  return null;
}

export function estimateCostMicroUsd(
  provider: string,
  model: string,
  counters: Partial<UsageCounters>,
  overrides?: Readonly<Record<string, ModelPricingRate>>,
): bigint | null {
  const rate = resolveModelPricing(provider, model, overrides);
  if (!rate) return null;
  const input = Math.max(0, Math.trunc(counters.input ?? 0));
  const output = Math.max(0, Math.trunc(counters.output ?? 0));
  const cacheRead = Math.min(input, Math.max(0, Math.trunc(counters.cacheRead ?? 0)));
  const nonCachedInput = Math.max(0, input - cacheRead);
  const cacheRate = rate.cacheReadPerMillion ?? rate.inputPerMillion;
  const microUsd =
    nonCachedInput * rate.inputPerMillion + cacheRead * cacheRate + output * rate.outputPerMillion;
  if (!Number.isFinite(microUsd) || microUsd < 0) return null;
  return BigInt(Math.round(microUsd));
}

export function usdToMicroUsd(usd: number): bigint {
  return BigInt(Math.round(usd * 1_000_000));
}

export function formatUsdFromMicroUsd(microUsd: string | bigint | number): string {
  const value = typeof microUsd === "bigint" ? Number(microUsd) : Number(microUsd);
  if (!Number.isFinite(value)) return "—";
  const dollars = value / 1_000_000;
  if (dollars > 0 && dollars < 0.01) return "<$0.01";
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(dollars);
}
