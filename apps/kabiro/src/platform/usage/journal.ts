import type { SessionLogOutput } from "@opencode/client";
import { and, asc, eq, sql as expression, isNotNull, isNull, lt } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { notifyInvalidation, SYSTEM_PROJECT_ID } from "#db/invalidation";
import { agentTurn, modelConnection, usageOperation } from "#db/schema";
import { type UsageCounters, type UsagePurpose, unknownCounters } from "#domain/usage";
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

export function createUsageJournal(database: Database) {
  const { db } = database;
  const notify = (projectId: string | null | undefined) =>
    notifyInvalidation(db, [
      { projectId: SYSTEM_PROJECT_ID, scope: "usage" },
      ...(projectId ? [{ projectId, scope: "usage" as const }] : []),
    ]);

  return {
    async upsert(
      op: UsageOperation,
      totals?: Partial<UsageTotals>,
      options?: { settle?: boolean },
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
          settledAt: options?.settle ? new Date() : null,
        })
        .onConflictDoUpdate({
          target: usageOperation.id,
          set: {
            steps: expression`GREATEST(${usageOperation.steps}, EXCLUDED.steps)`,
            inputTokens: expression`GREATEST(${usageOperation.inputTokens}, EXCLUDED.input_tokens)`,
            outputTokens: expression`GREATEST(${usageOperation.outputTokens}, EXCLUDED.output_tokens)`,
            cacheReadTokens: expression`GREATEST(${usageOperation.cacheReadTokens}, EXCLUDED.cache_read_tokens)`,
            cacheWriteTokens: expression`GREATEST(${usageOperation.cacheWriteTokens}, EXCLUDED.cache_write_tokens)`,
            ...(options?.settle
              ? {
                  settledAt: expression`COALESCE(${usageOperation.settledAt}, EXCLUDED.settled_at)`,
                }
              : {}),
          },
        })
        .returning({ projectId: usageOperation.projectId });
      if (options?.settle && row) await notify(row.projectId);
    },
    async settle(operationID: string) {
      const [row] = await db
        .update(usageOperation)
        .set({ settledAt: expression`now()` })
        .where(and(eq(usageOperation.id, operationID), isNull(usageOperation.settledAt)))
        .returning({ projectId: usageOperation.projectId });
      if (row) await notify(row.projectId);
    },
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

function parseRawCounters(cur: Record<string, unknown>, provider: string): UsageCounters {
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
  return cur ? parseRawCounters(cur, provider) : unknownCounters();
}

export function recordedModelUsage(database: Database, input: UsageOperation): ModelUsageSink {
  const journal = createUsageJournal(database);
  const seen = new Set<string>();
  let totals = zeroTotals();
  return {
    begin: () => journal.upsert(input),
    async record(value) {
      if (seen.has(value.eventID)) return;
      const next = addCounters(totals, value.counters, value.source === "unobserved" ? 0 : 1);
      await journal.upsert(input, next);
      seen.add(value.eventID);
      totals = next;
    },
    settle: () => journal.upsert(input, totals, { settle: true }),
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
      const outcome = signal.aborted ? "interrupted" : failed ? "failed" : "completed";
      if (ordinal === 0 || failed || signal.aborted)
        await sink?.record({
          eventID: "unobserved",
          source: "unobserved",
          outcome,
          counters: unknownCounters(),
          occurredAt: new Date().toISOString(),
        });
      await sink?.settle(outcome);
      finished = true;
    },
  };
}

function openCodeCounters(input: unknown): UsageCounters {
  const v = obj(input);
  const c = obj(v?.["cache"]);
  const nums = [v?.["input"], v?.["output"], v?.["reasoning"], c?.["read"], c?.["write"]].map(int);
  if (nums.some((n) => n === undefined)) return unknownCounters();
  const [inTok, outTok, reasoning, cacheRead, cacheWrite] = nums as [
    number,
    number,
    number,
    number,
    number,
  ];
  const output = outTok + reasoning;
  return inTok + output + cacheRead + cacheWrite && Number.isSafeInteger(output)
    ? { input: inTok, output, reasoning, cacheRead, cacheWrite }
    : unknownCounters();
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
    counters: openCodeCounters(event.data.tokens),
    occurredAt: new Date(event.created).toISOString(),
  };
}

export async function drainOpenCodeUsage(input: {
  sessionID: string;
  log(): AsyncIterable<SessionLogOutput>;
}): Promise<UsageTotals> {
  const { totals } = await drainOpenCodeUsageCursor({
    sessionID: input.sessionID,
    log: input.log,
    totals: zeroTotals(),
    seen: new Set<string>(),
    after: 0,
  });
  return totals;
}

