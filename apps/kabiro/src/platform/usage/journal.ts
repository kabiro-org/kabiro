import { and, eq, sql as expression, inArray, isNull, lt } from "drizzle-orm";
import type { createDatabase, DbExecutor } from "#db/client";
import { notifyInvalidation, SYSTEM_PROJECT_ID } from "#db/invalidation";
import { installationSetting, modelConnection, usageOperation, usagePeriodTotal } from "#db/schema";
import { estimateCostMicroUsd, type ModelPriceMap } from "#domain/pricing";
import { type UsageCounters, type UsagePurpose, unknownCounters } from "#domain/usage";
import { readModelEnv } from "../../agents/models/api";
import { liveModelPriceCatalog, loadPriceOverridesIn } from "./pricing";

type UsageOperation = {
  id: string;
  projectID: string | null;
  ticketID?: string | null | undefined;
  runID?: string | null | undefined;
  userID: string | null;
  purpose: UsagePurpose;
  provider: string;
  model: string;
};
type UsageTotals = { input: number; output: number; cacheRead: number };
export type UsageEntry = {
  eventID: string;
  source: "step" | "title" | "compaction" | "unobserved";
  counters: UsageCounters;
};
export type ModelUsageSink = {
  begin(): Promise<void>;
  record(entry: UsageEntry): Promise<void>;
  settle(): Promise<void>;
};

type Database = Pick<ReturnType<typeof createDatabase>, "db">;

const toBigInt = (v: number | undefined) =>
  BigInt(typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.trunc(v) : 0);
const int = (v: unknown) =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : undefined;
const obj = (v: unknown) =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
const pickInt = (...vals: unknown[]) => vals.map(int).find((n) => n !== undefined);

const notifyUsage = (db: Database["db"], projectId: string | null | undefined) =>
  notifyInvalidation(db, [
    { projectId: SYSTEM_PROJECT_ID, scope: "usage" },
    ...(projectId ? [{ projectId, scope: "usage" as const }] : []),
  ]);

export function usageMonthPeriodKey(timezone: string, date = new Date()): string {
  const tz = timezone || "UTC";
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
  }).formatToParts(date);
  const year = parts.find((p) => p.type === "year")?.value ?? String(date.getUTCFullYear());
  const month =
    parts.find((p) => p.type === "month")?.value ?? String(date.getUTCMonth() + 1).padStart(2, "0");
  return `month:${tz}:${year}-${month}`;
}

const billingTimezoneScalar = expression<string>`coalesce((select ${installationSetting.payload}->>'timezone' from ${installationSetting} where ${installationSetting.key} = 'execution_policy'), 'UTC')`;

async function loadBillingTimezoneIn(db: DbExecutor): Promise<string> {
  if (typeof db.select !== "function") return "UTC";
  const [row] = await db
    .select({ payload: installationSetting.payload })
    .from(installationSetting)
    .where(eq(installationSetting.key, "execution_policy"));
  const tz =
    row?.payload &&
    typeof row.payload === "object" &&
    typeof (row.payload as Record<string, unknown>)["timezone"] === "string"
      ? ((row.payload as Record<string, unknown>)["timezone"] as string)
      : "UTC";
  return tz || "UTC";
}

export const monthlyScopeKey = (projectID: string | null) =>
  projectID ? `project:${projectID}` : "system";

async function computeScopeTotalFromJournalIn(
  tx: DbExecutor,
  scope:
    | { kind: "project"; projectID: string | null; timezone: string; at: Date }
    | { kind: "run"; runID: string },
): Promise<{ tokens: bigint; costMicroUsd: bigint }> {
  const whereClause =
    scope.kind === "run"
      ? eq(usageOperation.runId, scope.runID)
      : and(
          expression`${usageOperation.createdAt} >= (date_trunc('month', ${scope.at.toISOString()}::timestamptz AT TIME ZONE ${scope.timezone}) AT TIME ZONE ${scope.timezone})`,
          expression`${usageOperation.createdAt} < ((date_trunc('month', ${scope.at.toISOString()}::timestamptz AT TIME ZONE ${scope.timezone}) + interval '1 month') AT TIME ZONE ${scope.timezone})`,
          scope.projectID
            ? eq(usageOperation.projectId, scope.projectID)
            : isNull(usageOperation.projectId),
        );
  const [row] = await tx
    .select({
      tokens: expression<string>`coalesce(sum(coalesce(${usageOperation.inputTokens}, 0) + coalesce(${usageOperation.outputTokens}, 0)), 0)::text`,
      costMicroUsd: expression<string>`coalesce(sum(coalesce(${usageOperation.costMicroUsd}, 0)), 0)::text`,
    })
    .from(usageOperation)
    .where(whereClause);
  return {
    tokens: BigInt(row?.tokens ?? "0"),
    costMicroUsd: BigInt(row?.costMicroUsd ?? "0"),
  };
}

