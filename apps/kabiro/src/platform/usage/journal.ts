import type { LLMStepResult } from "@mastra/core/stream";
import type { SessionLogOutput } from "@opencode/client";
import { and, eq, sql as expression, isNotNull, isNull, lt } from "drizzle-orm";
import { z } from "zod";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { notifyInvalidation, SYSTEM_PROJECT_ID } from "#db/invalidation";
import { usageOperation } from "#db/schema";
import {
  estimateUsage,
  type UsageCounters,
  unknownCounters,
  usageCounters,
  usagePurpose,
  usageRate,
} from "#domain/usage";
import { runBounded } from "../../shared/run-bounded";

const identity = z.string().min(1).max(400);
const nonNegSafeInt = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const operation = z.object({
  id: identity,
  projectID: z.uuid().nullable(),
  userID: z.uuid().nullable(),
  purpose: usagePurpose,
  engine: z.enum(["opencode", "mastra"]),
  provider: z.string().min(1).max(100),
  model: z.string().min(1).max(200),
  rate: usageRate.nullable(),
});
export type UsageOperation = z.infer<typeof operation>;

const entry = z.object({
  eventID: identity,
  source: z.enum(["step", "title", "compaction", "unobserved"]),
  outcome: z.enum(["completed", "failed", "interrupted", "unknown"]),
  counters: usageCounters,
  occurredAt: z.iso.datetime(),
});
export type UsageEntry = z.infer<typeof entry>;

type Database = Pick<ReturnType<typeof createDatabase>, "db"> & {
  client: ReturnType<typeof createDatabase>["client"] | DatabaseTransaction;
};

type UsageJournalState = {
  seenEvents: Map<string, Set<string>>;
  cursors: Map<string, number>;
};

const journalStates = new WeakMap<object, UsageJournalState>();

function getJournalState(database: Database): UsageJournalState {
  const key: object =
    database.client &&
    (typeof database.client === "object" || typeof database.client === "function")
      ? (database.client as object)
      : database;
  let state = journalStates.get(key);
  if (!state) {
    state = { seenEvents: new Map(), cursors: new Map() };
    journalStates.set(key, state);
  }
  return state;
}

