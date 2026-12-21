import { and, eq, sql as expression, isNotNull, isNull, lt } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { notifyInvalidation, SYSTEM_PROJECT_ID } from "#db/invalidation";
import { modelConnection, usageOperation } from "#db/schema";
import { type UsageCounters, type UsagePurpose, unknownCounters } from "#domain/usage";
import { activeRuns } from "../../agents/active-runs";

type UsageOperation = {
  id: string;
  projectID: string | null;
  userID: string | null;
  purpose: UsagePurpose;
  provider: string;
  model: string;
};
type UsageTotals = {
  steps: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
};
export type UsageEntry = {
  eventID: string;
  source: "step" | "title" | "compaction" | "unobserved";
  outcome: "completed" | "failed" | "interrupted" | "unknown";
  counters: UsageCounters;
  occurredAt: string;
};
export type ModelUsageSink = {
  begin(): Promise<void>;
  record(entry: UsageEntry): Promise<void>;
  settle(outcome: UsageEntry["outcome"]): Promise<void>;
};

type Database = Pick<ReturnType<typeof createDatabase>, "db">;

const zeroTotals = (): UsageTotals => ({
  steps: 0,
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
});
const toBigInt = (v: number | undefined) =>
  BigInt(typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.trunc(v) : 0);
const int = (v: unknown) =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : undefined;
const obj = (v: unknown) =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
const pickInt = (...vals: unknown[]) => vals.map(int).find((n) => n !== undefined);
const addCounters = (t: UsageTotals, c: UsageCounters, step: number): UsageTotals => ({
  steps: t.steps + step,
  input: t.input + (c.input ?? 0),
  output: t.output + (c.output ?? 0),
  cacheRead: t.cacheRead + (c.cacheRead ?? 0),
  cacheWrite: t.cacheWrite + (c.cacheWrite ?? 0),
});

const notifyUsage = (db: Database["db"], projectId: string | null | undefined) =>
  notifyInvalidation(db, [
    { projectId: SYSTEM_PROJECT_ID, scope: "usage" },
    ...(projectId ? [{ projectId, scope: "usage" as const }] : []),
  ]);

async function upsertUsage(
  db: Database["db"],
  op: UsageOperation,
  totals?: Partial<UsageTotals>,
  settle = false,
) {
  const [row] = await db
    .insert(usageOperation)
    .values({
      id: op.id,
      projectId: op.projectID,
      userId: op.userID,
      purpose: op.purpose,
      provider: op.provider,
      model: op.model,
      steps: Math.max(0, Math.trunc(totals?.steps ?? 0)),
      inputTokens: toBigInt(totals?.input),
      outputTokens: toBigInt(totals?.output),
      cacheReadTokens: toBigInt(totals?.cacheRead),
      cacheWriteTokens: toBigInt(totals?.cacheWrite),
      settledAt: settle ? new Date() : null,
    })
    .onConflictDoUpdate({
      target: usageOperation.id,
      set: {
        steps: expression`GREATEST(${usageOperation.steps}, EXCLUDED.steps)`,
        inputTokens: expression`GREATEST(${usageOperation.inputTokens}, EXCLUDED.input_tokens)`,
        outputTokens: expression`GREATEST(${usageOperation.outputTokens}, EXCLUDED.output_tokens)`,
        cacheReadTokens: expression`GREATEST(${usageOperation.cacheReadTokens}, EXCLUDED.cache_read_tokens)`,
        cacheWriteTokens: expression`GREATEST(${usageOperation.cacheWriteTokens}, EXCLUDED.cache_write_tokens)`,
        ...(settle
          ? { settledAt: expression`COALESCE(${usageOperation.settledAt}, EXCLUDED.settled_at)` }
          : {}),
      },
    })
    .returning({ projectId: usageOperation.projectId });
  if (settle && row) await notifyUsage(db, row.projectId);
}

async function settleUsage(db: Database["db"], operationID: string) {
  const [row] = await db
    .update(usageOperation)
    .set({ settledAt: expression`now()` })
    .where(and(eq(usageOperation.id, operationID), isNull(usageOperation.settledAt)))
    .returning({ projectId: usageOperation.projectId });
  if (row) await notifyUsage(db, row.projectId);
}

export function createUsageJournal({ db }: Database) {
  return {
    upsert: (op: UsageOperation, totals?: Partial<UsageTotals>, options?: { settle?: boolean }) =>
      upsertUsage(db, op, totals, options?.settle),
    settle: (operationID: string) => settleUsage(db, operationID),
    async prune(now = new Date()): Promise<boolean> {
      const cutoff = expression`${now.toISOString()}::timestamptz - interval '13 months'`;
      return (
        (
          await db
            .delete(usageOperation)
            .where(and(isNotNull(usageOperation.settledAt), lt(usageOperation.createdAt, cutoff)))
            .returning({ id: usageOperation.id })
        ).length > 0
      );
    },
  };
}

