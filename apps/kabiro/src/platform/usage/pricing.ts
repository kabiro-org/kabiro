import { eq, sql as query } from "drizzle-orm";
import type { DbExecutor } from "#db/client";
import { usageOperation } from "#db/schema";
import {
  BUNDLED_MODEL_PRICES,
  estimateUsageCostUsd,
  type ModelPrice,
  type ModelPriceMap,
  type RunReceipt,
} from "#domain/usage";
import { policyIn } from "./policy";

const MODELS_DEV_URL = "https://models.dev/api.json";
const REFRESH_INTERVAL_MS = 24 * 60 * 60 * 1_000;
const FETCH_TIMEOUT_MS = 4_000;
const SUPPORTED_PROVIDERS = new Set(["openai", "anthropic", "google", "deepseek"]);

let cachedCatalog: ModelPriceMap = BUNDLED_MODEL_PRICES;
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
    if (!SUPPORTED_PROVIDERS.has(providerId.toLowerCase())) continue;
    const models =
      provider && typeof provider === "object"
        ? (provider as Record<string, unknown>)["models"]
        : null;
    if (!models || typeof models !== "object" || Array.isArray(models)) continue;
    for (const [id, meta] of Object.entries(models as Record<string, unknown>)) {
      const parsed = parseModelEntry(meta);
      if (parsed) out[id.trim().toLowerCase()] = parsed;
    }
  }
  return out;
}

function liveModelPriceCatalog(allowFetch = true): ModelPriceMap {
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
      .then((res) => {
        if (res.status === 304) return null;
        if (!res.ok) return null;
        const etag = res.headers.get("etag");
        if (etag) cachedEtag = etag;
        return res.json();
      })
      .then((raw) => {
        const parsed = parseModelsDevCatalog(raw);
        if (Object.keys(parsed).length > 0) cachedCatalog = { ...BUNDLED_MODEL_PRICES, ...parsed };
        return cachedCatalog;
      })
      .catch(() => cachedCatalog)
      .finally(() => {
        inflight = null;
      });
  }
  return cachedCatalog;
}

export async function loadTicketRunReceipt(
  db: DbExecutor,
  ticketID: string,
  projectID?: string | null,
): Promise<RunReceipt | null> {
  const rows = await db
    .select({
      model: usageOperation.model,
      inputTokens: query<string>`coalesce(sum(${usageOperation.inputTokens}), 0)::text`,
      outputTokens: query<string>`coalesce(sum(${usageOperation.outputTokens}), 0)::text`,
      cacheReadTokens: query<string>`coalesce(sum(${usageOperation.cacheReadTokens}), 0)::text`,
      durationMs: query<number>`coalesce(sum(${usageOperation.durationMs}), 0)::int`,
    })
    .from(usageOperation)
    .where(eq(usageOperation.ticketId, ticketID))
    .groupBy(usageOperation.model);
  if (!rows.length) return null;
  const parsed = rows.map((r) => ({
    model: r.model,
    inputTokens: Number(r.inputTokens) || 0,
    outputTokens: Number(r.outputTokens) || 0,
    cacheReadTokens: Number(r.cacheReadTokens) || 0,
    durationMs: Number(r.durationMs) || 0,
  }));
  const inputTokens = parsed.reduce((s, r) => s + r.inputTokens, 0);
  const outputTokens = parsed.reduce((s, r) => s + r.outputTokens, 0);
  const cacheReadTokens = parsed.reduce((s, r) => s + r.cacheReadTokens, 0);
  const durationMs = parsed.reduce((s, r) => s + r.durationMs, 0);
  if (inputTokens === 0 && outputTokens === 0 && durationMs === 0) return null;
  const policy = await policyIn(db, projectID ?? null).catch(() => null);
  const costUsd = estimateUsageCostUsd(
    parsed,
    liveModelPriceCatalog(),
    policy?.effective.modelPriceOverrides,
  );
  return { costUsd, durationMs, inputTokens, outputTokens, cacheReadTokens };
}
