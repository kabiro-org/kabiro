import type { SessionLogOutput } from "@opencode/client";
import { and, eq, sql as expression, isNotNull, isNull, lt } from "drizzle-orm";
import { z } from "zod";
import type { createDatabase } from "#db/client";
import { notifyInvalidation, SYSTEM_PROJECT_ID } from "#db/invalidation";
import { usageOperation } from "#db/schema";
import { type UsageCounters, type UsagePurpose, unknownCounters } from "#domain/usage";
import { runBounded } from "../../shared/run-bounded";

export type UsageOperation = {
  id: string;
  projectID: string | null;
  userID: string | null;
  purpose: UsagePurpose;
  engine: "opencode" | "native";
  provider: string;
  model: string;
};

export type UsageEntry = {
  eventID: string;
  source: "step" | "title" | "compaction" | "unobserved";
  outcome: "completed" | "failed" | "interrupted" | "unknown";
  counters: UsageCounters;
  occurredAt: string;
};

type Database = Pick<ReturnType<typeof createDatabase>, "db"> & {
  client?: ReturnType<typeof createDatabase>["client"];
};
type UsageJournalState = { seenEvents: Map<string, Set<string>>; cursors: Map<string, number> };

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

  const clearOpState = (operationID: string) => {
    seenEvents.delete(operationID);
    const prefix = `${operationID}\0`;
    for (const key of cursors.keys()) if (key.startsWith(prefix)) cursors.delete(key);
  };

  const notifyUsage = async (projectId: string | null | undefined) => {
    const events = [{ projectId: SYSTEM_PROJECT_ID, scope: "usage" as const }];
    if (projectId) events.push({ projectId, scope: "usage" as const });
    await notifyInvalidation(database.db, events);
  };

  async function finalize(
    operationID: string,
    mode: { kind: "close"; outcome: UsageEntry["outcome"]; unknown: boolean } | { kind: "unknown" },
  ) {
    clearOpState(operationID);
    const rows = await database.db
      .update(usageOperation)
      .set(
        mode.kind === "close"
          ? {
              ...(mode.unknown ? { hasUnknown: true } : {}),
              outcome: mode.outcome,
              settledAt: expression`now()`,
            }
          : {
              hasUnknown: true,
              outcome: expression`COALESCE(${usageOperation.outcome}, 'unknown')`,
              settledAt: expression`COALESCE(${usageOperation.settledAt}, now())`,
            },
      )
      .where(
        mode.kind === "close"
          ? and(eq(usageOperation.id, operationID), isNull(usageOperation.settledAt))
          : and(
              eq(usageOperation.id, operationID),
              expression`(${usageOperation.settledAt} IS NULL OR NOT ${usageOperation.hasUnknown})`,
            ),
      )
      .returning({ projectId: usageOperation.projectId });
    if (rows.length) await notifyUsage(rows[0]?.projectId);
  }

  return {
    async begin(v: UsageOperation, baselines: Array<{ sessionID: string; sequence: number }> = []) {
      for (const { sessionID, sequence } of baselines) {
        cursors.set(cursorKey(v.id, sessionID), sequence);
      }
      await database.db
        .insert(usageOperation)
        .values({
          id: v.id,
          projectId: v.projectID,
          userId: v.userID,
          purpose: v.purpose,
          engine: v.engine,
          provider: v.provider,
          model: v.model,
        })
        .onConflictDoNothing();
    },
    async record(
      operationID: string,
      value: UsageEntry,
      cursor?: { sessionID: string; sequence: number },
    ) {
      const seen = seenEvents.get(operationID) ?? new Set<string>();
      if (!seenEvents.has(operationID)) seenEvents.set(operationID, seen);
      if (seen.has(value.eventID)) return;
      seen.add(value.eventID);
      const unsee = () => {
        seen.delete(value.eventID);
        if (seen.size === 0) seenEvents.delete(operationID);
      };
      const stepDelta = value.source === "unobserved" ? 0 : 1;
      const isUnknown = value.counters.input === null || value.counters.output === null;
      let updatedRows: Array<{ id: string }>;
      try {
        updatedRows = await database.db
          .update(usageOperation)
          .set({
            steps: expression`${usageOperation.steps} + ${stepDelta}`,
            inputTokens: expression`${usageOperation.inputTokens} + ${String(value.counters.input ?? 0)}::bigint`,
            outputTokens: expression`${usageOperation.outputTokens} + ${String(value.counters.output ?? 0)}::bigint`,
            cacheReadTokens: expression`${usageOperation.cacheReadTokens} + ${String(value.counters.cacheRead ?? 0)}::bigint`,
            cacheWriteTokens: expression`${usageOperation.cacheWriteTokens} + ${String(value.counters.cacheWrite ?? 0)}::bigint`,
            hasUnknown: expression`${usageOperation.hasUnknown} OR ${isUnknown}`,
          })
          .where(
            value.source !== "unobserved" && !cursor
              ? and(eq(usageOperation.id, operationID), isNull(usageOperation.settledAt))
              : eq(usageOperation.id, operationID),
          )
          .returning({ id: usageOperation.id });
      } catch (cause) {
        unsee();
        throw cause;
      }
      if (!updatedRows.length) return unsee();
      if (cursor) {
        const key = cursorKey(operationID, cursor.sessionID);
        cursors.set(key, Math.max(cursors.get(key) ?? 0, cursor.sequence));
      }
    },
    settle: (operationID: string, outcome: UsageEntry["outcome"], unknown = false) =>
      finalize(operationID, { kind: "close", outcome, unknown }),
    abandon: (operationID: string) =>
      finalize(operationID, { kind: "close", outcome: "unknown", unknown: true }),
    markUnknown: (operationID: string) => finalize(operationID, { kind: "unknown" }),
    async advance(operationID: string, sessionID: string, sequence: number) {
      const key = cursorKey(operationID, sessionID);
      cursors.set(key, Math.max(cursors.get(key) ?? 0, sequence));
    },
    cursor: async (operationID: string, sessionID: string) =>
      cursors.get(cursorKey(operationID, sessionID)) ?? 0,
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

const nonNegInt = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : undefined;
const asObj = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;

function normalizedUsageCounters(usage: unknown): UsageCounters | undefined {
  const u = asObj(usage);
  if (!u) return undefined;
  const [nonCached, totalIn, output, read, write, reasoning] = [
    nonNegInt(u["nonCachedInputTokens"]),
    nonNegInt(u["inputTokens"]),
    nonNegInt(u["outputTokens"]),
    nonNegInt(u["cacheReadInputTokens"]),
    nonNegInt(u["cacheWriteInputTokens"]),
    nonNegInt(u["reasoningTokens"]),
  ];
  if (nonCached === undefined && totalIn === undefined && output === undefined) return undefined;
  return {
    input:
      nonCached ??
      (totalIn !== undefined ? Math.max(0, totalIn - (read ?? 0) - (write ?? 0)) : null),
    output: output ?? null,
    cacheRead: read ?? null,
    cacheWrite: write ?? 0,
    reasoning: reasoning ?? null,
  };
}

function modelCounters(usage: unknown, provider: string): UsageCounters {
  const direct = normalizedUsageCounters(usage);
  if (direct) return direct;
  let cur = asObj(usage);
  for (let i = 0; i < 3 && cur && cur["raw"] !== undefined; i++) cur = asObj(cur["raw"]);
  if (!cur) return unknownCounters();
  if (provider === "anthropic" && "input_tokens" in cur) {
    const outDetails = asObj(cur["output_tokens_details"]);
    return {
      input: nonNegInt(cur["input_tokens"]) ?? null,
      output: nonNegInt(cur["output_tokens"]) ?? null,
      cacheRead: nonNegInt(cur["cache_read_input_tokens"]) ?? null,
      cacheWrite: nonNegInt(cur["cache_creation_input_tokens"]) ?? null,
      reasoning: nonNegInt(outDetails?.["thinking_tokens"]) ?? null,
    };
  }
  const promptDetails = asObj(cur["prompt_tokens_details"]);
  const completionDetails = asObj(cur["completion_tokens_details"]);
  const inDetails = asObj(cur["input_tokens_details"]);
  const outDetails = asObj(cur["output_tokens_details"]);
  const read =
    nonNegInt(promptDetails?.["cached_tokens"]) ??
    nonNegInt(cur["prompt_cache_hit_tokens"]) ??
    nonNegInt(inDetails?.["cached_tokens"]);
  const write = nonNegInt(promptDetails?.["cache_write_tokens"]) ?? 0;
  const total = nonNegInt(cur["prompt_tokens"]) ?? nonNegInt(cur["input_tokens"]);
  return {
    input:
      nonNegInt(cur["prompt_cache_miss_tokens"]) ??
      (total !== undefined && read !== undefined && total >= read + write
        ? total - read - write
        : null),
    output: nonNegInt(cur["completion_tokens"]) ?? nonNegInt(cur["output_tokens"]) ?? null,
    cacheRead: read ?? null,
    cacheWrite: write,
    reasoning:
      nonNegInt(completionDetails?.["reasoning_tokens"]) ??
      nonNegInt(outDetails?.["reasoning_tokens"]) ??
      null,
  };
}

export type ModelUsageSink = {
  begin(): Promise<void>;
  record(entry: UsageEntry): Promise<void>;
  settle(outcome: UsageEntry["outcome"]): Promise<void>;
};

export function recordedModelUsage(
  database: Database,
  input: Omit<UsageOperation, "engine"> & { engine?: UsageOperation["engine"] },
): ModelUsageSink {
  const journal = createUsageJournal(database);
  return {
    begin: () => journal.begin({ ...input, engine: input.engine ?? "native" }),
    record: (value) => journal.record(input.id, value),
    settle: (outcome) => journal.settle(input.id, outcome),
  };
}

export function createModelUsage(
  sink: ModelUsageSink | undefined,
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

const nativeDirectory = z.string().trim().min(1).max(1_024);

function openCodeCounters(input: unknown): UsageCounters {
  const v = asObj(input);
  const cache = asObj(v?.["cache"]);
  const [inTok, outTok, reasoning, read, write] = [
    nonNegInt(v?.["input"]),
    nonNegInt(v?.["output"]),
    nonNegInt(v?.["reasoning"]),
    nonNegInt(cache?.["read"]),
    nonNegInt(cache?.["write"]),
  ];
  if (
    inTok === undefined ||
    outTok === undefined ||
    reasoning === undefined ||
    read === undefined ||
    write === undefined
  )
    return unknownCounters();
  const output = outTok + reasoning;
  if (!(inTok + output + read + write) || !Number.isSafeInteger(output)) return unknownCounters();
  return { input: inTok, output, reasoning, cacheRead: read, cacheWrite: write };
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
    directoryPromise ??= client.session
      .get({ sessionID: root }, { signal: AbortSignal.timeout(5_000) })
      .then((info) => {
        if (info.id !== root) throw new Error("OpenCode root Session has inconsistent ancestry");
        return nativeDirectory.parse(info.location.directory);
      });
    return directoryPromise;
  };
  let frontier = [root];
  while (frontier.length > 0) {
    const levels: string[][] = Array.from({ length: frontier.length }, () => []);
    await runBounded(frontier, 4, async (parentID, index) => {
      levels[index] = await collectSessionChildren(client, parentID, seen, resolveDir);
    });
    frontier = levels.flat();
    result.push(...frontier);
  }
  return result;
}