function rawModelCounters(cur: Record<string, unknown>, provider: string): UsageCounters {
  if (
    provider === "anthropic" ||
    "cache_read_input_tokens" in cur ||
    "cache_creation_input_tokens" in cur
  )
    return {
      input: int(cur["input_tokens"]) ?? null,
      output: int(cur["output_tokens"]) ?? null,
      cacheRead: int(cur["cache_read_input_tokens"]) ?? null,
      cacheWrite: int(cur["cache_creation_input_tokens"]) ?? null,
      reasoning: int(obj(cur["output_tokens_details"])?.["thinking_tokens"]) ?? null,
    };
  const pd = obj(cur["prompt_tokens_details"]);
  const read = pickInt(
    pd?.["cached_tokens"],
    cur["prompt_cache_hit_tokens"],
    obj(cur["input_tokens_details"])?.["cached_tokens"],
  );
  const write = int(pd?.["cache_write_tokens"]) ?? 0;
  const total = pickInt(cur["prompt_tokens"], cur["input_tokens"]);
  return {
    input:
      int(cur["prompt_cache_miss_tokens"]) ??
      (total !== undefined && total >= (read ?? 0) + write ? total - (read ?? 0) - write : null),
    output: pickInt(cur["completion_tokens"], cur["output_tokens"]) ?? null,
    cacheRead: read ?? null,
    cacheWrite: write,
    reasoning:
      pickInt(
        obj(cur["completion_tokens_details"])?.["reasoning_tokens"],
        obj(cur["output_tokens_details"])?.["reasoning_tokens"],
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
  if (nonCached !== undefined || totalIn !== undefined || out !== undefined)
    return {
      input:
        nonCached ?? (totalIn !== undefined ? Math.max(0, totalIn - (r ?? 0) - (w ?? 0)) : null),
      output: out ?? null,
      cacheRead: r ?? null,
      cacheWrite: w ?? 0,
      reasoning: int(u["reasoningTokens"]) ?? null,
    };
  let cur: Record<string, unknown> | undefined = u;
  for (let i = 0; i < 3 && cur?.["raw"] !== undefined; i++) cur = obj(cur["raw"]);
  return cur ? rawModelCounters(cur, provider) : unknownCounters();
}

export function recordedModelUsage({ db }: Database, input: UsageOperation): ModelUsageSink {
  const seen = new Set<string>();
  let totals = zeroTotals();
  return {
    begin: () => upsertUsage(db, input),
    async record(value) {
      if (value.source === "unobserved" || seen.has(value.eventID)) return;
      const next = addCounters(totals, value.counters, 1);
      await upsertUsage(db, input, next);
      seen.add(value.eventID);
      totals = next;
    },
    settle: () => upsertUsage(db, input, totals, true),
  };
}

export function createModelUsage(
  sink: ModelUsageSink | undefined,
  provider: string,
  signal: AbortSignal,
) {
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
        outcome: step.finishReason === "error" ? "failed" : "completed",
        counters: modelCounters(step.usage, provider),
        occurredAt: new Date().toISOString(),
      });
    },
    async finish(failed = false) {
      if (!started || finished) return;
      await sink?.settle(signal.aborted ? "interrupted" : failed ? "failed" : "completed");
      finished = true;
    },
  };
}

function googleCounters(cur: Record<string, unknown>): UsageCounters | null {
  const [prompt, cand, thoughts, cached] = [
    int(cur["promptTokenCount"]),
    int(cur["candidatesTokenCount"]),
    int(cur["thoughtsTokenCount"]),
    int(cur["cachedContentTokenCount"]),
  ];
  if (prompt === undefined && cand === undefined && thoughts === undefined) return null;
  return {
    input: prompt !== undefined ? Math.max(0, prompt - (cached ?? 0)) : null,
    output: cand !== undefined || thoughts !== undefined ? (cand ?? 0) + (thoughts ?? 0) : null,
    cacheRead: cached ?? null,
    cacheWrite: 0,
    reasoning: thoughts ?? null,
  };
}

export function mergeUsageCounters(prev: UsageCounters | null, next: UsageCounters): UsageCounters {
  return {
    input: next.input ?? prev?.input ?? null,
    output: next.output ?? prev?.output ?? null,
    cacheRead: next.cacheRead ?? prev?.cacheRead ?? null,
    cacheWrite:
      next.cacheWrite && next.cacheWrite > 0
        ? next.cacheWrite
        : (prev?.cacheWrite ?? next.cacheWrite ?? null),
    reasoning: next.reasoning ?? prev?.reasoning ?? null,
  };
}