export async function seedMonthlyPeriodBucketsIn(
  tx: DbExecutor,
  timezone: string,
  now = new Date(),
): Promise<void> {
  if (typeof tx.select !== "function" || typeof tx.insert !== "function") return;
  const tz = timezone || "UTC";
  const monthKey = usageMonthPeriodKey(tz, now);
  const rows = await tx
    .select({
      projectId: usageOperation.projectId,
      tokens: expression<string>`coalesce(sum(coalesce(${usageOperation.inputTokens}, 0) + coalesce(${usageOperation.outputTokens}, 0)), 0)::text`,
      costMicroUsd: expression<string>`coalesce(sum(coalesce(${usageOperation.costMicroUsd}, 0)), 0)::text`,
    })
    .from(usageOperation)
    .where(
      and(
        expression`${usageOperation.createdAt} >= (date_trunc('month', ${now.toISOString()}::timestamptz AT TIME ZONE ${tz}) AT TIME ZONE ${tz})`,
        expression`${usageOperation.createdAt} < ((date_trunc('month', ${now.toISOString()}::timestamptz AT TIME ZONE ${tz}) + interval '1 month') AT TIME ZONE ${tz})`,
      ),
    )
    .groupBy(usageOperation.projectId);
  if (!rows.length) return;
  await tx
    .insert(usagePeriodTotal)
    .values(
      rows.map((r) => ({
        scopeKey: monthlyScopeKey(r.projectId),
        periodKey: monthKey,
        tokens: BigInt(r.tokens ?? "0"),
        costMicroUsd: BigInt(r.costMicroUsd ?? "0"),
      })),
    )
    .onConflictDoNothing({ target: [usagePeriodTotal.scopeKey, usagePeriodTotal.periodKey] });
}

async function bumpUsagePeriodTotalsIn(
  tx: DbExecutor,
  input: {
    projectID: string | null;
    runID?: string | null | undefined;
    createdAt?: Date | undefined;
    billingTimezone?: string | undefined;
    deltaTokens: bigint;
    deltaCostMicroUsd: bigint;
  },
) {
  if (input.deltaTokens <= 0n && input.deltaCostMicroUsd <= 0n) return;
  if (typeof tx.update !== "function") return;
  const tz = input.billingTimezone || (await loadBillingTimezoneIn(tx));
  const at = input.createdAt ?? new Date();
  const monthKey = usageMonthPeriodKey(tz, at);
  // Per-project (or system) monthly bucket + per-run bucket in deterministic key order:
  // avoids any shared global write hotspot while keeping monthly global reads O(active projects).
  const targets: Array<{
    scopeKey: string;
    periodKey: string;
    journal: Parameters<typeof computeScopeTotalFromJournalIn>[1];
  }> = [
    {
      scopeKey: monthlyScopeKey(input.projectID),
      periodKey: monthKey,
      journal: { kind: "project", projectID: input.projectID, timezone: tz, at },
    },
  ];
  if (input.runID) {
    targets.push({
      scopeKey: `run:${input.runID}`,
      periodKey: "run",
      journal: { kind: "run", runID: input.runID },
    });
  }
  targets.sort((a, b) => a.scopeKey.localeCompare(b.scopeKey));
  for (const target of targets) {
    const updated = await tx
      .update(usagePeriodTotal)
      .set({
        tokens: expression`${usagePeriodTotal.tokens} + ${input.deltaTokens}`,
        costMicroUsd: expression`${usagePeriodTotal.costMicroUsd} + ${input.deltaCostMicroUsd}`,
        updatedAt: expression`now()`,
      })
      .where(
        and(
          eq(usagePeriodTotal.scopeKey, target.scopeKey),
          eq(usagePeriodTotal.periodKey, target.periodKey),
        ),
      )
      .returning({ scopeKey: usagePeriodTotal.scopeKey });
    if (updated.length > 0) continue;
    // First write for this (scope, period): seed from journal under READ COMMITTED.
    // If a concurrent tx inserts the bucket first, ON CONFLICT DO UPDATE ignores EXCLUDED
    // and adds only our positive delta so neither write is double-counted or lost.
    const full = await computeScopeTotalFromJournalIn(tx, target.journal);
    await tx
      .insert(usagePeriodTotal)
      .values({
        scopeKey: target.scopeKey,
        periodKey: target.periodKey,
        tokens: full.tokens,
        costMicroUsd: full.costMicroUsd,
      })
      .onConflictDoUpdate({
        target: [usagePeriodTotal.scopeKey, usagePeriodTotal.periodKey],
        set: {
          tokens: expression`${usagePeriodTotal.tokens} + ${input.deltaTokens}`,
          costMicroUsd: expression`${usagePeriodTotal.costMicroUsd} + ${input.deltaCostMicroUsd}`,
          updatedAt: expression`now()`,
        },
      });
  }
}