export function createUsageJournal(database: Database) {
  const { seenEvents, cursors } = getJournalState(database);
  const cursorKey = (opID: string, sessionID: string) => `${opID}\0${sessionID}`;

  async function begin(
    input: UsageOperation,
    baselines: Array<{ sessionID: string; sequence: number }> = [],
  ) {
    const value = operation.parse(input);
    if (value.rate && (value.rate.provider !== value.provider || value.rate.model !== value.model))
      throw new Error("Usage rate must name the exact admitted model");
    for (const { sessionID, sequence } of baselines) {
      identity.parse(sessionID);
      nonNegSafeInt.parse(sequence);
      cursors.set(cursorKey(value.id, sessionID), sequence);
    }
    await database.client.begin(async (sql) => {
      const db = drizzleTransaction(sql);
      const inserted = await db
        .insert(usageOperation)
        .values({
          id: value.id,
          projectId: value.projectID,
          userId: value.userID,
          purpose: value.purpose,
          engine: value.engine,
          provider: value.provider,
          model: value.model,
          rate: value.rate,
        })
        .onConflictDoNothing()
        .returning({ id: usageOperation.id });
      if (inserted.length) return;
      const [row] = await db
        .select({
          projectID: usageOperation.projectId,
          userID: usageOperation.userId,
          purpose: usageOperation.purpose,
          engine: usageOperation.engine,
          provider: usageOperation.provider,
          model: usageOperation.model,
        })
        .from(usageOperation)
        .where(eq(usageOperation.id, value.id));
      if (
        !row ||
        (["projectID", "userID", "purpose", "engine", "provider", "model"] as const).some(
          (k) => row[k] !== value[k],
        )
      )
        throw new Error("Usage operation replay changed attribution");
    });
  }

  async function record(
    operationID: string,
    input: UsageEntry,
    cursor?: { sessionID: string; sequence: number },
  ) {
    const value = entry.parse(input);
    if (cursor) {
      identity.parse(cursor.sessionID);
      nonNegSafeInt.parse(cursor.sequence);
    }
    let seen = seenEvents.get(operationID);
    if (!seen) {
      seen = new Set();
      seenEvents.set(operationID, seen);
    }
    if (seen.has(value.eventID)) return;
    seen.add(value.eventID);

    try {
      const [existing] = await database.db
        .select({ rate: usageOperation.rate, settledAt: usageOperation.settledAt })
        .from(usageOperation)
        .where(eq(usageOperation.id, operationID))
        .limit(1);
      if (!existing) throw new Error("Usage must be admitted before observation");
      if (existing.settledAt !== null && value.source !== "unobserved" && !cursor) {
        seen.delete(value.eventID);
        return;
      }

      const rate = existing.rate ? usageRate.parse(existing.rate) : null;
      const estimate = estimateUsage(value.counters, rate);
      const stepDelta = value.source === "unobserved" ? 0 : 1;
      const isUnknown = estimate.nanoUSD === null;

      await database.db
        .update(usageOperation)
        .set({
          steps: expression`${usageOperation.steps} + ${stepDelta}`,
          inputTokens: expression`${usageOperation.inputTokens} + ${String(value.counters.input ?? 0)}::bigint`,
          outputTokens: expression`${usageOperation.outputTokens} + ${String(value.counters.output ?? 0)}::bigint`,
          cacheReadTokens: expression`${usageOperation.cacheReadTokens} + ${String(value.counters.cacheRead ?? 0)}::bigint`,
          cacheWriteTokens: expression`${usageOperation.cacheWriteTokens} + ${String(value.counters.cacheWrite ?? 0)}::bigint`,
          knownNanoUsd: expression`${usageOperation.knownNanoUsd} + ${estimate.knownNanoUSD}::bigint`,
          hasUnknown: expression`${usageOperation.hasUnknown} OR ${isUnknown}`,
        })
        .where(eq(usageOperation.id, operationID));
    } catch (cause) {
      seen.delete(value.eventID);
      throw cause;
    }

    if (cursor) {
      const key = cursorKey(operationID, cursor.sessionID);
      cursors.set(key, Math.max(cursors.get(key) ?? 0, cursor.sequence));
    }
  }

  async function closeOperation(
    operationID: string,
    outcome: UsageEntry["outcome"],
    unknown = false,
  ) {
    seenEvents.delete(operationID);
    const cursorPrefix = `${operationID}\0`;
    for (const key of cursors.keys()) {
      if (key.startsWith(cursorPrefix)) cursors.delete(key);
    }
    const rows = await database.db
      .update(usageOperation)
      .set({
        ...(unknown ? { hasUnknown: true } : {}),
        outcome,
        settledAt: expression`now()`,
      })
      .where(and(eq(usageOperation.id, operationID), isNull(usageOperation.settledAt)))
      .returning({ projectId: usageOperation.projectId });
    if (!rows.length) return;
    const events = [{ projectId: SYSTEM_PROJECT_ID, scope: "usage" as const }];
    if (rows[0]?.projectId) events.push({ projectId: rows[0].projectId, scope: "usage" as const });
    await notifyInvalidation(database.db, events);
  }

  return {
    begin,
    record,
    settle: (operationID: string, outcome: UsageEntry["outcome"]) =>
      closeOperation(operationID, outcome),
    abandon: (operationID: string) => closeOperation(operationID, "unknown", true),
    async advance(operationID: string, sessionID: string, sequence: number) {
      identity.parse(sessionID);
      nonNegSafeInt.parse(sequence);
      const key = cursorKey(operationID, sessionID);
      cursors.set(key, Math.max(cursors.get(key) ?? 0, sequence));
    },
    async cursor(operationID: string, sessionID: string) {
      return cursors.get(cursorKey(operationID, sessionID)) ?? 0;
    },
    async prune(now = new Date()): Promise<boolean> {
      const cutoff = expression`${now.toISOString()}::timestamptz - interval '13 months'`;
      const deleted = await database.db
        .delete(usageOperation)
        .where(and(isNotNull(usageOperation.settledAt), lt(usageOperation.createdAt, cutoff)))
        .returning({ id: usageOperation.id });
      return deleted.length > 0;
    },
  };
}