async function drainOpenCodeUsageCursor(input: {
  sessionID: string;
  log(): AsyncIterable<SessionLogOutput>;
  totals: UsageTotals;
  seen: Set<string>;
  after: number;
}): Promise<{ totals: UsageTotals; after: number }> {
  let totals = input.totals;
  let after = input.after;
  for await (const event of input.log()) {
    if (event.type === "log.synced") {
      if (typeof event.seq === "number" && event.seq > after) after = event.seq;
      return { totals, after };
    }
    if (typeof event.durable?.seq === "number" && event.durable.seq > after) {
      after = event.durable.seq;
    }
    const item = openCodeUsageEntry(event, input.sessionID);
    if (!item || input.seen.has(item.eventID)) continue;
    input.seen.add(item.eventID);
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
  let frontier = [root];
  while (frontier.length > 0) {
    const levels: string[][] = Array.from({ length: frontier.length }, () => []);
    await runBounded(frontier, 4, async (parentID, index) => {
      const children: string[] = [];
      for (let cursor: string | undefined; ; ) {
        const page = await client.session.list(
          { parentID, limit: 100, ...(cursor ? { cursor } : {}) },
          { signal: AbortSignal.timeout(5_000) },
        );
        for (const child of page.data) {
          if (seen.has(child.id)) continue;
          seen.add(child.id);
          children.push(child.id);
        }
        cursor = page.cursor.next ?? undefined;
        if (!cursor) break;
      }
      levels[index] = children;
    });
    frontier = levels.flat();
    result.push(...frontier);
  }
  return result;
}

export function createRecordedOpenCodeUsage(database: ReturnType<typeof createDatabase>) {
  const { db } = database;
  const journal = createUsageJournal(database);
  const cursors = new Map<string, { after: number; totals: UsageTotals; seen: Set<string> }>();
  const clearCursors = (operationID: string) => {
    const prefix = `${operationID}:`;
    for (const key of cursors.keys()) if (key.startsWith(prefix)) cursors.delete(key);
  };
  const attemptOps = (attemptID: string) =>
    db
      .select({
        id: usageOperation.id,
        turnID: agentTurn.id,
        sessionID: expression<string>`${agentTurn.codingSessionId}`,
      })
      .from(agentTurn)
      .innerJoin(usageOperation, expression`${usageOperation.id}='turn:'||${agentTurn.id}`)
      .where(
        and(isNotNull(agentTurn.codingPromptId), eq(agentTurn.codingRuntimeAttemptId, attemptID)),
      )
      .orderBy(asc(usageOperation.createdAt));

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
      const key = `${operationID}:${sessionID}`;
      let state = cursors.get(key);
      if (!state) {
        if (cursors.size >= 512) {
          const oldest = cursors.keys().next().value;
          if (oldest !== undefined) cursors.delete(oldest);
        }
        state = { after: 0, totals: zeroTotals(), seen: new Set<string>() };
        cursors.set(key, state);
      }
      const next = await drainOpenCodeUsageCursor({
        sessionID,
        after: state.after,
        totals: state.totals,
        seen: state.seen,
        log: () =>
          client.session.log(
            { sessionID, after: state.after, follow: false },
            { signal: AbortSignal.timeout(5_000) },
          ),
      });
      state.after = next.after;
      state.totals = next.totals;
      perSession[index] = next.totals;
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
    settle: async (turnID: string) => {
      await journal.settle(`turn:${turnID}`);
      clearCursors(`turn:${turnID}`);
    },
    async prepare(turnID: string) {
      const [turn] = await db
        .select({
          projectID: agentTurn.projectId,
          createdBy: agentTurn.createdBy,
          provider: modelConnection.provider,
          model: expression<string>`${agentTurn.authority}->>'modelId'`,
        })
        .from(agentTurn)
        .leftJoin(
          modelConnection,
          expression`${modelConnection.id}=(${agentTurn.authority}->'modelConnection'->>'connectionID')::uuid
            AND ${modelConnection.version}=(${agentTurn.authority}->'modelConnection'->>'version')::bigint`,
        )
        .where(eq(agentTurn.id, turnID));
      if (!turn) throw new Error("Usage needs an admitted Build turn");
      await journal.upsert({
        id: `turn:${turnID}`,
        projectID: turn.projectID,
        userID: turn.createdBy,
        purpose: "coding",
        provider: turn.provider ?? "openai",
        model: turn.model,
      });
    },
    async preparePersonal(input: {
      operationID: string;
      projectID: string;
      userID: string | null;
      purpose?: "coding" | undefined;
      modelID: string;
      modelConnection?: { connectionID: string; version: number } | undefined;
    }) {
      const [conn] = input.modelConnection
        ? await db
            .select({ provider: modelConnection.provider })
            .from(modelConnection)
            .where(
              and(
                eq(modelConnection.id, input.modelConnection.connectionID),
                eq(modelConnection.version, input.modelConnection.version),
              ),
            )
        : [];
      await journal.upsert({
        id: input.operationID,
        projectID: input.projectID,
        userID: input.userID,
        purpose: input.purpose ?? "coding",
        provider: conn?.provider || process.env["KABIRO_MODEL_PROVIDER"]?.trim() || "openai",
        model: input.modelID,
      });
    },
    async settlePersonal(operationID: string, client: OpenCodeClient, root: string) {
      const [admitted] = await db
        .select({ id: usageOperation.id })
        .from(usageOperation)
        .where(and(eq(usageOperation.id, operationID), isNull(usageOperation.settledAt)));
      if (!admitted) return;
      await drainSessions(operationID, client, root).catch(() => {});
      await journal.settle(operationID);
    },
    async drainAttempt(attemptID: string, client: OpenCodeClient) {
      for (const op of await attemptOps(attemptID))
        await drainSessions(`turn:${op.turnID}`, client, op.sessionID);
    },
    async markUnavailable(attemptID: string) {
      for (const op of await attemptOps(attemptID)) await journal.settle(op.id);
    },
  };
}
