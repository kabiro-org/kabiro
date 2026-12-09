import type { LLMStepResult } from "@mastra/core/stream";
import type { SessionLogOutput } from "@opencode/client";
import { and, eq, exists, sql as expression, isNotNull, isNull, lt, notExists } from "drizzle-orm";
import { z } from "zod";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { usageEntry, usageOperation } from "#db/schema";
import {
  estimateUsage,
  type UsageCounters,
  unknownCounters,
  usageCounters,
  usagePurpose,
  usageRate,
} from "#domain/usage";
import { lockUsageIn } from "./policy";

const identity = z.string().min(1).max(400);
const sequenceNumber = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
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
            'sequence',
            GREATEST(COALESCE((${usageOperation.replayCursors}->${sessionID}->>'sequence')::bigint, 0), ${sequence}::bigint),
            'startSequence',
            COALESCE((${usageOperation.replayCursors}->${sessionID}->>'startSequence')::bigint, 0)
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
    for (const baseline of baselines) {
      identity.parse(baseline.sessionID);
      sequenceNumber.parse(baseline.sequence);
      replayCursors[baseline.sessionID] = {
        sequence: baseline.sequence,
        startSequence: baseline.sequence,
      };
    }
    await database.client.begin(async (sql) => {
      const db = drizzleTransaction(sql);
      await db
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
        .onConflictDoNothing();
      const [row] = await db
        .select({
          projectId: usageOperation.projectId,
          userId: usageOperation.userId,
          purpose: usageOperation.purpose,
          engine: usageOperation.engine,
          provider: usageOperation.provider,
          model: usageOperation.model,
        })
        .from(usageOperation)
        .where(eq(usageOperation.id, value.id));
      if (
        !row ||
        row.projectId !== value.projectID ||
        row.userId !== value.userID ||
        row.purpose !== value.purpose ||
        row.engine !== value.engine ||
        row.provider !== value.provider ||
        row.model !== value.model
      )
        throw new Error("Usage operation replay changed attribution");
      // Existing operations retain their original rate even if the catalogue has refreshed.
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
      sequenceNumber.parse(cursor.sequence);
    }
    await database.client.begin(async (sql) => {
      await lockUsageIn(sql);
      const db = drizzleTransaction(sql);
      const [row] = await db
        .select({ rate: usageOperation.rate })
        .from(usageOperation)
        .where(eq(usageOperation.id, operationID))
        .for("update");
      if (!row) throw new Error("Usage must be admitted before observation");
      const estimate = estimateUsage(value.counters, row.rate ? usageRate.parse(row.rate) : null);
      await db
        .insert(usageEntry)
        .values({
          operationId: operationID,
          eventId: value.eventID,
          source: value.source,
          outcome: value.outcome,
          counters: value.counters,
          nanoUsd: estimate.nanoUSD === null ? null : BigInt(estimate.nanoUSD),
          knownNanoUsd: BigInt(estimate.knownNanoUSD),
          occurredAt: expression`${value.occurredAt}::timestamptz`,
        })
        .onConflictDoNothing();
      const [existing] = await db
        .select({
          source: usageEntry.source,
          outcome: usageEntry.outcome,
          counters: usageEntry.counters,
          occurredAt: usageEntry.occurredAt,
        })
        .from(usageEntry)
        .where(and(eq(usageEntry.operationId, operationID), eq(usageEntry.eventId, value.eventID)));
      if (
        !existing ||
        existing.source !== value.source ||
        existing.outcome !== value.outcome ||
        JSON.stringify(usageCounters.parse(existing.counters)) !== JSON.stringify(value.counters) ||
        existing.occurredAt.getTime() !== Date.parse(value.occurredAt)
      )
        throw new Error("Usage event replay changed observation");
      if (cursor) await advanceIn(db, operationID, cursor.sessionID, cursor.sequence);
    });
  }
  return {
    begin,
    record,
    async settle(operationID: string, outcome: UsageEntry["outcome"]) {
      await database.db
        .update(usageOperation)
        .set({ outcome, settledAt: expression`now()` })
        .where(and(eq(usageOperation.id, operationID), isNull(usageOperation.settledAt)));
    },
    async abandon(operationID: string) {
      const [operation] = await database.db
        .select({ createdAt: usageOperation.createdAt })
        .from(usageOperation)
        .where(and(eq(usageOperation.id, operationID), isNull(usageOperation.settledAt)));
      if (!operation) return;
      await record(operationID, {
        eventID: "recovery:unobserved",
        source: "unobserved",
        outcome: "unknown",
        counters: unknownCounters(),
        occurredAt: operation.createdAt.toISOString(),
      });
      await this.settle(operationID, "unknown");
    },
    async advance(operationID: string, sessionID: string, sequence: number) {
      identity.parse(sessionID);
      sequenceNumber.parse(sequence);
      await advanceIn(database.db, operationID, sessionID, sequence);
    },
    async cursor(operationID: string, sessionID: string) {
      const [row] = await database.db
        .select({ replayCursors: usageOperation.replayCursors })
        .from(usageOperation)
        .where(eq(usageOperation.id, operationID));
      const entry = row?.replayCursors?.[sessionID];
      return entry ? Number(entry.sequence) : 0;
    },
    async prune(now = new Date()) {
      // PostgreSQL calendar subtraction avoids an approximate 365-day retention window.
      return database.client.begin(async (sql) => {
        await lockUsageIn(sql);
        const db = drizzleTransaction(sql);
        const cutoff = expression`${now.toISOString()}::timestamptz - interval '12 months'`;
        const removed = await db
          .delete(usageOperation)
          .where(
            and(
              isNotNull(usageOperation.settledAt),
              lt(usageOperation.createdAt, cutoff),
              notExists(
                db
                  .select({ eventId: usageEntry.eventId })
                  .from(usageEntry)
                  .where(
                    and(
                      eq(usageEntry.operationId, usageOperation.id),
                      expression`${usageEntry.occurredAt} >= ${cutoff}`,
                    ),
                  ),
              ),
            ),
          )
          .returning({ id: usageOperation.id });
        await db.delete(usageEntry).where(
          and(
            lt(usageEntry.occurredAt, cutoff),
            exists(
              db
                .select({ id: usageOperation.id })
                .from(usageOperation)
                .where(
                  and(
                    eq(usageOperation.id, usageEntry.operationId),
                    isNotNull(usageOperation.settledAt),
                  ),
                ),
            ),
          ),
        );
        return removed;
      });
    },
  };
}

