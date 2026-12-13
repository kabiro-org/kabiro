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
  ne,
  not,
  notExists,
  or,
  type SQL,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { type createDatabase, drizzleTransaction } from "#db/client";
import { notifyRuntimeAttemptById } from "#db/invalidation";
import {
  agentTurn,
  candidateReview,
  change,
  developmentWorkspace,
  runtimeAttempt,
  ticket,
  verification,
  workspaceCodingSession,
} from "#db/schema";
import { SubstrateRPCError } from "#runtime-kubernetes/substrate-control";
import { reportFailure } from "../../platform/server/failure-log";
import type { RuntimeHub } from "./hub";
import { withRuntimeSingleflight, withTryRuntimeSingleflight } from "./substrate-authority";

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
    minutes(environment, "KABIRO_EXECUTION_QUIET_MINUTES", "5"),
    executionIdleMS(environment),
  );
}

/** How long a submitted Change keeps its Sandbox warm for review and Verification. */
export function executionReviewMS(environment: Readonly<Record<string, string | undefined>>) {
  return minutes(environment, "KABIRO_EXECUTION_REVIEW_MINUTES", "10");
}

type IdlePreemptionKind = "personal" | "staging" | "ticket";

export type IdlePreemptionCandidate = {
  id: string;
  kind: IdlePreemptionKind;
  workspaceID: string | null;
  isolatedOwnerID?: string | null;
  changeID: string | null;
  lastActivityAt: Date | string | number;
};

const PREEMPTION_KIND_PRIORITY: Record<IdlePreemptionKind, number> = {
  personal: 1,
  staging: 2,
  ticket: 3,
};

const PREEMPT_PERSONAL_IDLE_MS = 30_000;
const PREEMPT_PERSONAL_QUIET_MS = 10_000;
const PREEMPT_STAGING_IDLE_MS = 5_000;
const PREEMPT_STAGING_QUIET_MS = 3_000;
const PREEMPT_TICKET_IDLE_MS = 30_000;
const PREEMPT_TICKET_QUIET_MS = 0;

function candidateTimestampMS(value: Date | string | number): number {
  if (typeof value === "number") return Number.isFinite(value) ? value : 0;
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.getTime() : 0;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? 0 : parsed;
}

/**
 * Ranks idle running sandboxes for capacity preemption:
 *   1. Idle personal workspaces
 *   2. Idle staging previews
 *   3. Idle ticket workspaces
 * Within each tier, least-recently-used comes first, with attempt ID tie-breaking.
 */
export function rankIdlePreemptionCandidates<T extends IdlePreemptionCandidate>(
  candidates: readonly T[],
  excludeAttemptID: string,
): T[] {
  return candidates
    .filter((candidate) => candidate.id !== excludeAttemptID)
    .sort((left, right) => {
      const priorityDiff =
        PREEMPTION_KIND_PRIORITY[left.kind] - PREEMPTION_KIND_PRIORITY[right.kind];
      if (priorityDiff !== 0) return priorityDiff;
      const timeDiff =
        candidateTimestampMS(left.lastActivityAt) - candidateTimestampMS(right.lastActivityAt);
      if (timeDiff !== 0) return timeDiff;
      return left.id.localeCompare(right.id);
    });
}

type IdleDB = Database["db"] | ReturnType<typeof drizzleTransaction>;

export function createExponentialBackoffMap(options?: {
  baseMS?: number;
  maxMS?: number;
  now?: () => number;
}) {
  const baseMS = options?.baseMS ?? 30_000;
  const maxMS = options?.maxMS ?? 600_000;
  const now = options?.now ?? (() => Date.now());
  const entries = new Map<string, { attempts: number; retryAt: number }>();
  return {
    isBlocked: (id: string, at = now()) => {
      const entry = entries.get(id);
      return entry !== undefined && at < entry.retryAt;
    },
    blockedIDs: (at = now()) =>
      [...entries].filter(([, entry]) => entry.retryAt > at).map(([id]) => id),
    recordFailure(id: string) {
      const attempts = (entries.get(id)?.attempts ?? 0) + 1;
      const delayMS = Math.min(maxMS, baseMS * 2 ** Math.min(attempts - 1, 5));
      entries.set(id, { attempts, retryAt: now() + delayMS });
    },
    clear(id: string) {
      entries.delete(id);
    },
    prune(keep: (id: string, retryAt: number) => boolean) {
      for (const [id, entry] of entries) {
        if (!keep(id, entry.retryAt)) entries.delete(id);
      }
    },
  };
}

