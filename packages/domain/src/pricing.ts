import type { UsageCounters } from "./usage";

export type ModelPrice = {
  /** USD per 1,000,000 non-cached input tokens. */
  readonly input: number;
  /** USD per 1,000,000 output tokens. */
  readonly output: number;
  /** USD per 1,000,000 cached input read tokens. */
  readonly cacheRead?: number | undefined;
};

export type ModelPriceMap = Readonly<Record<string, ModelPrice>>;

type ProviderPricingTable = ReadonlyArray<readonly [RegExp, ModelPrice]>;

const DATED_SUFFIX_RE = /-(?:\d{8}|\d{4}-\d{2}-\d{2})$/;

/**
 * Bundled build-time snapshot of exact, provider-qualified USD/1M token rates
 * (aligned with models.dev) for offline/air-gapped sovereign installations.
 * Live refresh and Admin overrides layer on top at runtime.
 * Unknown providers or unknown model versions return null (never $0.00).
 */
const BUNDLED_PROVIDER_PRICING: Readonly<Record<string, ProviderPricingTable>> = {
  openai: [
    [/^gpt-5\.4-mini(?:-\d{4}-\d{2}-\d{2})?$/, { input: 0.4, output: 1.6, cacheRead: 0.1 }],
    [/^gpt-5\.4-nano(?:-\d{4}-\d{2}-\d{2})?$/, { input: 0.1, output: 0.4, cacheRead: 0.025 }],
    [/^gpt-5\.4(?:-\d{4}-\d{2}-\d{2})?$/, { input: 2.5, output: 15, cacheRead: 0.25 }],
    [
      /^gpt-5\.(?:3-codex|2)(?:-\d{4}-\d{2}-\d{2})?$/,
      { input: 1.75, output: 14, cacheRead: 0.175 },
    ],
    [/^gpt-5\.1(?:-\d{4}-\d{2}-\d{2})?$/, { input: 1.25, output: 10, cacheRead: 0.125 }],
    [/^gpt-5-mini(?:-\d{4}-\d{2}-\d{2})?$/, { input: 0.25, output: 2, cacheRead: 0.025 }],
    [/^gpt-5-nano(?:-\d{4}-\d{2}-\d{2})?$/, { input: 0.05, output: 0.4, cacheRead: 0.005 }],
    [/^gpt-5(?:-\d{4}-\d{2}-\d{2})?$/, { input: 1.25, output: 10, cacheRead: 0.125 }],
    [/^gpt-4\.1-mini(?:-\d{4}-\d{2}-\d{2})?$/, { input: 0.4, output: 1.6, cacheRead: 0.1 }],
    [/^gpt-4\.1-nano(?:-\d{4}-\d{2}-\d{2})?$/, { input: 0.1, output: 0.4, cacheRead: 0.025 }],
    [/^gpt-4\.1(?:-\d{4}-\d{2}-\d{2})?$/, { input: 2, output: 8, cacheRead: 0.5 }],
    [/^gpt-4o-mini(?:-\d{4}-\d{2}-\d{2})?$/, { input: 0.15, output: 0.6, cacheRead: 0.075 }],
    [/^gpt-4o(?:-\d{4}-\d{2}-\d{2})?$/, { input: 2.5, output: 10, cacheRead: 1.25 }],
    [/^o3-mini(?:-\d{4}-\d{2}-\d{2})?$/, { input: 1.1, output: 4.4, cacheRead: 0.55 }],
    [/^o3(?:-\d{4}-\d{2}-\d{2})?$/, { input: 2, output: 8, cacheRead: 0.5 }],
    [/^o4-mini(?:-\d{4}-\d{2}-\d{2})?$/, { input: 1.1, output: 4.4, cacheRead: 0.275 }],
  ],
  anthropic: [
    [/^claude-opus-4-[56](?:-\d{8})?$/, { input: 5, output: 25, cacheRead: 0.5 }],
    [/^claude-opus-4(?:-[01])?(?:-\d{8})?$/, { input: 15, output: 75, cacheRead: 1.5 }],
    [/^claude-sonnet-4(?:-[0-6])?(?:-\d{8})?$/, { input: 3, output: 15, cacheRead: 0.3 }],
    [/^claude-haiku-4-5(?:-\d{8})?$/, { input: 1, output: 5, cacheRead: 0.1 }],
    [/^claude-haiku-4(?:-[0-4])?(?:-\d{8})?$/, { input: 0.8, output: 4, cacheRead: 0.08 }],
    [/^claude-3-7-sonnet(?:-\d{8}|-latest)?$/, { input: 3, output: 15, cacheRead: 0.3 }],
    [/^claude-3-5-sonnet(?:-\d{8}|-latest)?$/, { input: 3, output: 15, cacheRead: 0.3 }],
    [/^claude-3-5-haiku(?:-\d{8}|-latest)?$/, { input: 0.8, output: 4, cacheRead: 0.08 }],
  ],
  google: [
    [
      /^gemini-2\.5-pro(?:-(?:preview|exp)(?:-[\w.-]+)?)?$/,
      { input: 1.25, output: 10, cacheRead: 0.125 },
    ],
    [
      /^gemini-2\.5-flash-lite(?:-(?:preview|exp)(?:-[\w.-]+)?)?$/,
      { input: 0.1, output: 0.4, cacheRead: 0.01 },
    ],
    [
      /^gemini-2\.5-flash(?:-(?:preview|exp)(?:-[\w.-]+)?)?$/,
      { input: 0.3, output: 2.5, cacheRead: 0.03 },
    ],
    [/^gemini-2\.0-flash(?:-(?:lite|\d{3}))?$/, { input: 0.1, output: 0.4, cacheRead: 0.025 }],
  ],
  deepseek: [
    [/^deepseek-(?:reasoner|v4-pro)$/, { input: 0.55, output: 2.19, cacheRead: 0.14 }],
    [/^deepseek-chat$/, { input: 0.27, output: 1.1, cacheRead: 0.07 }],
  ],
};

