import type { SessionLogOutput } from "@opencode/client";
import { z } from "zod";
import { type UsageCounters, unknownCounters } from "#domain/conversation/usage";
import type { UsageEntry } from "./journal";

const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const nativeDirectory = z.string().trim().min(1).max(1_024);
const tokens = z.object({
  input: count,
  output: count,
  reasoning: count,
  cache: z.object({ read: count, write: count }),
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
