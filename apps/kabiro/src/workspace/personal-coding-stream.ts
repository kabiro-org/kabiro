import { and, eq, sql as query } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { workspaceCodingSession } from "#db/schema";
import type { createOpenCodeClient } from "../agent/api";
import type { PersonalCodingMessage } from "./contracts";
import { projectMessages, type RawOpenCodeMessage } from "./personal-coding-projection";

type Database = ReturnType<typeof createDatabase>;
type OpenCodeClient = ReturnType<typeof createOpenCodeClient>;

const TERMINAL_EVENT_TYPES = new Set([
  "session.idle",
  "session.failed",
  "session.error",
  "session.aborted",
]);

async function markSessionIdleFallback(database: Database, rowID: string) {
  try {
    await database.db
      .update(workspaceCodingSession)
      .set({ state: "idle", activePromptId: null, updatedAt: query`now()` })
      .where(eq(workspaceCodingSession.id, rowID));
  } catch (cause) {
    console.warn("personal-coding: fallback idle update failed", cause);
  }
}

export async function syncPersonalRunningState(
  database: Database,
  clientFor: (attemptID: string) => OpenCodeClient,
  sessionRowID: string,
  attemptID: string,
  opencodeSessionID: string,
): Promise<"idle" | "working"> {
  try {
    const client = clientFor(attemptID);
    const active = await client.session.active({ signal: AbortSignal.timeout(4_000) });
    const busy = Boolean(active[opencodeSessionID]);
    if (!busy) {
      await database.db
        .update(workspaceCodingSession)
        .set({ state: "idle", activePromptId: null, updatedAt: query`now()` })
        .where(
          and(
            eq(workspaceCodingSession.id, sessionRowID),
            eq(workspaceCodingSession.state, "working"),
          ),
        );
      return "idle";
    }
    return "working";
  } catch {
    return "working";
  }
}

async function flushSessionMessages(
  database: Database,
  clientFor: (attemptID: string) => OpenCodeClient,
  rowID: string,
  attemptID: string,
  opencodeSessionID: string,
  cached: PersonalCodingMessage[],
  markIdle: boolean,
): Promise<PersonalCodingMessage[]> {
  try {
    const client = clientFor(attemptID);
    const listed = await client.message.list(
      { sessionID: opencodeSessionID, limit: 80, order: "desc" },
      { signal: AbortSignal.timeout(5_000) },
    );
    const live = projectMessages(
      listed.data as unknown as ReadonlyArray<RawOpenCodeMessage>,
      cached,
    );
    const nextCached = live.length > 0 ? live : cached;
    const lastUser = [...nextCached].reverse().find((m) => m.role === "user");
    await database.db
      .update(workspaceCodingSession)
      .set({
        ...(markIdle ? { state: "idle", activePromptId: null } : {}),
        cachedMessages: nextCached as unknown as Array<Record<string, unknown>>,
        ...(lastUser?.id ? { lastCheckpointTree: lastUser.id } : {}),
        updatedAt: query`now()`,
      })
      .where(eq(workspaceCodingSession.id, rowID));
    return nextCached;
  } catch {
    if (markIdle) await markSessionIdleFallback(database, rowID);
    return cached;
  }
}

async function runWatcherLoop(
  database: Database,
  clientFor: (attemptID: string) => OpenCodeClient,
  watchers: Map<string, AbortController>,
  params: {
    rowID: string;
    attemptID: string;
    opencodeSessionID: string;
    controller: AbortController;
    deadline: ReturnType<typeof setTimeout>;
    previousCached: readonly PersonalCodingMessage[];
  },
) {
  let lastSyncAt = 0;
  let cached = [...params.previousCached];
  try {
    const client = clientFor(params.attemptID);
    for await (const event of client.event.subscribe({ signal: params.controller.signal })) {
      if (params.controller.signal.aborted) break;
      const type = typeof event.type === "string" ? event.type : "";
      if (TERMINAL_EVENT_TYPES.has(type)) {
        cached = await flushSessionMessages(
          database,
          clientFor,
          params.rowID,
          params.attemptID,
          params.opencodeSessionID,
          cached,
          true,
        );
        break;
      }
      if (Date.now() - lastSyncAt >= 450) {
        cached = await flushSessionMessages(
          database,
          clientFor,
          params.rowID,
          params.attemptID,
          params.opencodeSessionID,
          cached,
          false,
        );
        lastSyncAt = Date.now();
      }
    }
  } catch {
    if (!params.controller.signal.aborted) {
      const finalState = await syncPersonalRunningState(
        database,
        clientFor,
        params.rowID,
        params.attemptID,
        params.opencodeSessionID,
      );
      await flushSessionMessages(
        database,
        clientFor,
        params.rowID,
        params.attemptID,
        params.opencodeSessionID,
        cached,
        finalState === "idle",
      );
    }
  } finally {
    clearTimeout(params.deadline);
    if (watchers.get(params.rowID) === params.controller) watchers.delete(params.rowID);
  }
}

export function createPersonalCodingStream(
  database: Database,
  clientFor: (attemptID: string) => OpenCodeClient,
) {
  const watchers = new Map<string, AbortController>();

  function stopWatcher(rowID: string) {
    const existing = watchers.get(rowID);
    if (!existing) return;
    watchers.delete(rowID);
    existing.abort();
  }

  /**
   * Event-driven server-side OpenCode SSE subscriber for an active Personal Coding turn.
   * Mirrors tool/message progress & idle transitions into `workspace_coding_session`,
   * triggering Postgres `read_version` so Zero pushes live updates with zero client polling.
   */
  function startWatcher(
    rowID: string,
    attemptID: string,
    opencodeSessionID: string,
    previousCached: readonly PersonalCodingMessage[],
  ) {
    stopWatcher(rowID);
    const controller = new AbortController();
    watchers.set(rowID, controller);
    const deadline = setTimeout(() => stopWatcher(rowID), 10 * 60_000);
    void runWatcherLoop(database, clientFor, watchers, {
      rowID,
      attemptID,
      opencodeSessionID,
      controller,
      deadline,
      previousCached,
    });
  }

  return {
    stopWatcher,
    syncRunningState: (sessionRowID: string, attemptID: string, opencodeSessionID: string) =>
      syncPersonalRunningState(database, clientFor, sessionRowID, attemptID, opencodeSessionID),
    startWatcher,
  };
}