const runInUsageTx = <T>(db: Database["db"], fn: (tx: DbExecutor) => Promise<T>): Promise<T> =>
  typeof db.transaction === "function" ? db.transaction((tx) => fn(tx)) : fn(db);

async function upsertUsage(
  db: Database["db"],
  op: UsageOperation,
  totals?: Partial<UsageTotals>,
  notify = false,
  overrides?: ModelPriceMap,
) {
  const costMicroUsd = totals
    ? estimateCostMicroUsd(op.provider, op.model, totals, overrides, liveModelPriceCatalog())
    : null;
  const nextInput = toBigInt(totals?.input);
  const nextOutput = toBigInt(totals?.output);
  const nextCacheRead = toBigInt(totals?.cacheRead);
  const insertZeroRow = (tx: DbExecutor) =>
    tx
      .insert(usageOperation)
      .values({
        id: op.id,
        projectId: op.projectID,
        ticketId: op.ticketID ?? null,
        runId: op.runID ?? null,
        userId: op.userID,
        purpose: op.purpose,
        provider: op.provider,
        model: op.model,
        inputTokens: 0n,
        outputTokens: 0n,
        cacheReadTokens: 0n,
        costMicroUsd: null,
      })
      .onConflictDoNothing({ target: usageOperation.id });
  const lockOrInsertOperation = async (tx: DbExecutor) => {
    const lock = async () => {
      const [locked] = await tx
        .update(usageOperation)
        .set({ inputTokens: usageOperation.inputTokens })
        .where(eq(usageOperation.id, op.id))
        .returning({
          inputTokens: usageOperation.inputTokens,
          outputTokens: usageOperation.outputTokens,
          cacheReadTokens: usageOperation.cacheReadTokens,
          costMicroUsd: usageOperation.costMicroUsd,
          projectId: usageOperation.projectId,
          createdAt: usageOperation.createdAt,
          billingTz: billingTimezoneScalar,
        });
      return locked;
    };
    const existing = await lock();
    if (existing) return existing;
    await insertZeroRow(tx);
    return lock();
  };
  const projectId = await runInUsageTx(db, async (tx) => {
    if (!totals) {
      await insertZeroRow(tx);
      return op.projectID;
    }
    const prev = await lockOrInsertOperation(tx);
    const prevInput = prev?.inputTokens ?? 0n;
    const prevOutput = prev?.outputTokens ?? 0n;
    const prevCacheRead = prev?.cacheReadTokens ?? 0n;
    const prevCost = prev?.costMicroUsd ?? 0n;
    const effInput = nextInput > prevInput ? nextInput : prevInput;
    const effOutput = nextOutput > prevOutput ? nextOutput : prevOutput;
    const effCacheRead = nextCacheRead > prevCacheRead ? nextCacheRead : prevCacheRead;
    const effCost = costMicroUsd !== null && costMicroUsd > prevCost ? costMicroUsd : prevCost;
    if (
      effInput === prevInput &&
      effOutput === prevOutput &&
      effCacheRead === prevCacheRead &&
      (costMicroUsd === null || effCost === prevCost)
    )
      return prev?.projectId;
    const [row] = await tx
      .update(usageOperation)
      .set({
        inputTokens: expression`GREATEST(${usageOperation.inputTokens}, ${nextInput})`,
        outputTokens: expression`GREATEST(${usageOperation.outputTokens}, ${nextOutput})`,
        cacheReadTokens: expression`GREATEST(${usageOperation.cacheReadTokens}, ${nextCacheRead})`,
        ...(costMicroUsd !== null
          ? {
              costMicroUsd: expression`GREATEST(coalesce(${usageOperation.costMicroUsd}, 0), ${costMicroUsd})`,
            }
          : {}),
      })
      .where(eq(usageOperation.id, op.id))
      .returning({ projectId: usageOperation.projectId, createdAt: usageOperation.createdAt });
    await bumpUsagePeriodTotalsIn(tx, {
      projectID: op.projectID,
      runID: op.runID,
      createdAt: row?.createdAt ?? prev?.createdAt,
      billingTimezone: prev?.billingTz || undefined,
      deltaTokens: effInput + effOutput - (prevInput + prevOutput),
      deltaCostMicroUsd: effCost - prevCost,
    });
    return row?.projectId ?? prev?.projectId;
  });
  if (notify && projectId !== undefined) await notifyUsage(db, projectId);
}

