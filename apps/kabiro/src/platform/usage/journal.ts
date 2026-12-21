import type { SessionLogOutput } from "@opencode/client";
import { and, eq, sql as expression, isNotNull, isNull, lt } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { notifyInvalidation, SYSTEM_PROJECT_ID } from "#db/invalidation";
import { modelConnection, usageOperation } from "#db/schema";
import { type UsageCounters, type UsagePurpose, unknownCounters } from "#domain/usage";
import { activeRuns } from "../../agents/active-runs";
import type { createOpenCodeClient } from "../../agents/agent/api";
import { runBounded } from "../../shared/run-bounded";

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
type OpenCodeClient = ReturnType<typeof createOpenCodeClient>;

const TOTAL_KEYS = ["steps", "input", "output", "cacheRead", "cacheWrite"] as const;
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
  if (provider === "anthropic" && "input_tokens" in cur)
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
      (total !== undefined && read !== undefined && total >= read + write
        ? total - read - write
        : null),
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

export function openCodeUsageEntry(event: SessionLogOutput, sessionID: string): UsageEntry | null {
  if (
    event.type === "log.synced" ||
    event.data.sessionID !== sessionID ||
    event.durable.aggregateID !== sessionID ||
    (event.type !== "session.step.ended" &&
      event.type !== "session.step.failed" &&
      event.type !== "session.usage.recorded")
  )
    return null;
  const v = obj(event.data.tokens);
  const c = obj(v?.["cache"]);
  const [inTok, outTok, reasoning, cacheRead, cacheWrite] = [
    v?.["input"],
    v?.["output"],
    v?.["reasoning"],
    c?.["read"],
    c?.["write"],
  ].map(int);
  const output = outTok !== undefined && reasoning !== undefined ? outTok + reasoning : undefined;
  const valid =
    inTok !== undefined &&
    output !== undefined &&
    reasoning !== undefined &&
    cacheRead !== undefined &&
    cacheWrite !== undefined &&
    inTok + output + cacheRead + cacheWrite > 0 &&
    Number.isSafeInteger(output);
  return {
    eventID: event.id,
    source:
      event.type === "session.usage.recorded" && event.data.source !== "generate"
        ? event.data.source
        : "step",
    outcome:
      event.type === "session.step.failed" ||
      (event.type === "session.step.ended" && event.data.finish === "error")
        ? "failed"
        : "completed",
    counters: valid
      ? { input: inTok, output, reasoning, cacheRead, cacheWrite }
      : unknownCounters(),
    occurredAt: new Date(event.created).toISOString(),
  };
}

export async function drainOpenCodeUsage(input: {
  sessionID: string;
  log(): AsyncIterable<SessionLogOutput>;
}): Promise<UsageTotals> {
  let totals = zeroTotals();
  const seen = new Set<string>();
  for await (const event of input.log()) {
    if (event.type === "log.synced") return totals;
    const item = openCodeUsageEntry(event, input.sessionID);
    if (!item || seen.has(item.eventID)) continue;
    seen.add(item.eventID);
    totals = addCounters(totals, item.counters, 1);
  }
  throw new Error("Usage log ended before its replay watermark");
}

export async function listOpenCodeSessionTree(
  client: {
    session: {
      list(
        input: { parentID?: string; limit?: number; cursor?: string },
        options?: { signal?: AbortSignal },
      ): Promise<{ data: ReadonlyArray<{ id: string }>; cursor: { next?: string | null } }>;
    };
  },
  root: string,
): Promise<string[]> {
  const result = [root];
  const seen = new Set(result);
  for (let frontier = [root]; frontier.length > 0; ) {
    const levels: string[][] = Array.from({ length: frontier.length }, () => []);
    await runBounded(frontier, 4, async (parentID, index) => {
      for (let cursor: string | undefined; ; ) {
        const page = await client.session.list(
          { parentID, limit: 100, ...(cursor ? { cursor } : {}) },
          { signal: AbortSignal.timeout(5_000) },
        );
        for (const child of page.data)
          if (!seen.has(child.id)) {
            seen.add(child.id);
            levels[index]?.push(child.id);
          }
        cursor = page.cursor.next ?? undefined;
        if (!cursor) break;
      }
    });
    frontier = levels.flat();
    result.push(...frontier);
  }
  return result;
}