function sliceBalancedJsonObject(raw: string, start: number): string | null {
  let [depth, inStr, esc] = [0, false, false];
  for (let i = start; i < raw.length; i++) {
    const ch = raw[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === "{") depth++;
    else if (ch === "}" && --depth === 0) return raw.slice(start, i + 1);
  }
  return null;
}

function extractTrailingUsageObject(raw: string): Record<string, unknown> | null {
  for (const key of ['"usageMetadata"', '"usage"'] as const) {
    const idx = raw.lastIndexOf(key);
    const start = idx >= 0 ? raw.indexOf("{", idx + key.length) : -1;
    const slice = start >= 0 ? sliceBalancedJsonObject(raw, start) : null;
    if (!slice) continue;
    try {
      const parsed = JSON.parse(slice);
      if (obj(parsed))
        return key === '"usageMetadata"' ? { usageMetadata: parsed } : { usage: parsed };
    } catch {}
  }
  return null;
}

function countersFromPayload(payload: unknown, provider: string): UsageCounters | null {
  const root = obj(payload);
  if (!root) return null;
  const google = obj(root["usageMetadata"]);
  if (google) return googleCounters(google);
  const raw =
    obj(root["usage"]) ??
    obj(obj(root["response"])?.["usage"]) ??
    obj(obj(root["message"])?.["usage"]);
  if (!raw) return null;
  const c = rawModelCounters(raw, provider);
  return c.input !== null || c.output !== null || c.cacheRead !== null || (c.cacheWrite ?? 0) > 0
    ? c
    : null;
}

export function extractRelayUsage(raw: string, provider: string): UsageCounters | null {
  let acc: UsageCounters | null = null;
  const consume = (value: unknown) => {
    if (Array.isArray(value)) {
      for (const item of value) consume(item);
      return;
    }
    const next = countersFromPayload(value, provider);
    if (next) acc = mergeUsageCounters(acc, next);
  };
  const consumeText = (text: string) => {
    try {
      consume(JSON.parse(text));
    } catch {
      const trailing = extractTrailingUsageObject(text);
      if (trailing) consume(trailing);
    }
  };
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    consumeText(trimmed);
    return acc;
  }
  if (!raw.includes("\n") && !trimmed.startsWith("data:")) {
    consumeText(trimmed);
    return acc;
  }
  for (const line of raw.split("\n")) {
    if (!line.startsWith("data:") || !line.includes("usage")) continue;
    const data = line.slice(5).trim();
    if (!data || data === "[DONE]") continue;
    consumeText(data);
  }
  return acc;
}

export async function recordRelayUsage(
  { db }: Database,
  operationID: string,
  counters: Partial<UsageCounters>,
) {
  await db
    .update(usageOperation)
    .set({
      steps: expression`${usageOperation.steps} + 1`,
      inputTokens: expression`${usageOperation.inputTokens} + ${toBigInt(counters.input ?? undefined)}`,
      outputTokens: expression`${usageOperation.outputTokens} + ${toBigInt(counters.output ?? undefined)}`,
      cacheReadTokens: expression`${usageOperation.cacheReadTokens} + ${toBigInt(counters.cacheRead ?? undefined)}`,
      cacheWriteTokens: expression`${usageOperation.cacheWriteTokens} + ${toBigInt(counters.cacheWrite ?? undefined)}`,
    })
    .where(eq(usageOperation.id, operationID));
}

export function createRecordedOpenCodeUsage({ db }: Database) {
  const attemptOps = (attemptID: string) =>
    activeRuns
      .all()
      .filter((r) => Boolean(r.attemptId === attemptID && r.promptId))
      .sort((a, b) => a.startedAt - b.startedAt)
      .map((r) => ({ id: `turn:${r.id}`, turnID: r.id }));

  const resolveProvider = async (conn?: { connectionID: string }, fallback = "openai") => {
    if (!conn) return fallback;
    const [row] = await db
      .select({ provider: modelConnection.provider })
      .from(modelConnection)
      .where(eq(modelConnection.id, conn.connectionID));
    return row?.provider || fallback;
  };

  return {
    settle: (turnID: string) => settleUsage(db, `turn:${turnID}`),
    settleOperation: (operationID: string) => settleUsage(db, operationID),
    preparePersonal: async (input: {
      operationID: string;
      projectID: string;
      userID: string | null;
      purpose?: "coding" | undefined;
      modelID: string;
      modelConnection?: { connectionID: string } | undefined;
    }) =>
      upsertUsage(db, {
        id: input.operationID,
        projectID: input.projectID,
        userID: input.userID,
        purpose: input.purpose ?? "coding",
        provider: await resolveProvider(
          input.modelConnection,
          process.env["KABIRO_MODEL_PROVIDER"]?.trim() || "openai",
        ),
        model: input.modelID,
      }),
    async markUnavailable(attemptID: string) {
      for (const op of attemptOps(attemptID)) await settleUsage(db, op.id);
    },
  };
}