function activeTurnExists(db: IdleDB) {
  return exists(
    db
      .select({ id: agentTurn.id })
      .from(agentTurn)
      .where(
        and(
          eq(agentTurn.changeId, runtimeAttempt.changeId),
          inArray(agentTurn.state, ["pending", "dispatching", "running", "uncertain"]),
        ),
      ),
  );
}

function activeChangeSessionExists(db: IdleDB, includeSessionAttempt = false) {
  return exists(
    db
      .select({ id: change.id })
      .from(change)
      .where(
        and(
          includeSessionAttempt
            ? or(
                eq(change.id, runtimeAttempt.changeId),
                eq(change.sessionRuntimeAttemptId, runtimeAttempt.id),
              )
            : eq(change.id, runtimeAttempt.changeId),
          or(
            inArray(change.sessionState, ["starting", "working"]),
            eq(change.sessionStopPending, true),
          ),
        ),
      ),
  );
}

function activeVerificationExists(db: IdleDB, extra?: SQL) {
  const activeStates = inArray(verification.state, ["pending", "runner-starting", "running"]);
  return exists(
    db
      .select({ id: verification.id })
      .from(verification)
      .where(
        and(
          eq(verification.changeId, runtimeAttempt.changeId),
          extra ? or(activeStates, extra) : activeStates,
        ),
      ),
  );
}

async function restorePausingAttempt(database: Database, attemptID: string): Promise<boolean> {
  const restored = await database.db
    .update(runtimeAttempt)
    .set({ state: "ready", failure: null, updatedAt: expression`now()` })
    .where(and(eq(runtimeAttempt.id, attemptID), eq(runtimeAttempt.state, "pausing")))
    .returning({ id: runtimeAttempt.id });
  if (restored.length > 0) {
    await notifyRuntimeAttemptById(database.db, attemptID);
    return true;
  }
  return false;
}

function idlePreemptionPredicate(db: IdleDB) {
  return or(
    // Tier 1: Idle personal workspace (no active workspace_coding_session prompt in flight)
    and(
      eq(developmentWorkspace.kind, "personal"),
      notExists(
        db
          .select({ id: workspaceCodingSession.id })
          .from(workspaceCodingSession)
          .where(
            and(
              or(
                eq(workspaceCodingSession.workspaceId, runtimeAttempt.workspaceId),
                eq(workspaceCodingSession.runtimeAttemptId, runtimeAttempt.id),
              ),
              or(
                eq(workspaceCodingSession.state, "working"),
                isNotNull(workspaceCodingSession.activePromptId),
              ),
            ),
          ),
      ),
    ),
    // Tier 2: Idle staging preview (no in-flight promotion for this project or attempt)
    and(
      eq(runtimeAttempt.isolatedKind, "staging"),
      isNull(runtimeAttempt.workspaceId),
      notExists(
        db
          .select({ id: change.id })
          .from(change)
          .where(
            and(
              eq(change.projectId, runtimeAttempt.projectId),
              or(
                eq(change.state, "delivering"),
                expression`EXISTS (
                  SELECT 1 FROM jsonb_array_elements(${change.stagingPromotions}) AS promotion
                  WHERE promotion->>'state' IN ('pending', 'starting')
                    AND (
                      promotion->>'replacementRuntimeAttemptId' = ${runtimeAttempt.id}::text
                      OR promotion->>'previousRuntimeAttemptId' = ${runtimeAttempt.id}::text
                    )
                )`,
              ),
            ),
          ),
      ),
    ),
    // Tier 3: Idle ticket workspace (no active agent_turn, change session, verification, or candidate_review)
    and(
      eq(developmentWorkspace.kind, "ticket"),
      not(activeTurnExists(db)),
      not(activeChangeSessionExists(db, true)),
      not(activeVerificationExists(db)),
      notExists(
        db
          .select({ id: candidateReview.id })
          .from(candidateReview)
          .where(
            and(
              eq(candidateReview.changeId, runtimeAttempt.changeId),
              inArray(candidateReview.state, ["pending", "running"]),
            ),
          ),
      ),
    ),
  );
}