export async function pruneUsageOperations({ db }: Database, now = new Date()): Promise<boolean> {
  const cutoff = expression`${now.toISOString()}::timestamptz - interval '13 months'`;
  let prunedAny = false;
  for (;;) {
    const batch = db
      .select({ id: usageOperation.id })
      .from(usageOperation)
      .where(lt(usageOperation.createdAt, cutoff))
      .limit(5000);
    const deleted = await db
      .delete(usageOperation)
      .where(inArray(usageOperation.id, batch))
      .returning({ id: usageOperation.id });
    if (deleted.length > 0) prunedAny = true;
    if (deleted.length < 5000) break;
  }
  for (;;) {
    const staleRuns = db
      .select({ scopeKey: usagePeriodTotal.scopeKey })
      .from(usagePeriodTotal)
      .where(
        and(
          eq(usagePeriodTotal.periodKey, "run"),
          lt(usagePeriodTotal.updatedAt, cutoff),
          expression`not exists (select 1 from ${usageOperation} u where u.run_id = substring(${usagePeriodTotal.scopeKey} from 5))`,
        ),
      )
      .limit(5000);
    const deletedRuns = await db
      .delete(usagePeriodTotal)
      .where(
        and(eq(usagePeriodTotal.periodKey, "run"), inArray(usagePeriodTotal.scopeKey, staleRuns)),
      )
      .returning({ scopeKey: usagePeriodTotal.scopeKey });
    if (deletedRuns.length > 0) prunedAny = true;
    if (deletedRuns.length < 5000) break;
  }
  return prunedAny;
}

function rawModelCounters(cur: Record<string, unknown>, provider: string): UsageCounters {
  if (
    provider === "anthropic" ||
    "cache_read_input_tokens" in cur ||
    "cache_creation_input_tokens" in cur
  ) {
    const [base, read, write] = [
      int(cur["input_tokens"]),
      int(cur["cache_read_input_tokens"]),
      int(cur["cache_creation_input_tokens"]),
    ];
    return {
      input:
        base !== undefined || read !== undefined || write !== undefined
          ? (base ?? 0) + (read ?? 0) + (write ?? 0)
          : null,
      output: int(cur["output_tokens"]) ?? null,
      cacheRead: read ?? null,
    };
  }
  return {
    input: pickInt(cur["prompt_tokens"], cur["input_tokens"]) ?? null,
    output: pickInt(cur["completion_tokens"], cur["output_tokens"]) ?? null,
    cacheRead:
      pickInt(
        obj(cur["prompt_tokens_details"])?.["cached_tokens"],
        obj(cur["input_tokens_details"])?.["cached_tokens"],
        cur["cached_tokens"],
      ) ?? null,
  };
}

