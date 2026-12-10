import {
  and,
  asc,
  eq,
  exists,
  sql as expression,
  gt,
  inArray,
  isNotNull,
  isNull,
  lt,
  notInArray,
  or,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { type createDatabase, drizzleTransaction, withTryAdvisoryLock } from "#db/client";
import {
  agentTurn,
  change,
  changeCommitOperation,
  operation,
  runtimeAttempt,
  ticket,
  verification,
} from "#db/schema";
import { reportFailure } from "../../platform/server/failure-log";
import type { RuntimeHub } from "./hub";

type Database = ReturnType<typeof createDatabase>;

// Idle policy is independent of lifecycle latency. An unattached Workspace
// receives the existing shorter grace; activity remains ephemeral.
function minutes(
  environment: Readonly<Record<string, string | undefined>>,
  name: string,
  fallback: string,
) {
  const configured = environment[name] ?? fallback;
  if (!/^\d+$/.test(configured) || Number(configured) > 1440)
    throw new Error(`${name} requires 0–1440 minutes`);
  return Number(configured) * 60_000;
}

export function executionIdleMS(environment: Readonly<Record<string, string | undefined>>) {
  return minutes(environment, "KABIRO_EXECUTION_IDLE_MINUTES", "15");
}

/** Grace for a Workspace with no open IDE or Preview connection and nothing in flight. */
export function executionQuietMS(environment: Readonly<Record<string, string | undefined>>) {
  return Math.min(
    minutes(environment, "KABIRO_EXECUTION_QUIET_MINUTES", "10"),
    executionIdleMS(environment),
  );
}

/** How long a submitted Change keeps its Sandbox warm for review and Verification. */
export function executionReviewMS(environment: Readonly<Record<string, string | undefined>>) {
  return minutes(environment, "KABIRO_EXECUTION_REVIEW_MINUTES", "30");
}

// Activity stays in memory. Restart starts a new grace; it never stores user heartbeats.
export function createIdleCompute(
  database: Database,
  hub: Pick<RuntimeHub, "claimIdle" | "releaseIdle"> & Partial<Pick<RuntimeHub, "connected">>,
  runtimes: {
    pause(attemptID: string): Promise<unknown>;
    recoverAttempt?(attemptID: string): Promise<unknown>;
  },
  idleMS = executionIdleMS(process.env),
  quietMS = Math.min(executionQuietMS(process.env), idleMS),
  reviewMS = executionReviewMS(process.env),
  onSweep?: () => Promise<void>,
) {
  const verificationRuntime = alias(runtimeAttempt, "verification_runtime");
  const stalledPauseBackoff = new Map<string, { attempts: number; retryAt: number }>();
  let running: Promise<void> | null = null;
  let timer: ReturnType<typeof setInterval> | undefined;
  let closed = false;
  let after: string | null = null;

  type IdleCandidate = {
    id: string;
    projectID: string;
    workspaceID: string;
    changeID: string | null;
  };

  async function recordIdlePause(
    attempt: IdleCandidate,
  ): Promise<{ claimed: boolean; recorded: boolean }> {
    let claimed = false;
    try {
      const recorded = await database.client.begin(async (sql) => {
        const db = drizzleTransaction(sql);
        await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`runtime:${attempt.projectID}`}, 0))`;
        await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`runtime:${attempt.workspaceID}`}, 0))`;
        if (attempt.changeID) {
          // Same locks as Build admission. Read work again only after acquiring them.
          const changeTable = alias(change, "change");
          const ticketTable = alias(ticket, "ticket");
          await db
            .select({ id: changeTable.id })
            .from(changeTable)
            .innerJoin(ticketTable, eq(ticketTable.id, changeTable.ticketId))
            .where(eq(changeTable.id, attempt.changeID))
            .for("update", { of: [changeTable, ticketTable] });
        }
        const [current] = await db
          .select({ state: runtimeAttempt.state })
          .from(runtimeAttempt)
          .where(eq(runtimeAttempt.id, attempt.id))
          .for("update");
        if (current?.state !== "ready") return false;
        // The locked Attempt supplies its immutable, nullable Change identity
        // to all work predicates in this single demand snapshot.
        const [work] = await db
          .select({
            active: expression<boolean>`${or(
              exists(
                db
                  .select({ id: agentTurn.id })
                  .from(agentTurn)
                  .where(
                    and(
                      eq(agentTurn.changeId, runtimeAttempt.changeId),
                      inArray(agentTurn.state, ["pending", "dispatching", "running", "uncertain"]),
                    ),
                  ),
              ),
              exists(
                db
                  .select({ changeID: change.id })
                  .from(change)
                  .where(
                    and(
                      eq(change.id, runtimeAttempt.changeId),
                      or(
                        inArray(change.sessionState, ["starting", "working"]),
                        change.sessionStopPending,
                      ),
                    ),
                  ),
              ),
              exists(
                db
                  .select({ id: changeCommitOperation.id })
                  .from(changeCommitOperation)
                  .where(
                    and(
                      eq(changeCommitOperation.changeId, runtimeAttempt.changeId),
                      notInArray(changeCommitOperation.state, ["succeeded", "failed"]),
                    ),
                  ),
              ),
            )}`,
            verificationWaiting: expression<boolean>`${exists(
              db
                .select({ id: verification.id })
                .from(verification)
                .innerJoin(
                  verificationRuntime,
                  eq(verificationRuntime.id, verification.runtimeAttemptId),
                )
                .where(
                  and(
                    eq(verification.changeId, runtimeAttempt.changeId),
                    inArray(verification.state, ["pending", "runner-starting"]),
                    eq(verificationRuntime.state, "starting"),
                    isNull(verificationRuntime.stopIntendedAt),
                    expression`${verificationRuntime.meta}->>'computeWaitReason' = 'compute-capacity'`,
                  ),
                ),
            )}`,
            reviewing: expression<boolean>`${and(
              expression`${reviewMS} > 0`,
              or(
                exists(
                  db
                    .select({ id: verification.id })
                    .from(verification)
                    .where(
                      and(
                        eq(verification.changeId, runtimeAttempt.changeId),
                        or(
                          inArray(verification.state, ["pending", "runner-starting", "running"]),
                          gt(
                            verification.updatedAt,
                            expression`now() - make_interval(secs => ${reviewMS / 1000})`,
                          ),
                        ),
                      ),
                    ),
                ),
                exists(
                  db
                    .select({ id: changeCommitOperation.id })
                    .from(changeCommitOperation)
                    .where(
                      and(
                        eq(changeCommitOperation.changeId, runtimeAttempt.changeId),
                        eq(changeCommitOperation.state, "succeeded"),
                        gt(
                          expression`coalesce((${changeCommitOperation.meta}->>'updatedAt')::timestamptz, ${changeCommitOperation.completedAt}, ${changeCommitOperation.createdAt})`,
                          expression`now() - make_interval(secs => ${reviewMS / 1000})`,
                        ),
                      ),
                    ),
                ),
              ),
            )}`,
          })
          .from(runtimeAttempt)
          .where(eq(runtimeAttempt.id, attempt.id));
        // Keep submitted work warm unless its own Verification is waiting for
        // capacity. Ordinary idle/activity fences still protect attended work.
        if (
          work?.active ||
          (work?.reviewing && !work.verificationWaiting) ||
          !hub.claimIdle(attempt.id, idleMS, quietMS)
        )
          return false;
        claimed = true;
        // Idle is Pause, never an implicit destructive Stop. Official
        // Substrate owns snapshot retention; no Kabirobox pause cap applies.
        await db
          .update(runtimeAttempt)
          .set({ state: "pausing", updatedAt: expression`now()` })
          .where(and(eq(runtimeAttempt.id, attempt.id), eq(runtimeAttempt.state, "ready")));
        return true;
      });
      return { claimed, recorded };
    } catch (cause) {
      if (claimed) hub.releaseIdle(attempt.id);
      throw cause;
    }
  }

  async function rollbackUnconfirmedPause(attemptID: string) {
    // Only roll back pausing -> ready if neither native suspend dispatch
    // nor connector revocation happened; otherwise leave state = 'pausing'
    // so recovery can finish the pause.
    const [dispatched] = await database.db
      .select({ id: operation.id })
      .from(operation)
      .where(
        and(
          eq(operation.kind, "runtime.actor_rpc"),
          eq(operation.scopeType, "runtime_attempt"),
          eq(operation.scopeId, attemptID),
          expression`${operation.payload}->>'action' = 'suspend'`,
          expression`(${operation.payload}->>'attemptedAt') IS NOT NULL`,
          isNull(operation.result),
        ),
      )
      .limit(1);
    const revoked = hub.connected ? !hub.connected(attemptID) : false;
    if (dispatched || revoked) return;
    await database.db
      .update(runtimeAttempt)
      .set({ state: "ready", updatedAt: expression`now()` })
      .where(and(eq(runtimeAttempt.id, attemptID), eq(runtimeAttempt.state, "pausing")));
    hub.releaseIdle(attemptID);
  }

  async function pauseIdleCandidate(attempt: IdleCandidate) {
    const { claimed, recorded } = await recordIdlePause(attempt);
    if (!recorded) {
      if (claimed) hub.releaseIdle(attempt.id);
      return;
    }
    try {
      await runtimes.pause(attempt.id);
    } catch (cause) {
      await rollbackUnconfirmedPause(attempt.id);
      throw cause;
    }
  }

  async function reconcileStalledPauses(recordError: (label: string, cause: unknown) => void) {
    // Finish interrupted workspace pauses (e.g. control-plane restart mid-checkpoint)
    // that rollbackUnconfirmedPause intentionally left in 'pausing'. Use a 3-minute
    // grace window (above legitimate ~50s gVisor checkpoints), non-blocking try-lock
    // probing, and per-attempt exponential backoff so in-flight checkpoints are never
    // collided with and wedged attempts never storm the coordination pool.
    const stalled = await database.db
      .select({
        id: runtimeAttempt.id,
        workspaceID: expression<string>`${runtimeAttempt.workspaceId}`,
      })
      .from(runtimeAttempt)
      .where(
        and(
          isNotNull(runtimeAttempt.workspaceId),
          eq(runtimeAttempt.state, "pausing"),
          isNull(runtimeAttempt.stopIntendedAt),
          lt(runtimeAttempt.updatedAt, expression`now() - interval '180 seconds'`),
        ),
      )
      .orderBy(asc(runtimeAttempt.updatedAt))
      .limit(16);
    const activeIDs = new Set(stalled.map((item) => item.id));
    for (const id of stalledPauseBackoff.keys()) {
      if (!activeIDs.has(id)) stalledPauseBackoff.delete(id);
    }
    const now = Date.now();
    for (const attempt of stalled) {
      if (closed) return;
      const prior = stalledPauseBackoff.get(attempt.id);
      if (prior && now < prior.retryAt) continue;
      const probe = await withTryAdvisoryLock(
        database,
        `runtime:${attempt.workspaceID}`,
        async (sql) => {
          const [current] = await drizzleTransaction(sql)
            .select({ state: runtimeAttempt.state, stopIntendedAt: runtimeAttempt.stopIntendedAt })
            .from(runtimeAttempt)
            .where(eq(runtimeAttempt.id, attempt.id));
          return current?.state === "pausing" && current.stopIntendedAt === null;
        },
      );
      if (!probe.acquired || !probe.value) continue;
      try {
        if (runtimes.recoverAttempt) await runtimes.recoverAttempt(attempt.id);
        else await runtimes.pause(attempt.id);
        stalledPauseBackoff.delete(attempt.id);
      } catch (cause) {
        const attempts = (prior?.attempts ?? 0) + 1;
        const delayMS = Math.min(30_000 * 2 ** Math.min(attempts - 1, 5), 600_000);
        stalledPauseBackoff.set(attempt.id, { attempts, retryAt: Date.now() + delayMS });
        recordError("Interrupted pause reconciliation failed", cause);
      }
    }
  }

  async function reconcile() {
    if (!idleMS || closed) return;
    const candidates = await database.db
      .select({
        id: runtimeAttempt.id,
        projectID: runtimeAttempt.projectId,
        workspaceID: expression<string>`${runtimeAttempt.workspaceId}`,
        changeID: runtimeAttempt.changeId,
      })
      .from(runtimeAttempt)
      .where(
        and(
          isNotNull(runtimeAttempt.workspaceId),
          eq(runtimeAttempt.state, "ready"),
          after ? gt(runtimeAttempt.id, after) : undefined,
        ),
      )
      .orderBy(asc(runtimeAttempt.id))
      .limit(64);
    // Advance even when every candidate is busy. Activity remains ephemeral.
    after = candidates.length === 64 ? (candidates.at(-1)?.id ?? null) : null;
    let firstError: unknown;
    let hasError = false;
    const recordError = (label: string, cause: unknown) => {
      reportFailure(label)(cause);
      if (!hasError) {
        hasError = true;
        firstError = cause;
      }
    };
    for (const attempt of candidates) {
      if (closed) return;
      try {
        await pauseIdleCandidate(attempt);
      } catch (cause) {
        recordError("Idle compute candidate failed", cause);
      }
    }
    await reconcileStalledPauses(recordError);
    if (onSweep && !closed) {
      try {
        await onSweep();
      } catch (cause) {
        recordError("Periodic compute cleanup sweep failed", cause);
      }
    }
    if (hasError) throw firstError;
  }
  function sweep() {
    if (running) return running;
    running = reconcile().finally(() => {
      running = null;
    });
    return running;
  }
  return {
    sweep,
    start() {
      if (closed || timer || !idleMS) return;
      timer = setInterval(() => {
        void sweep().catch(reportFailure("Idle compute reconciliation failed"));
      }, 30_000);
      timer.unref();
    },
    async close() {
      closed = true;
      if (timer) clearInterval(timer);
      await running;
    },
  };
}
