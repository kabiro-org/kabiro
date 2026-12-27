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
      const deleted = await db
        .delete(usageOperation)
        .where(and(isNotNull(usageOperation.settledAt), lt(usageOperation.createdAt, cutoff)))
        .returning({ id: usageOperation.id });
      return deleted.length > 0;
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
  let totals: UsageTotals = { steps: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  return {
    begin: () => upsertUsage(db, input),
    async record({ source, eventID, counters: c }) {
      if (source === "unobserved" || seen.has(eventID)) return;
      const next: UsageTotals = {
        steps: totals.steps + 1,
        input: totals.input + (c.input ?? 0),
        output: totals.output + (c.output ?? 0),
        cacheRead: totals.cacheRead + (c.cacheRead ?? 0),
        cacheWrite: totals.cacheWrite + (c.cacheWrite ?? 0),
      };
      await upsertUsage(db, input, next);
      seen.add(eventID);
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
    if (prompt === undefined && cand === undefined && thoughts === undefined) return null;
    return {
      input: prompt !== undefined ? Math.max(0, prompt - (cached ?? 0)) : null,
      output: cand !== undefined || thoughts !== undefined ? (cand ?? 0) + (thoughts ?? 0) : null,
      cacheRead: cached ?? null,
      cacheWrite: 0,
      reasoning: thoughts ?? null,
    };
  }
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
  return {
    settle: (turnID: string) => settleUsage(db, `turn:${turnID}`),
    settleOperation: (operationID: string) => settleUsage(db, operationID),
    async preparePersonal(input: {
      operationID: string;
      projectID: string;
      userID: string | null;
      purpose?: "coding" | undefined;
      modelID: string;
      modelConnection?: { connectionID: string } | undefined;
    }) {
      const fallback = process.env["KABIRO_MODEL_PROVIDER"]?.trim() || "openai";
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
        userID: input.userID,
        purpose: input.purpose ?? "coding",
        provider,
        model: input.modelID,
      });
    },
    async markUnavailable(attemptID: string) {
      const runs = activeRuns
        .all()
        .filter((r) => Boolean(r.attemptId === attemptID && r.promptId))
        .sort((a, b) => a.startedAt - b.startedAt);
      for (const r of runs) await settleUsage(db, `turn:${r.id}`);
    },
  };
}