function modelCounters(usage: unknown, provider: string): UsageCounters {
  const u = obj(usage);
  if (!u) return unknownCounters();
  const [nonCached, totalIn, out, r, w] = [
    "nonCachedInputTokens",
    "inputTokens",
    "outputTokens",
    "cacheReadInputTokens",
    "cacheWriteInputTokens",
  ].map((k) => int(u[k]));
  if (nonCached !== undefined || totalIn !== undefined || out !== undefined || r !== undefined)
    return {
      input:
        totalIn ??
        (nonCached !== undefined || r !== undefined || w !== undefined
          ? (nonCached ?? 0) + (r ?? 0) + (w ?? 0)
          : null),
      output: out ?? null,
      cacheRead: r ?? null,
    };
  let cur: Record<string, unknown> | undefined = u;
  for (let i = 0; i < 3 && cur?.["raw"] !== undefined; i++) cur = obj(cur["raw"]);
  return cur ? rawModelCounters(cur, provider) : unknownCounters();
}

export function recordedModelUsage({ db }: Database, input: UsageOperation): ModelUsageSink {
  const seen = new Set<string>();
  let totals: UsageTotals = { input: 0, output: 0, cacheRead: 0 };
  let overrides: ModelPriceMap | undefined;
  return {
    async begin() {
      overrides = await loadPriceOverridesIn(db);
      await upsertUsage(db, input, undefined, false, overrides);
    },
    async record({ source, eventID, counters: c }) {
      if (source === "unobserved" || seen.has(eventID)) return;
      const next: UsageTotals = {
        input: totals.input + (c.input ?? 0),
        output: totals.output + (c.output ?? 0),
        cacheRead: totals.cacheRead + (c.cacheRead ?? 0),
      };
      await upsertUsage(db, input, next, false, overrides);
      seen.add(eventID);
      totals = next;
    },
    settle: () => upsertUsage(db, input, totals, true, overrides),
  };
}

export function createModelUsage(sink: ModelUsageSink | undefined, provider: string) {
  let [ordinal, started, finished] = [0, false, false];
  return {
    async begin() {
      await sink?.begin();
      started = true;
    },
    async onStepFinish(step: { usage?: unknown; finishReason?: unknown }) {
      if (!started) throw new Error("Model usage must be admitted before inference");
      await sink?.record({
        eventID: `step:${++ordinal}`,
        source: "step",
        counters: modelCounters(step.usage, provider),
      });
    },
    async finish() {
      if (!started || finished) return;
      await sink?.settle();
      finished = true;
    },
  };
}

export const mergeUsageCounters = (
  prev: UsageCounters | null,
  next: UsageCounters,
): UsageCounters => ({
  input: next.input ?? prev?.input ?? null,
  output: next.output ?? prev?.output ?? null,
  cacheRead: next.cacheRead ?? prev?.cacheRead ?? null,
});

function countersFromPayload(payload: unknown, provider: string): UsageCounters | null {
  const root = obj(payload);
  if (!root) return null;
  const google = obj(root["usageMetadata"]);
  if (google) {
    const [prompt, cand, thoughts, cached] = [
      int(google["promptTokenCount"]),
      int(google["candidatesTokenCount"]),
      int(google["thoughtsTokenCount"]),
      int(google["cachedContentTokenCount"]),
    ];
    if (
      prompt === undefined &&
      cand === undefined &&
      thoughts === undefined &&
      cached === undefined
    )
      return null;
    return {
      input: prompt ?? null,
      output: cand !== undefined || thoughts !== undefined ? (cand ?? 0) + (thoughts ?? 0) : null,
      cacheRead: cached ?? null,
    };
  }
  const raw =
    obj(root["usage"]) ??
    obj(obj(root["response"])?.["usage"]) ??
    obj(obj(root["message"])?.["usage"]);
  if (!raw) return null;
  const c = rawModelCounters(raw, provider);
  return c.input !== null || c.output !== null || c.cacheRead !== null ? c : null;
}

function extractTrailingUsage(raw: string): Record<string, unknown> | null {
  for (const key of ['"usageMetadata"', '"usage"'] as const) {
    const idx = raw.lastIndexOf(key);
    const start = idx >= 0 ? raw.indexOf("{", idx + key.length) : -1;
    if (start < 0) continue;
    for (let end = raw.lastIndexOf("}"); end > start; end = raw.lastIndexOf("}", end - 1)) {
      try {
        const parsed = obj(JSON.parse(raw.slice(start, end + 1)));
        if (parsed)
          return key === '"usageMetadata"' ? { usageMetadata: parsed } : { usage: parsed };
      } catch {}
    }
  }
  return null;
}

