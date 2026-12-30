import { eq, sql as query } from "drizzle-orm";
import type { DbExecutor } from "#db/client";
import { installationSetting, usageOperation } from "#db/schema";
import { estimateCostMicroUsd, type ModelPrice, type ModelPriceMap } from "#domain/pricing";
import { parseStoredExecutionPolicy, type RunReceipt } from "#domain/usage";

const MODELS_DEV_URL = "https://models.dev/api.json";
const REFRESH_INTERVAL_MS = 24 * 60 * 60 * 1_000;
const FETCH_TIMEOUT_MS = 4_000;
const SUPPORTED_PROVIDERS = new Set(["openai", "anthropic", "google", "deepseek"]);
const EXECUTION_POLICY_KEY = "execution_policy";

let cachedCatalog: ModelPriceMap = {};
let cachedEtag: string | null = null;
let lastRefreshedAt = 0;
let inflight: Promise<ModelPriceMap> | null = null;

function parseModelEntry(meta: unknown): ModelPrice | null {
  if (!meta || typeof meta !== "object") return null;
  const cost = (meta as Record<string, unknown>)["cost"];
  if (!cost || typeof cost !== "object") return null;
  const c = cost as Record<string, unknown>;
  const input = typeof c["input"] === "number" && Number.isFinite(c["input"]) ? c["input"] : null;
  const output =
    typeof c["output"] === "number" && Number.isFinite(c["output"]) ? c["output"] : null;
  if (input === null || output === null || input < 0 || output < 0) return null;
  const cacheRead =
    typeof c["cache_read"] === "number" && Number.isFinite(c["cache_read"]) && c["cache_read"] >= 0
      ? c["cache_read"]
      : undefined;
  return { input, output, ...(cacheRead !== undefined ? { cacheRead } : {}) };
}

function parseModelsDevCatalog(raw: unknown): Record<string, ModelPrice> {
  const out: Record<string, ModelPrice> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [providerId, provider] of Object.entries(raw as Record<string, unknown>)) {
    const normProvider = providerId.toLowerCase();
    if (!SUPPORTED_PROVIDERS.has(normProvider)) continue;
    const models =
      provider && typeof provider === "object"
        ? (provider as Record<string, unknown>)["models"]
        : null;
    if (!models || typeof models !== "object" || Array.isArray(models)) continue;
    for (const [id, meta] of Object.entries(models as Record<string, unknown>)) {
      const parsed = parseModelEntry(meta);
      if (parsed) out[`${normProvider}/${id.trim().toLowerCase()}`] = parsed;
    }
  }
  return out;
}

export function liveModelPriceCatalog(allowFetch = true): ModelPriceMap {
  if (
    allowFetch &&
    process.env["NODE_ENV"] !== "test" &&
    !inflight &&
    Date.now() - lastRefreshedAt > REFRESH_INTERVAL_MS
  ) {
    lastRefreshedAt = Date.now();
    const headers: Record<string, string> = { accept: "application/json" };
    if (cachedEtag) headers["if-none-match"] = cachedEtag;
    inflight = fetch(MODELS_DEV_URL, {
      headers,
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    })
      .then(async (res) => {
        if (res.status === 304 || !res.ok) {
          await res.body?.cancel().catch(() => {});
          return null;
        }
        const etag = res.headers.get("etag");
        if (etag) cachedEtag = etag;
        return res.json();
      })
      .then((raw) => {
        const parsed = parseModelsDevCatalog(raw);
        if (Object.keys(parsed).length > 0) cachedCatalog = parsed;
        return cachedCatalog;
      })
      .catch(() => cachedCatalog)
      .finally(() => {
        inflight = null;
      });
  }
  return cachedCatalog;
}

export async function loadPriceOverridesIn(db: DbExecutor): Promise<ModelPriceMap | undefined> {
  if (typeof (db as { select?: unknown }).select !== "function") return undefined;
  try {
    const [row] = await db
      .select({ payload: installationSetting.payload })
      .from(installationSetting)
      .where(eq(installationSetting.key, EXECUTION_POLICY_KEY));
    const rawPolicy = (row?.payload as { policy?: unknown } | undefined)?.policy;
    if (!rawPolicy) return undefined;
    return parseStoredExecutionPolicy(rawPolicy).modelPriceOverrides;
  } catch {
    return undefined;
  }
}

export async function loadTicketRunReceipt(
  db: DbExecutor,
  ticketID: string,
): Promise<RunReceipt | null> {
  const rows = await db
    .select({
      provider: usageOperation.provider,
      model: usageOperation.model,
      inputTokens: query<string>`coalesce(sum(${usageOperation.inputTokens}), 0)::text`,
      outputTokens: query<string>`coalesce(sum(${usageOperation.outputTokens}), 0)::text`,
      cacheReadTokens: query<string>`coalesce(sum(${usageOperation.cacheReadTokens}), 0)::text`,
      durationMs: query<number>`coalesce(sum(${usageOperation.durationMs}), 0)::int`,
      frozenCostMicroUsd: query<string>`coalesce(sum(coalesce(${usageOperation.costMicroUsd}, 0)), 0)::text`,
      missingCostCount: query<number>`count(*) filter (where ${usageOperation.costMicroUsd} is null and (${usageOperation.inputTokens} > 0 or ${usageOperation.outputTokens} > 0))::int`,
      missingInputTokens: query<string>`coalesce(sum(case when ${usageOperation.costMicroUsd} is null then ${usageOperation.inputTokens} else 0 end), 0)::text`,
      missingOutputTokens: query<string>`coalesce(sum(case when ${usageOperation.costMicroUsd} is null then ${usageOperation.outputTokens} else 0 end), 0)::text`,
      missingCacheReadTokens: query<string>`coalesce(sum(case when ${usageOperation.costMicroUsd} is null then ${usageOperation.cacheReadTokens} else 0 end), 0)::text`,
    })
    .from(usageOperation)
    .where(eq(usageOperation.ticketId, ticketID))
    .groupBy(usageOperation.provider, usageOperation.model);
  if (!rows.length) return null;
  const hasMissing = rows.some((r) => Number(r.missingCostCount) > 0);
  const overrides = hasMissing ? await loadPriceOverridesIn(db) : undefined;
  const liveCatalog = hasMissing ? liveModelPriceCatalog() : undefined;
  let [inputTokens, outputTokens, cacheReadTokens, durationMs] = [0, 0, 0, 0];
  let totalMicroUsd = 0n;
  let allPriced = true;
  for (const r of rows) {
    inputTokens += Number(r.inputTokens) || 0;
    outputTokens += Number(r.outputTokens) || 0;
    cacheReadTokens += Number(r.cacheReadTokens) || 0;
    durationMs += Number(r.durationMs) || 0;
    totalMicroUsd += BigInt(r.frozenCostMicroUsd || "0");
    if (Number(r.missingCostCount) > 0) {
      const estimatedCost = estimateCostMicroUsd(
        r.provider,
        r.model,
        {
          input: Number(r.missingInputTokens) || 0,
          output: Number(r.missingOutputTokens) || 0,
          cacheRead: Number(r.missingCacheReadTokens) || 0,
        },
        overrides,
        liveCatalog,
      );
      if (estimatedCost === null) allPriced = false;
      else totalMicroUsd += estimatedCost;
    }
  }
  if (inputTokens === 0 && outputTokens === 0 && durationMs === 0) return null;
  const costUsd = allPriced
    ? Math.round((Number(totalMicroUsd) / 1_000_000) * 10_000) / 10_000
    : null;
  return { costUsd, durationMs, inputTokens, outputTokens, cacheReadTokens };
}