const optCount = nonNegSafeInt.optional();
const rawInput = z.object({ raw: z.unknown().optional() }).loose();
const chatSchema = z.object({
  prompt_tokens: optCount,
  completion_tokens: optCount,
  prompt_tokens_details: z
    .object({ cached_tokens: optCount, cache_write_tokens: optCount })
    .optional(),
  completion_tokens_details: z.object({ reasoning_tokens: optCount }).optional(),
  prompt_cache_hit_tokens: optCount,
  prompt_cache_miss_tokens: optCount,
});
const messagesSchema = z.object({
  input_tokens: optCount,
  output_tokens: optCount,
  cache_read_input_tokens: optCount,
  cache_creation_input_tokens: optCount,
  output_tokens_details: z
    .object({ thinking_tokens: optCount, reasoning_tokens: optCount })
    .optional(),
  input_tokens_details: z.object({ cached_tokens: optCount }).optional(),
});

function mastraCounters(usage: unknown, provider: string): UsageCounters {
  let raw = usage;
  for (let i = 0; i < 3; i++) {
    const w = rawInput.safeParse(raw);
    if (!w.success || w.data.raw === undefined) break;
    raw = w.data.raw;
  }
  const msg = messagesSchema.safeParse(raw);
  if (provider === "anthropic" && msg.success && "input_tokens" in msg.data) {
    const d = msg.data;
    return usageCounters.parse({
      input: d.input_tokens ?? null,
      output: d.output_tokens ?? null,
      cacheRead: d.cache_read_input_tokens ?? null,
      cacheWrite: d.cache_creation_input_tokens ?? null,
      reasoning: d.output_tokens_details?.thinking_tokens ?? null,
    });
  }
  const c = chatSchema.safeParse(raw).data;
  const r = msg.success ? msg.data : undefined;
  const read =
    c?.prompt_tokens_details?.cached_tokens ??
    c?.prompt_cache_hit_tokens ??
    r?.input_tokens_details?.cached_tokens;
  const write = c?.prompt_tokens_details?.cache_write_tokens ?? 0;
  const total = c?.prompt_tokens ?? r?.input_tokens;
  return usageCounters.parse({
    input:
      c?.prompt_cache_miss_tokens ??
      (total !== undefined && read !== undefined && total >= read + write
        ? total - read - write
        : null),
    output: c?.completion_tokens ?? r?.output_tokens ?? null,
    cacheRead: read ?? null,
    cacheWrite: write,
    reasoning:
      c?.completion_tokens_details?.reasoning_tokens ??
      r?.output_tokens_details?.reasoning_tokens ??
      null,
  });
}

export type MastraUsageSink = {
  begin(): Promise<void>;
  record(entry: UsageEntry): Promise<void>;
  settle(outcome: UsageEntry["outcome"]): Promise<void>;
};