export type IdlePreemptHandler = (excludeAttemptID: string) => Promise<boolean>;

const hubIdlePreempters = new WeakMap<RuntimeHub, IdlePreemptHandler>();

export function registerRuntimeIdlePreempter(hub: RuntimeHub, preemptIdle: IdlePreemptHandler) {
  hubIdlePreempters.set(hub, preemptIdle);
}

export function isResourceExhaustedError(cause: unknown): cause is SubstrateRPCError {
  return cause instanceof SubstrateRPCError && cause.code === "ResourceExhausted";
}

/**
 * Executes a ResumeActor RPC and, on ResourceExhausted for a preemptable target,
 * suspends one idle running sandbox and immediately retries ResumeActor once.
 */
export async function resumeWithIdlePreemption(
  call: () => Promise<unknown>,
  attemptID: string,
  canPreempt: boolean,
  hub: RuntimeHub,
): Promise<void> {
  try {
    await call();
  } catch (cause) {
    const preemptIdle = hubIdlePreempters.get(hub);
    if (
      !canPreempt ||
      !preemptIdle ||
      !isResourceExhaustedError(cause) ||
      !(await preemptIdle(attemptID).catch(() => false))
    )
      throw cause;
    await call();
  }
}

type CapacityPreemptionHub = Pick<RuntimeHub, "claimIdle" | "releaseIdle"> &
  Partial<Pick<RuntimeHub, "connected">>;

export type CapacityPreemptionController = {
  pause(
    attemptID: string,
    options?: { durability?: "asynchronous" | "synchronous" },
  ): Promise<unknown>;
};

export type CapacityPreemptionOptions = {
  hub?: CapacityPreemptionHub | undefined;
  personalIdleMS?: number | undefined;
  personalQuietMS?: number | undefined;
  stagingIdleMS?: number | undefined;
  stagingQuietMS?: number | undefined;
  ticketIdleMS?: number | undefined;
  ticketQuietMS?: number | undefined;
};

function claimHubForPreemption(
  candidate: IdlePreemptionCandidate,
  options?: CapacityPreemptionOptions,
): { allowed: boolean; claimed: boolean } {
  const hub = options?.hub;
  if (!hub) return { allowed: true, claimed: false };
  if (hub.connected?.(candidate.id) === false) return { allowed: false, claimed: false };
  const idleMS =
    candidate.kind === "personal"
      ? (options?.personalIdleMS ?? PREEMPT_PERSONAL_IDLE_MS)
      : candidate.kind === "staging"
        ? (options?.stagingIdleMS ?? PREEMPT_STAGING_IDLE_MS)
        : (options?.ticketIdleMS ?? PREEMPT_TICKET_IDLE_MS);
  const quietMS =
    candidate.kind === "personal"
      ? (options?.personalQuietMS ?? PREEMPT_PERSONAL_QUIET_MS)
      : candidate.kind === "staging"
        ? (options?.stagingQuietMS ?? PREEMPT_STAGING_QUIET_MS)
        : (options?.ticketQuietMS ?? PREEMPT_TICKET_QUIET_MS);
  const claimed = hub.claimIdle(candidate.id, idleMS, quietMS);
  return { allowed: claimed, claimed };
}