export function createRecordedOpenCodeUsage({ db }: ReturnType<typeof createDatabase>) {
  const attemptOps = (attemptID: string) =>
    activeRuns
      .all()
      .filter((r): r is typeof r & { sessionId: string } =>
        Boolean(r.attemptId === attemptID && r.promptId && r.sessionId),
      )
      .sort((a, b) => a.startedAt - b.startedAt)
      .map((r) => ({ id: `turn:${r.id}`, turnID: r.id, sessionID: r.sessionId }));

  const resolveProvider = async (
    conn?: { connectionID: string; version: number },
    fallback = "openai",
  ) => {
    if (!conn) return fallback;
    const [row] = await db
      .select({ provider: modelConnection.provider })
      .from(modelConnection)
      .where(
        and(eq(modelConnection.id, conn.connectionID), eq(modelConnection.version, conn.version)),
      );
    return row?.provider || fallback;
  };

  async function drainSessions(
    operationID: string,
    client: OpenCodeClient,
    root: string,
    sessionIDs?: readonly string[],
  ) {
    const [exists] = await db
      .select({ id: usageOperation.id })
      .from(usageOperation)
      .where(eq(usageOperation.id, operationID));
    if (!exists) return;
    const sessions = sessionIDs ?? (await listOpenCodeSessionTree(client, root));
    const perSession: UsageTotals[] = [];
    await runBounded(sessions, 4, async (sessionID, index) => {
      perSession[index] = await drainOpenCodeUsage({
        sessionID,
        log: () =>
          client.session.log(
            { sessionID, after: 0, follow: false },
            { signal: AbortSignal.timeout(5_000) },
          ),
      });
    });
    const t = zeroTotals();
    for (const part of perSession) for (const k of TOTAL_KEYS) t[k] += part?.[k] ?? 0;
    await db
      .update(usageOperation)
      .set({
        steps: expression`GREATEST(${usageOperation.steps}, ${Math.max(0, Math.trunc(t.steps))})`,
        inputTokens: expression`GREATEST(${usageOperation.inputTokens}, ${toBigInt(t.input)})`,
        outputTokens: expression`GREATEST(${usageOperation.outputTokens}, ${toBigInt(t.output)})`,
        cacheReadTokens: expression`GREATEST(${usageOperation.cacheReadTokens}, ${toBigInt(t.cacheRead)})`,
        cacheWriteTokens: expression`GREATEST(${usageOperation.cacheWriteTokens}, ${toBigInt(t.cacheWrite)})`,
      })
      .where(eq(usageOperation.id, operationID));
  }

  return {
    drain: (turnID: string, client: OpenCodeClient, root: string, sessionIDs?: readonly string[]) =>
      drainSessions(`turn:${turnID}`, client, root, sessionIDs),
    settle: (turnID: string) => settleUsage(db, `turn:${turnID}`),
    async prepare(turnID: string) {
      const run = activeRuns.get(turnID);
      if (!run) throw new Error("Usage needs an admitted Build turn");
      await upsertUsage(db, {
        id: `turn:${turnID}`,
        projectID: run.projectId,
        userID: run.userId,
        purpose: "coding",
        provider: await resolveProvider(run.modelConnection),
        model: run.modelId,
      });
    },
    preparePersonal: async (input: {
      operationID: string;
      projectID: string;
      userID: string | null;
      purpose?: "coding" | undefined;
      modelID: string;
      modelConnection?: { connectionID: string; version: number } | undefined;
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
    async settlePersonal(operationID: string, client: OpenCodeClient, root: string) {
      const [admitted] = await db
        .select({ id: usageOperation.id })
        .from(usageOperation)
        .where(and(eq(usageOperation.id, operationID), isNull(usageOperation.settledAt)));
      if (!admitted) return;
      await drainSessions(operationID, client, root).catch(() => {});
      await settleUsage(db, operationID);
    },
    async drainAttempt(attemptID: string, client: OpenCodeClient) {
      for (const op of attemptOps(attemptID)) await drainSessions(op.id, client, op.sessionID);
    },
    async markUnavailable(attemptID: string) {
      for (const op of attemptOps(attemptID)) await settleUsage(db, op.id);
    },
  };
}