export function createMastraUsage(
  sink: MastraUsageSink | undefined,
  provider: string,
  signal: AbortSignal,
) {
  let ordinal = 0;
  let started = false;
  let finished = false;
  return {
    async begin() {
      await sink?.begin();
      started = true;
    },
    async onStepFinish(step: Pick<LLMStepResult, "usage" | "finishReason">) {
      if (!started) throw new Error("Model usage must be admitted before inference");
      await sink?.record({
        eventID: `step:${++ordinal}`,
        source: "step",
        outcome: step.finishReason === "error" ? "failed" : "completed",
        counters: mastraCounters(step.usage, provider),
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

const nativeDirectory = z.string().trim().min(1).max(1_024);
const tokensSchema = z.object({
  input: nonNegSafeInt,
  output: nonNegSafeInt,
  reasoning: nonNegSafeInt,
  cache: z.object({ read: nonNegSafeInt, write: nonNegSafeInt }),
});

const codingAllowanceDenial =
  "Kabiro Coding allowance paused subsequent inference. Existing code is retained; resume explicitly after reset or an allowance increase.";

function openCodeCounters(input: unknown): UsageCounters {
  const parsed = tokensSchema.safeParse(input);
  if (!parsed.success) return unknownCounters();
  const v = parsed.data;
  const output = v.output + v.reasoning;
  if (!(v.input + output + v.cache.read + v.cache.write) || !Number.isSafeInteger(output))
    return unknownCounters();
  return {
    input: v.input,
    output,
    reasoning: v.reasoning,
    cacheRead: v.cache.read,
    cacheWrite: v.cache.write,
  };
}

export function openCodeUsageEntry(event: SessionLogOutput, sessionID: string): UsageEntry | null {
  if (
    event.type === "log.synced" ||
    event.data.sessionID !== sessionID ||
    event.durable.aggregateID !== sessionID ||
    (event.type === "session.step.failed" &&
      event.data.error.status === 403 &&
      event.data.error.message.includes(codingAllowanceDenial)) ||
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
  after: number;
  log(after: number): AsyncIterable<SessionLogOutput>;
  record(entry: UsageEntry, sequence: number): Promise<void>;
  advance(sequence: number): Promise<void>;
}) {
  let sequence = input.after;
  for await (const event of input.log(input.after)) {
    if (event.type === "log.synced") {
      if (event.aggregateID !== input.sessionID)
        throw new Error("Usage log returned another Session");
      if (event.seq !== undefined) sequence = Math.max(sequence, event.seq);
      await input.advance(sequence);
      return sequence;
    }
    if (event.durable.aggregateID !== input.sessionID || event.data.sessionID !== input.sessionID)
      throw new Error("Usage event returned another Session");
    if (event.durable.seq <= sequence) continue;
    const item = openCodeUsageEntry(event, input.sessionID);
    if (item) await input.record(item, event.durable.seq);
    sequence = event.durable.seq;
  }
  throw new Error("Usage log ended before its replay watermark");
}

type SessionTreeClient = {
  session: {
    get(
      input: { sessionID: string },
      options?: { signal?: AbortSignal },
    ): Promise<{ id: string; location: { directory: string } }>;
    list(
      input: { parentID?: string; limit?: number; cursor?: string },
      options?: { signal?: AbortSignal },
    ): Promise<{
      data: ReadonlyArray<{ id: string; parentID?: string; location: { directory: string } }>;
      cursor: { next?: string | null };
    }>;
  };
};

const SESSION_TREE_CONCURRENCY = 4;

async function collectSessionChildren(
  client: SessionTreeClient,
  parentID: string,
  seen: Set<string>,
  resolveDir: () => Promise<string>,
): Promise<string[]> {
  let cursor: string | undefined;
  const cursors = new Set<string>();
  const children: string[] = [];
  do {
    const page = await client.session.list(
      { parentID, limit: 100, ...(cursor ? { cursor } : {}) },
      { signal: AbortSignal.timeout(5_000) },
    );
    for (const child of page.data) {
      if (child.parentID !== parentID || child.location.directory !== (await resolveDir()))
        throw new Error("OpenCode child Session has inconsistent ancestry");
      if (!seen.has(child.id)) {
        seen.add(child.id);
        if (seen.size > 1_000)
          throw new Error("OpenCode Session tree exceeds its observation bound");
        children.push(child.id);
      }
    }
    cursor = page.cursor.next ?? undefined;
    if (cursor) {
      if (cursors.has(cursor)) throw new Error("OpenCode repeated a Session cursor");
      cursors.add(cursor);
    }
    if (seen.size > 1_000) throw new Error("OpenCode Session tree exceeds its observation bound");
  } while (cursor);
  return children;
}

export async function listOpenCodeSessionTree(
  client: SessionTreeClient,
  root: string,
  rootDirectory?: string,
) {
  let directoryPromise = rootDirectory ? Promise.resolve(rootDirectory) : undefined;
  const result = [root];
  const seen = new Set(result);
  const resolveDir = () => {
    if (!directoryPromise) {
      directoryPromise = client.session
        .get({ sessionID: root }, { signal: AbortSignal.timeout(5_000) })
        .then((info) => {
          if (info.id !== root) throw new Error("OpenCode root Session has inconsistent ancestry");
          return nativeDirectory.parse(info.location.directory);
        });
    }
    return directoryPromise;
  };
  let frontier = [root];
  while (frontier.length > 0) {
    const levelChildren: string[][] = Array.from({ length: frontier.length }, () => []);
    await runBounded(frontier, SESSION_TREE_CONCURRENCY, async (parentID, index) => {
      levelChildren[index] = await collectSessionChildren(client, parentID, seen, resolveDir);
    });
    frontier = levelChildren.flat();
    result.push(...frontier);
  }
  return result;
}