async function recordPreemptionPause(
  database: Database,
  candidate: IdlePreemptionCandidate,
  options?: CapacityPreemptionOptions,
): Promise<{ claimed: boolean; recorded: boolean }> {
  let claimed = false;
  const record = async (): Promise<boolean> => {
    try {
      return await database.client.begin(async (sql) => {
        const db = drizzleTransaction(sql);
        const [lockedAttempt] = await db
          .select({ id: runtimeAttempt.id })
          .from(runtimeAttempt)
          .where(
            and(
              eq(runtimeAttempt.id, candidate.id),
              eq(runtimeAttempt.state, "ready"),
              isNull(runtimeAttempt.deletedAt),
            ),
          )
          .for("update", { skipLocked: true });
        if (!lockedAttempt) return false;
        const [stillIdle] = await db
          .select({ id: runtimeAttempt.id })
          .from(runtimeAttempt)
          .leftJoin(developmentWorkspace, eq(developmentWorkspace.id, runtimeAttempt.workspaceId))
          .where(and(eq(runtimeAttempt.id, candidate.id), idlePreemptionPredicate(db)));
        if (!stillIdle) return false;
        const hubClaim = claimHubForPreemption(candidate, options);
        if (!hubClaim.allowed) return false;
        claimed = hubClaim.claimed;
        const pausing = await db
          .update(runtimeAttempt)
          .set({ state: "pausing", updatedAt: expression`now()` })
          .where(and(eq(runtimeAttempt.id, candidate.id), eq(runtimeAttempt.state, "ready")))
          .returning({ id: runtimeAttempt.id });
        if (pausing.length === 0) return false;
        await notifyRuntimeAttemptById(sql, candidate.id);
        return true;
      });
    } catch (cause) {
      if (claimed) options?.hub?.releaseIdle(candidate.id);
      throw cause;
    }
  };
  const ownerID = candidate.workspaceID ?? candidate.isolatedOwnerID;
  if (ownerID) {
    const probe = await withTryRuntimeSingleflight(`runtime:${ownerID}`, record);
    return { claimed, recorded: probe.acquired && probe.value };
  }
  return { claimed, recorded: await record() };
}

async function listPreemptionCandidates(
  database: Database,
  excludeAttemptID: string,
): Promise<IdlePreemptionCandidate[]> {
  const rows = await database.db
    .select({
      id: runtimeAttempt.id,
      workspaceID: runtimeAttempt.workspaceId,
      isolatedOwnerID: runtimeAttempt.isolatedOwnerId,
      changeID: runtimeAttempt.changeId,
      isolatedKind: runtimeAttempt.isolatedKind,
      workspaceKind: developmentWorkspace.kind,
      lastActivityAt: expression<Date>`COALESCE(${runtimeAttempt.updatedAt}, ${runtimeAttempt.readyAt}, ${runtimeAttempt.createdAt})`,
    })
    .from(runtimeAttempt)
    .leftJoin(developmentWorkspace, eq(developmentWorkspace.id, runtimeAttempt.workspaceId))
    .where(
      and(
        eq(runtimeAttempt.state, "ready"),
        ne(runtimeAttempt.id, excludeAttemptID),
        isNull(runtimeAttempt.deletedAt),
        idlePreemptionPredicate(database.db),
      ),
    )
    .limit(32);

  return rankIdlePreemptionCandidates(
    rows.flatMap((row): IdlePreemptionCandidate[] => {
      const kind: IdlePreemptionKind | null =
        row.workspaceKind === "personal"
          ? "personal"
          : row.isolatedKind === "staging"
            ? "staging"
            : row.workspaceKind === "ticket"
              ? "ticket"
              : null;
      if (!kind) return [];
      return [
        {
          id: row.id,
          kind,
          workspaceID: row.workspaceID,
          isolatedOwnerID: row.isolatedOwnerID,
          changeID: row.changeID,
          lastActivityAt: row.lastActivityAt,
        },
      ];
    }),
    excludeAttemptID,
  );
}

/**
 * Finds the least-recently-used idle running sandbox (preferring personal ->
 * staging -> ticket), pauses it via native Substrate SuspendActor to preserve
 * 100% of files and memory, and waits for suspension to complete so capacity
 * frees up immediately for an incoming ResumeActor call.
 */