const mastraCount = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional();
const rawInput = z.object({ raw: z.unknown().optional() }).loose();
const chat = z.object({
  prompt_tokens: mastraCount,
  completion_tokens: mastraCount,
  prompt_tokens_details: z
    .object({ cached_tokens: mastraCount, cache_write_tokens: mastraCount })
    .optional(),
  completion_tokens_details: z.object({ reasoning_tokens: mastraCount }).optional(),
  prompt_cache_hit_tokens: mastraCount,
  prompt_cache_miss_tokens: mastraCount,
});
const messages = z.object({
  input_tokens: mastraCount,
  output_tokens: mastraCount,
  cache_read_input_tokens: mastraCount,
  cache_creation_input_tokens: mastraCount,
  output_tokens_details: z
    .object({ thinking_tokens: mastraCount, reasoning_tokens: mastraCount })
    .optional(),
  input_tokens_details: z.object({ cached_tokens: mastraCount }).optional(),
});

function unwrapRawUsage(usage: unknown): unknown {
  let raw = usage;
  for (let depth = 0; depth < 3; depth++) {
    const wrapper = rawInput.safeParse(raw);
    if (!wrapper.success || wrapper.data.raw === undefined) break;
    raw = wrapper.data.raw;
  }
  return raw;
}

function parseAnthropicCounters(raw: unknown): UsageCounters | null {
  const parsed = messages.safeParse(raw);
  if (!parsed.success || !("input_tokens" in parsed.data)) return null;
  const result = parsed.data;
  return usageCounters.parse({
    input: result.input_tokens ?? null,
    output: result.output_tokens ?? null,
    cacheRead: result.cache_read_input_tokens ?? null,
    cacheWrite: result.cache_creation_input_tokens ?? null,
    reasoning: result.output_tokens_details?.thinking_tokens ?? null,
  });
}

function parseChatOrResponseCounters(raw: unknown): UsageCounters {
  const parsedChat = chat.safeParse(raw);
  const parsedResponse = messages.safeParse(raw);
  const chatData = parsedChat.success ? parsedChat.data : undefined;
  const response = parsedResponse.success ? parsedResponse.data : undefined;
  const cached =
    chatData?.prompt_tokens_details?.cached_tokens ?? chatData?.prompt_cache_hit_tokens;
  const read = cached ?? response?.input_tokens_details?.cached_tokens;
  // Native OpenAI/DeepSeek do not charge cache writes. Absent cache reads are still unknown.
  const write = chatData?.prompt_tokens_details?.cache_write_tokens ?? 0;
  const total = chatData?.prompt_tokens ?? response?.input_tokens;
  const fresh = chatData?.prompt_cache_miss_tokens;
  const nonCached =
    fresh ??
    (total !== undefined && read !== undefined && total >= read + write
      ? total - read - write
      : null);
  return usageCounters.parse({
    input: nonCached,
    output: chatData?.completion_tokens ?? response?.output_tokens ?? null,
    cacheRead: read ?? null,
    cacheWrite: write,
    reasoning:
      chatData?.completion_tokens_details?.reasoning_tokens ??
      response?.output_tokens_details?.reasoning_tokens ??
      null,
  });
}