export function extractRelayUsage(raw: string, provider: string): UsageCounters | null {
  let acc: UsageCounters | null = null;
  const consume = (value: unknown) => {
    if (Array.isArray(value)) return void value.forEach(consume);
    const next = countersFromPayload(value, provider);
    if (next) acc = mergeUsageCounters(acc, next);
  };
  const consumeText = (text: string) => {
    try {
      consume(JSON.parse(text));
    } catch {
      const trailing = extractTrailingUsage(text);
      if (trailing) consume(trailing);
    }
  };
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (
    trimmed.startsWith("{") ||
    trimmed.startsWith("[") ||
    (!raw.includes("\n") && !trimmed.startsWith("data:"))
  ) {
    consumeText(trimmed);
    return acc;
  }
  for (const line of raw.split("\n")) {
    if (!line.startsWith("data:") || !line.includes("usage")) continue;
    const data = line.slice(5).trim();
    if (data && data !== "[DONE]") consumeText(data);
  }
  return acc;
}

export async function recordRelayUsage(
  { db }: Database,
  op: UsageOperation & { createdAt: Date },
  counters: Partial<UsageCounters>,
) {
  const overrides = await loadPriceOverridesIn(db);
  const costMicroUsd = estimateCostMicroUsd(
    op.provider,
    op.model,
    counters,
    overrides,
    liveModelPriceCatalog(),
  );
  const inputTokens = toBigInt(counters.input ?? undefined);
  const outputTokens = toBigInt(counters.output ?? undefined);
  const inserted = await runInUsageTx(db, async (tx) => {
    const values = {
      id: op.id,
      projectId: op.projectID,
      ticketId: op.ticketID ?? null,
      runId: op.runID ?? null,
      userId: op.userID,
      purpose: op.purpose,
      provider: op.provider,
      model: op.model,
      createdAt: op.createdAt,
      inputTokens,
      outputTokens,
      cacheReadTokens: toBigInt(counters.cacheRead ?? undefined),
      costMicroUsd,
    };
    if (typeof tx.update !== "function") {
      await tx.insert(usageOperation).values(values);
      return true;
    }
    const [row] = await tx
      .insert(usageOperation)
      .values(values)
      .onConflictDoNothing({ target: usageOperation.id })
      .returning({ id: usageOperation.id, billingTz: billingTimezoneScalar });
    if (!row) return false;
    await bumpUsagePeriodTotalsIn(tx, {
      projectID: op.projectID,
      runID: op.runID,
      createdAt: op.createdAt,
      billingTimezone: row.billingTz || undefined,
      deltaTokens: inputTokens + outputTokens,
      deltaCostMicroUsd: costMicroUsd ?? 0n,
    });
    return true;
  });
  if (inserted) void notifyUsage(db, op.projectID).catch(() => {});
}

export async function prepareOpenCodeUsage(
  { db }: Database,
  input: {
    operationID: string;
    projectID: string;
    ticketID?: string | null | undefined;
    runID?: string | null | undefined;
    userID: string | null;
    purpose?: "coding" | undefined;
    modelID: string;
    modelConnection?: { connectionID: string } | undefined;
  },
) {
  const fallback = readModelEnv().provider;
  const provider = input.modelConnection
    ? (
        await db
          .select({ provider: modelConnection.provider })
          .from(modelConnection)
          .where(eq(modelConnection.id, input.modelConnection.connectionID))
      )[0]?.provider || fallback
    : fallback;
  await upsertUsage(db, {
    id: input.operationID,
    projectID: input.projectID,
    ticketID: input.ticketID ?? null,
    runID: input.runID ?? null,
    userID: input.userID,
    purpose: input.purpose ?? "coding",
    provider,
    model: input.modelID,
  });
}

export async function recordUsageDuration(
  { db }: Database,
  operationID: string,
  durationMs: number,
) {
  const clamped = Math.max(0, Math.min(86_400_000, Math.round(durationMs)));
  if (!Number.isFinite(clamped) || clamped <= 0) return;
  await db
    .update(usageOperation)
    .set({ durationMs: expression`GREATEST(${usageOperation.durationMs}, ${clamped})` })
    .where(eq(usageOperation.id, operationID));
}