export function resolveModelPricing(
  provider: string,
  model: string,
  overrides?: ModelPriceMap,
  liveCatalog?: ModelPriceMap,
): ModelPrice | null {
  const normProvider = provider.trim().toLowerCase();
  const rawModel = model.trim().toLowerCase();
  if (!normProvider || !rawModel) return null;
  const slash = rawModel.indexOf("/");
  const bareModel = slash >= 0 ? rawModel.slice(slash + 1) : rawModel;
  const undated = bareModel.replace(DATED_SUFFIX_RE, "");

  if (overrides) {
    for (const key of [`${normProvider}/${bareModel}`, rawModel, bareModel, undated]) {
      const hit = overrides[key];
      if (hit) return hit;
    }
  }

  // Reject cross-provider model strings (e.g. provider="anthropic", model="openai/gpt-5.4-mini")
  if (slash >= 0 && rawModel.slice(0, slash) !== normProvider) return null;

  if (liveCatalog) {
    for (const key of [`${normProvider}/${bareModel}`, `${normProvider}/${undated}`]) {
      const hit = liveCatalog[key];
      if (hit) return hit;
    }
  }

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
  overrides?: ModelPriceMap,
  liveCatalog?: ModelPriceMap,
): bigint | null {
  const rate = resolveModelPricing(provider, model, overrides, liveCatalog);
  if (!rate) return null;
  const input = Math.max(0, Math.trunc(counters.input ?? 0));
  const output = Math.max(0, Math.trunc(counters.output ?? 0));
  const cacheRead = Math.min(input, Math.max(0, Math.trunc(counters.cacheRead ?? 0)));
  const nonCachedInput = Math.max(0, input - cacheRead);
  const cacheRate = rate.cacheRead ?? rate.input;
  const microUsd = nonCachedInput * rate.input + cacheRead * cacheRate + output * rate.output;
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