export async function preemptIdleAttemptForCapacity(
  database: Database,
  controller: CapacityPreemptionController,
  excludeAttemptID: string,
  options?: CapacityPreemptionOptions,
): Promise<boolean> {
  const candidates = await listPreemptionCandidates(database, excludeAttemptID);
  const hub = options?.hub;
  for (const candidate of candidates) {
    let claimResult: { claimed: boolean; recorded: boolean };
    try {
      claimResult = await recordPreemptionPause(database, candidate, options);
    } catch (cause) {
      reportFailure("Idle capacity preemption claim failed")(cause);
      continue;
    }
    if (!claimResult.recorded) {
      if (claimResult.claimed) hub?.releaseIdle(candidate.id);
      continue;
    }

    const wasConnected = hub?.connected ? hub.connected(candidate.id) : false;
    try {
      await controller.pause(candidate.id, { durability: "asynchronous" });
      return true;
    } catch (cause) {
      try {
        if (wasConnected && hub?.connected?.(candidate.id)) {
          await restorePausingAttempt(database, candidate.id);
        }
      } finally {
        if (claimResult.claimed) hub?.releaseIdle(candidate.id);
      }
      reportFailure("Idle capacity preemption pause failed")(cause);
    }
  }
  return false;
}

// Activity stays in memory. Restart starts a new grace; it never stores user heartbeats.
export function createIdleCompute(
  database: Database,
  hub: Pick<RuntimeHub, "claimIdle" | "releaseIdle"> &
    Partial<Pick<RuntimeHub, "connected" | "isIdleCandidate">>,
  runtimes: {
    pause(attemptID: string): Promise<unknown>;
    recoverAttempt?(attemptID: string): Promise<unknown>;
  },
  idleMS = executionIdleMS(process.env),
  quietMS = Math.min(executionQuietMS(process.env), idleMS),
  reviewMS = executionReviewMS(process.env),
  onSweep?: () => Promise<unknown>,
) {
  const verificationRuntime = alias(runtimeAttempt, "verification_runtime");
  const stalledPauseBackoff = createExponentialBackoffMap();
  let running: Promise<boolean> | null = null;
  let timer: ReturnType<typeof setInterval> | undefined;
  let closed = false;
  let after: string | null = null;

  type IdleCandidate = {
    id: string;
    workspaceID: string;
    changeID: string | null;
  };

  async function recordIdlePause(
    attempt: IdleCandidate,
  ): Promise<{ claimed: boolean; recorded: boolean }> {
    return withRuntimeSingleflight(`runtime:${attempt.workspaceID}`, async () => {
      let claimed = false;
      try {
        const recorded = await database.client.begin(async (sql) => {
          const db = drizzleTransaction(sql);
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
                activeTurnExists(db),
                activeChangeSessionExists(db),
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
                      expression`${verificationRuntime.meta}->>'computeWaitReason' = 'compute-capacity'`,
                    ),
                  ),
              )}`,
              reviewing: expression<boolean>`${and(
                expression`${reviewMS} > 0`,
                or(
                  activeVerificationExists(
                    db,
                    gt(
                      verification.updatedAt,
                      expression`now() - make_interval(secs => ${reviewMS / 1000})`,
                    ),
                  ),
                  exists(
                    db
                      .select({ id: change.id })
                      .from(change)
                      .where(
                        and(
                          eq(change.id, runtimeAttempt.changeId),
                          isNotNull(change.headSha),
                          isNull(change.failure),
                          gt(
                            expression`coalesce((${change.meta}->>'committedAt')::timestamptz, ${change.sessionUpdatedAt}, ${change.createdAt})`,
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
          const pausing = await db
            .update(runtimeAttempt)
            .set({ state: "pausing", updatedAt: expression`now()` })
            .where(and(eq(runtimeAttempt.id, attempt.id), eq(runtimeAttempt.state, "ready")))
            .returning({ id: runtimeAttempt.id });
          if (pausing.length > 0) await notifyRuntimeAttemptById(sql, attempt.id);
          return true;
        });
        return { claimed, recorded };
      } catch (cause) {
        if (claimed) hub.releaseIdle(attempt.id);
        throw cause;
      }
    });
  }

  async function rollbackUnconfirmedPause(attemptID: string) {
    // Only roll back pausing -> ready if connector revocation did not happen;
    // otherwise leave state = 'pausing' so recovery can finish the pause.
    const revoked = hub.connected ? !hub.connected(attemptID) : true;
    if (revoked) return;
    if (await restorePausingAttempt(database, attemptID)) hub.releaseIdle(attemptID);
  }

  async function pauseIdleCandidate(attempt: IdleCandidate): Promise<boolean> {
    if (hub.isIdleCandidate && !hub.isIdleCandidate(attempt.id, idleMS, quietMS)) {
      return false;
    }
    const { claimed, recorded } = await recordIdlePause(attempt);
    if (!recorded) {
      if (claimed) hub.releaseIdle(attempt.id);
      return false;
    }
    try {
      await runtimes.pause(attempt.id);
      return true;
    } catch (cause) {
      await rollbackUnconfirmedPause(attempt.id);
      throw cause;
    }
  }

  async function isAttemptStillStalled(attemptID: string, ownerID: string | null) {
    const check = async () => {
      const [current] = await database.db
        .select({ state: runtimeAttempt.state })
        .from(runtimeAttempt)
        .where(eq(runtimeAttempt.id, attemptID));
      return current?.state === "pausing";
    };
    if (!ownerID) return check();
    const probe = await withTryRuntimeSingleflight(`runtime:${ownerID}`, check);
    return probe.acquired && probe.value;
  }

  async function reconcileStalledPauses(
    recordError: (label: string, cause: unknown) => void,
  ): Promise<boolean> {
    // Finish interrupted workspace/staging pauses (e.g. control-plane restart mid-checkpoint)
    // that rollbackUnconfirmedPause intentionally left in 'pausing'. Use a 3-minute
    // grace window (above legitimate ~50s gVisor checkpoints), non-blocking try-lock
    // probing, and per-attempt exponential backoff so in-flight checkpoints are never
    // collided with and wedged attempts never storm the coordination pool.
    const stalled = await database.db
      .select({
        id: runtimeAttempt.id,
        ownerID: expression<
          string | null
        >`COALESCE(${runtimeAttempt.workspaceId}, ${runtimeAttempt.isolatedOwnerId})`,
      })
      .from(runtimeAttempt)
      .where(
        and(
          or(isNotNull(runtimeAttempt.workspaceId), eq(runtimeAttempt.isolatedKind, "staging")),
          eq(runtimeAttempt.state, "pausing"),
          lt(runtimeAttempt.updatedAt, expression`now() - interval '180 seconds'`),
        ),
      )
      .orderBy(asc(runtimeAttempt.updatedAt))
      .limit(16);
    const activeIDs = new Set(stalled.map((item) => item.id));
    stalledPauseBackoff.prune((id) => activeIDs.has(id));
    const now = Date.now();
    let worked = false;
    for (const attempt of stalled) {
      if (closed) return worked;
      if (stalledPauseBackoff.isBlocked(attempt.id, now)) continue;
      if (!(await isAttemptStillStalled(attempt.id, attempt.ownerID))) continue;
      worked = true;
      try {
        if (runtimes.recoverAttempt) await runtimes.recoverAttempt(attempt.id);
        else await runtimes.pause(attempt.id);
        stalledPauseBackoff.clear(attempt.id);
      } catch (cause) {
        stalledPauseBackoff.recordFailure(attempt.id);
        recordError("Interrupted pause reconciliation failed", cause);
      }
    }
    return worked;
  }

  async function pauseIdleCandidates(
    candidates: readonly IdleCandidate[],
    recordError: (label: string, cause: unknown) => void,
  ): Promise<boolean> {
    let worked = false;
    for (const attempt of candidates) {
      if (closed) return worked;
      try {
        if (await pauseIdleCandidate(attempt)) worked = true;
      } catch (cause) {
        recordError("Idle compute candidate failed", cause);
      }
    }
    return worked;
  }

  async function runOptionalSweep(
    recordError: (label: string, cause: unknown) => void,
  ): Promise<boolean> {
    if (!onSweep || closed) return false;
    try {
      return (await onSweep()) === true;
    } catch (cause) {
      recordError("Periodic compute cleanup sweep failed", cause);
      return false;
    }
  }

  async function reconcile(): Promise<boolean> {
    if (!idleMS || closed) return false;
    const candidates = await database.db
      .select({
        id: runtimeAttempt.id,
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
    const pausedAny = await pauseIdleCandidates(candidates, recordError);
    const stalledAny = closed ? false : await reconcileStalledPauses(recordError);
    const sweepAny = await runOptionalSweep(recordError);
    if (hasError) throw firstError;
    return pausedAny || stalledAny || sweepAny;
  }
  function sweep(): Promise<boolean> {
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
