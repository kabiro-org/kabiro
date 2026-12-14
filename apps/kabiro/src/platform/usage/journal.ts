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

function parseCursor(sessionID: string, sequence: number) {
  identity.parse(sessionID);
  nonNegSafeInt.parse(sequence);
}

type LockedUsageRow = {
  rate: UsageOperation["rate"];
  settledAt: Date | null;
  replayCursors: Record<string, { sequence: number; startSequence: number }>;
  activeEventIds: Record<string, string>;
};

function shouldApplyUsageEntry(
  row: LockedUsageRow,
  value: Pick<UsageEntry, "eventID" | "source">,
  cursor?: { sessionID: string; sequence: number },
): boolean {
  if (row.settledAt === null) {
    return !Object.hasOwn(row.activeEventIds, value.eventID);
  }
  if (!cursor) return value.source === "unobserved";
  const prevSeq = Number(row.replayCursors?.[cursor.sessionID]?.sequence ?? 0);
  return cursor.sequence > prevSeq;
}

export function createUsageJournal(database: Database) {
  async function advanceIn(
    db: Pick<Database["db"], "update">,
    operationID: string,
    sessionID: string,
    sequence: number,
  ) {
    await db
      .update(usageOperation)
      .set({
        replayCursors: expression`jsonb_set(
          ${usageOperation.replayCursors},
          ARRAY[${sessionID}]::text[],
          jsonb_build_object(
            'sequence', GREATEST(COALESCE((${usageOperation.replayCursors}->${sessionID}->>'sequence')::bigint, 0), ${sequence}::bigint),
            'startSequence', COALESCE((${usageOperation.replayCursors}->${sessionID}->>'startSequence')::bigint, 0)
          ),
          true
        )`,
      })
      .where(eq(usageOperation.id, operationID));
  }

  async function begin(
    input: UsageOperation,
    baselines: Array<{ sessionID: string; sequence: number }> = [],
  ) {
    const value = operation.parse(input);
    if (value.rate && (value.rate.provider !== value.provider || value.rate.model !== value.model))
      throw new Error("Usage rate must name the exact admitted model");
    const replayCursors: Record<string, { sequence: number; startSequence: number }> = {};
    for (const { sessionID, sequence } of baselines) {
      parseCursor(sessionID, sequence);
      replayCursors[sessionID] = { sequence, startSequence: sequence };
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
          replayCursors,
        })
        .onConflictDoNothing()
        .returning({ id: usageOperation.id });
      if (inserted.length) return;
      // Existing operations retain their original rate even if the catalogue has refreshed.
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
          (key) => row[key] !== value[key],
        )
      )
        throw new Error("Usage operation replay changed attribution");
    });
  }

  async function applyUsageDeltaIn(
    db: Pick<Database["db"], "update">,
    operationID: string,
    row: LockedUsageRow,
    value: UsageEntry,
  ) {
    const estimate = estimateUsage(value.counters, row.rate ? usageRate.parse(row.rate) : null);
    const stepDelta = value.source === "unobserved" ? 0 : 1;
    const inputDelta = String(value.counters.input ?? 0);
    const outputDelta = String(value.counters.output ?? 0);
    const cacheReadDelta = String(value.counters.cacheRead ?? 0);
    const cacheWriteDelta = String(value.counters.cacheWrite ?? 0);
    const entryUnknown = estimate.nanoUSD === null;
    await db
      .update(usageOperation)
      .set({
        steps: expression`${usageOperation.steps} + ${stepDelta}`,
        inputTokens: expression`${usageOperation.inputTokens} + ${inputDelta}::bigint`,
        outputTokens: expression`${usageOperation.outputTokens} + ${outputDelta}::bigint`,
        cacheReadTokens: expression`${usageOperation.cacheReadTokens} + ${cacheReadDelta}::bigint`,
        cacheWriteTokens: expression`${usageOperation.cacheWriteTokens} + ${cacheWriteDelta}::bigint`,
        knownNanoUsd: expression`${usageOperation.knownNanoUsd} + ${estimate.knownNanoUSD}::bigint`,
        hasUnknown: expression`${usageOperation.hasUnknown} OR ${entryUnknown}`,
        ...(row.settledAt === null
          ? {
              activeEventIds: expression`jsonb_set(${usageOperation.activeEventIds}, ARRAY[${value.eventID}]::text[], to_jsonb('1'::text), true)`,
            }
          : {}),
      })
      .where(eq(usageOperation.id, operationID));
  }

  async function record(
    operationID: string,
    input: UsageEntry,
    cursor?: { sessionID: string; sequence: number },
  ) {
    const value = entry.parse(input);
    if (cursor) parseCursor(cursor.sessionID, cursor.sequence);
    await database.client.begin(async (sql) => {
      const db = drizzleTransaction(sql);
      const [row] = await db
        .select({
          rate: usageOperation.rate,
          settledAt: usageOperation.settledAt,
          replayCursors: usageOperation.replayCursors,
          activeEventIds: usageOperation.activeEventIds,
        })
        .from(usageOperation)
        .where(eq(usageOperation.id, operationID))
        .for("update");
      if (!row) throw new Error("Usage must be admitted before observation");
      if (shouldApplyUsageEntry(row, value, cursor)) {
        await applyUsageDeltaIn(db, operationID, row, value);
      }
      if (cursor) await advanceIn(db, operationID, cursor.sessionID, cursor.sequence);
    });
  }

  async function emitUsageInvalidation(projectId: string | null | undefined) {
    const events = [{ projectId: SYSTEM_PROJECT_ID, scope: "usage" as const }];
    if (projectId) events.push({ projectId, scope: "usage" as const });
    await notifyInvalidation(database.db, events);
  }

  async function settle(operationID: string, outcome: UsageEntry["outcome"]) {
    const settled = await database.db
      .update(usageOperation)
      .set({
        outcome,
        settledAt: expression`now()`,
        activeEventIds: {},
        replayCursors: expression`CASE WHEN ${usageOperation.engine} = 'opencode' THEN ${usageOperation.replayCursors} ELSE '{}'::jsonb END`,
      })
      .where(and(eq(usageOperation.id, operationID), isNull(usageOperation.settledAt)))
      .returning({ projectId: usageOperation.projectId });
    if (settled.length > 0) await emitUsageInvalidation(settled[0]?.projectId);
  }

  return {
    begin,
    record,
    settle,
    async abandon(operationID: string) {
      const abandoned = await database.db
        .update(usageOperation)
        .set({
          hasUnknown: true,
          outcome: "unknown",
          settledAt: expression`now()`,
          activeEventIds: {},
          replayCursors: expression`CASE WHEN ${usageOperation.engine} = 'opencode' THEN ${usageOperation.replayCursors} ELSE '{}'::jsonb END`,
        })
        .where(and(eq(usageOperation.id, operationID), isNull(usageOperation.settledAt)))
        .returning({ projectId: usageOperation.projectId });
      if (abandoned.length > 0) await emitUsageInvalidation(abandoned[0]?.projectId);
    },
    async advance(operationID: string, sessionID: string, sequence: number) {
      parseCursor(sessionID, sequence);
      await advanceIn(database.db, operationID, sessionID, sequence);
    },
    async cursor(operationID: string, sessionID: string) {
      const [row] = await database.db
        .select({ replayCursors: usageOperation.replayCursors })
        .from(usageOperation)
        .where(eq(usageOperation.id, operationID));
      return Number(row?.replayCursors?.[sessionID]?.sequence ?? 0);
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

export function mastraCounters(usage: unknown, provider: string): UsageCounters {
  // Only provider-native counters establish presence. SDK normalization supplies missing zeros.
  let raw = usage;
  for (let depth = 0; depth < 3; depth++) {
    const wrapper = rawInput.safeParse(raw);
    if (!wrapper.success || wrapper.data.raw === undefined) break;
    raw = wrapper.data.raw;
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
  // Native OpenAI/DeepSeek do not charge cache writes. Absent cache reads are still unknown.
  const write = c?.prompt_tokens_details?.cache_write_tokens ?? 0;
  const total = c?.prompt_tokens ?? r?.input_tokens;
  const nonCached =
    c?.prompt_cache_miss_tokens ??
    (total !== undefined && read !== undefined && total >= read + write
      ? total - read - write
      : null);
  return usageCounters.parse({
    input: nonCached,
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
      // Errors can happen after a paid step or before a provider reports usage. Preserve the gap.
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

export const codingAllowanceDenial =
  "Kabiro Coding allowance paused subsequent inference. Existing code is retained; resume explicitly after reset or an allowance increase.";

function openCodeCounters(input: unknown): UsageCounters {
  const parsed = tokensSchema.safeParse(input);
  if (!parsed.success) return unknownCounters();
  const v = parsed.data;
  // OpenCode maps unreported fields to zero. An entirely zero object proves no counters.
  if (!(v.input + v.output + v.reasoning + v.cache.read + v.cache.write)) return unknownCounters();
  const output = v.output + v.reasoning;
  if (!Number.isSafeInteger(output)) return unknownCounters();
  // OpenCode's output is visible-only; Kabiro's billing output includes reasoning exactly once.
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
    event.durable.aggregateID !== sessionID
  )
    return null;
  if (
    event.type === "session.step.failed" &&
    event.data.error.status === 403 &&
    event.data.error.message.includes(codingAllowanceDenial)
  )
    return null;
  if (
    event.type !== "session.step.ended" &&
    event.type !== "session.step.failed" &&
    event.type !== "session.usage.recorded"
  )
    return null;
  return {
    eventID: event.id,
    // Standalone native generation is inference, billed in Kabiro's step bucket.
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

// Replay is additive only for native consumption events from this exact Session after admission.
// Compaction messages, cumulative Session usage and forked historical messages are never added.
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

async function collectSessionChildren(
  client: SessionTreeClient,
  parentID: string,
  seen: Set<string>,
  result: string[],
  resolveDirectory: () => Promise<string>,
) {
  let cursor: string | undefined;
  const cursors = new Set<string>();
  do {
    const page = await client.session.list(
      { parentID, limit: 100, ...(cursor ? { cursor } : {}) },
      { signal: AbortSignal.timeout(5_000) },
    );
    for (const child of page.data) {
      if (child.parentID !== parentID || child.location.directory !== (await resolveDirectory()))
        throw new Error("OpenCode child Session has inconsistent ancestry");
      if (!seen.has(child.id)) {
        seen.add(child.id);
        result.push(child.id);
      }
    }
    cursor = page.cursor.next ?? undefined;
    if (cursor) {
      if (cursors.has(cursor)) throw new Error("OpenCode repeated a Session cursor");
      cursors.add(cursor);
    }
    if (seen.size > 1_000) throw new Error("OpenCode Session tree exceeds its observation bound");
  } while (cursor);
}

// Child Sessions and native shell commands may outlive the primary agent loop.
// The same ancestry check owns lifecycle confirmation and usage attribution.
export async function listOpenCodeSessionTree(
  client: SessionTreeClient,
  root: string,
  rootDirectory?: string,
) {
  let directory = rootDirectory;
  const result = [root];
  const seen = new Set(result);
  const resolveDirectory = async () => {
    if (directory) return directory;
    const info = await client.session.get(
      { sessionID: root },
      { signal: AbortSignal.timeout(5_000) },
    );
    if (info.id !== root) throw new Error("OpenCode root Session has inconsistent ancestry");
    directory = nativeDirectory.parse(info.location.directory);
    return directory;
  };
  for (let index = 0; index < result.length; index++) {
    const parentID = result[index];
    if (parentID) await collectSessionChildren(client, parentID, seen, result, resolveDirectory);
  }
  return result;
}