export function mastraCounters(usage: unknown, provider: string): UsageCounters {
  // Only provider-native counters establish presence. SDK normalization supplies missing zeros.
  const raw = unwrapRawUsage(usage);
  if (provider === "anthropic") {
    const anthropic = parseAnthropicCounters(raw);
    if (anthropic) return anthropic;
  }
  return parseChatOrResponseCounters(raw);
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
      const outcome = step.finishReason === "error" ? "failed" : "completed";
      await sink?.record({
        eventID: `step:${++ordinal}`,
        source: "step",
        outcome,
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

const openCodeCount = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const nativeDirectory = z.string().trim().min(1).max(1_024);
const tokens = z.object({
  input: openCodeCount,
  output: openCodeCount,
  reasoning: openCodeCount,
  cache: z.object({ read: openCodeCount, write: openCodeCount }),
});

export const codingAllowanceDenial =
  "Kabiro Coding allowance paused subsequent inference. Existing code is retained; resume explicitly after reset or an allowance increase.";

function openCodeCounters(input: unknown): UsageCounters {
  const parsed = tokens.safeParse(input);
  if (!parsed.success) return unknownCounters();
  const value = parsed.data;
  // OpenCode maps unreported fields to zero. An entirely zero object proves no counters.
  if (!(value.input + value.output + value.reasoning + value.cache.read + value.cache.write))
    return unknownCounters();
  const output = value.output + value.reasoning;
  if (!Number.isSafeInteger(output)) return unknownCounters();
  // OpenCode's output is visible-only; Kabiro's billing output includes reasoning exactly once.
  return {
    input: value.input,
    output,
    reasoning: value.reasoning,
    cacheRead: value.cache.read,
    cacheWrite: value.cache.write,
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
    const entry = openCodeUsageEntry(event, input.sessionID);
    if (entry) await input.record(entry, event.durable.seq);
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

type SessionTreeState = {
  directory: string | undefined;
  seen: Set<string>;
  result: string[];
};

async function resolveRootDirectory(
  client: SessionTreeClient,
  root: string,
  current: string | undefined,
) {
  if (current) return current;
  const session = await client.session.get(
    { sessionID: root },
    { signal: AbortSignal.timeout(5_000) },
  );
  if (session.id !== root) throw new Error("OpenCode root Session has inconsistent ancestry");
  return nativeDirectory.parse(session.location.directory);
}

async function collectParentChildren(
  client: SessionTreeClient,
  root: string,
  parentID: string,
  state: SessionTreeState,
): Promise<void> {
  let cursor: string | undefined;
  const cursors = new Set<string>();
  do {
    const page = await client.session.list(
      { parentID, limit: 100, ...(cursor ? { cursor } : {}) },
      { signal: AbortSignal.timeout(5_000) },
    );
    for (const child of page.data) {
      state.directory = await resolveRootDirectory(client, root, state.directory);
      if (child.parentID !== parentID || child.location.directory !== state.directory)
        throw new Error("OpenCode child Session has inconsistent ancestry");
      if (!state.seen.has(child.id)) {
        state.seen.add(child.id);
        state.result.push(child.id);
      }
    }
    cursor = page.cursor.next ?? undefined;
    if (cursor) {
      if (cursors.has(cursor)) throw new Error("OpenCode repeated a Session cursor");
      cursors.add(cursor);
    }
    if (state.seen.size > 1_000)
      throw new Error("OpenCode Session tree exceeds its observation bound");
  } while (cursor);
}

// Child Sessions and native shell commands may outlive the primary agent loop.
// The same ancestry check owns lifecycle confirmation and usage attribution.
export async function listOpenCodeSessionTree(
  client: SessionTreeClient,
  root: string,
  rootDirectory?: string,
) {
  const result = [root];
  const state: SessionTreeState = {
    directory: rootDirectory,
    seen: new Set(result),
    result,
  };
  for (let index = 0; index < state.result.length; index++) {
    const parentID = state.result[index];
    if (!parentID) continue;
    await collectParentChildren(client, root, parentID, state);
  }
  return state.result;
}
