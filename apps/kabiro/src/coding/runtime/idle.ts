import { and, eq, sql as expression } from "drizzle-orm";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { notifyRuntimeAttemptById } from "#db/invalidation";
import { runtimeAttempt } from "#db/schema";
import { SubstrateRPCError } from "#runtime-kubernetes/substrate-control";
import { reportFailure } from "../../platform/server/failure-log";
import type { RuntimeHub } from "./hub";
import { withRuntimeSingleflight, withTryRuntimeSingleflight } from "./substrate-authority";

type Database = ReturnType<typeof createDatabase>;
type IdleHub = Pick<RuntimeHub, "claimIdle" | "releaseIdle"> &
  Partial<Pick<RuntimeHub, "connected" | "isIdleCandidate">>;
type IdlePreemptionKind = "personal" | "staging" | "ticket";

function minutes(
  env: Readonly<Record<string, string | undefined>>,
  name: string,
  fallback: string,
) {
  const configured = env[name] ?? fallback;
  if (!/^\d+$/.test(configured) || Number(configured) > 1440)
    throw new Error(`${name} requires 0–1440 minutes`);
  return Number(configured) * 60_000;
}

export const executionIdleMS = (env: Readonly<Record<string, string | undefined>>) =>
  minutes(env, "KABIRO_EXECUTION_IDLE_MINUTES", "15");
/** Grace for a Workspace with no open IDE or Preview connection and nothing in flight. */
export const executionQuietMS = (env: Readonly<Record<string, string | undefined>>) =>
  Math.min(minutes(env, "KABIRO_EXECUTION_QUIET_MINUTES", "5"), executionIdleMS(env));
/** How long a submitted Change keeps its Sandbox warm for review and Verification. */
export const executionReviewMS = (env: Readonly<Record<string, string | undefined>>) =>
  minutes(env, "KABIRO_EXECUTION_REVIEW_MINUTES", "10");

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
const candidateTimestampMS = (v: Date | string | number) => {
  const n = typeof v === "number" ? v : v instanceof Date ? v.getTime() : Date.parse(v);
  return Number.isFinite(n) ? n : 0;
};

/** Ranks idle running sandboxes for capacity preemption: personal -> staging -> ticket, LRU first. */
export function rankIdlePreemptionCandidates<T extends IdlePreemptionCandidate>(
  candidates: readonly T[],
  excludeAttemptID: string,
): T[] {
  return candidates
    .filter((c) => c.id !== excludeAttemptID)
    .sort(
      (a, b) =>
        PREEMPTION_KIND_PRIORITY[a.kind] - PREEMPTION_KIND_PRIORITY[b.kind] ||
        candidateTimestampMS(a.lastActivityAt) - candidateTimestampMS(b.lastActivityAt) ||
        a.id.localeCompare(b.id),
    );
}

export function createExponentialBackoffMap(options?: {
  baseMS?: number;
  maxMS?: number;
  now?: () => number;
}) {
  const baseMS = options?.baseMS ?? 30_000;
  const maxMS = options?.maxMS ?? 600_000;
  const now = options?.now ?? Date.now;
  const entries = new Map<string, { attempts: number; retryAt: number }>();
  return {
    isBlocked: (id: string, at = now()) => {
      const e = entries.get(id);
      return e !== undefined && at < e.retryAt;
    },
    blockedIDs: (at = now()) => [...entries].filter(([, e]) => e.retryAt > at).map(([id]) => id),
    recordFailure(id: string) {
      const attempts = (entries.get(id)?.attempts ?? 0) + 1;
      entries.set(id, {
        attempts,
        retryAt: now() + Math.min(maxMS, baseMS * 2 ** Math.min(attempts - 1, 5)),
      });
    },
    clear: (id: string) => void entries.delete(id),
    prune(keep: (id: string, retryAt: number) => boolean) {
      for (const [id, entry] of entries) if (!keep(id, entry.retryAt)) entries.delete(id);
    },
  };
}

const PREEMPTION_IDLE_SQL = (sql: Database["client"] | DatabaseTransaction) => sql`(
  (w.kind='personal' AND NOT EXISTS(
    SELECT 1 FROM kabiro.workspace_coding_session s
    WHERE (s.workspace_id=a.workspace_id OR s.runtime_attempt_id=a.id)
      AND (s.state='working' OR s.active_prompt_id IS NOT NULL)))
  OR (a.isolated_kind='staging' AND a.workspace_id IS NULL AND NOT EXISTS(
    SELECT 1 FROM kabiro.change c WHERE c.project_id=a.project_id AND (c.state='delivering'
      OR (c.staging_promotion->>'state' IN ('pending','starting')
        AND (c.staging_promotion->>'replacementRuntimeAttemptId'=a.id::text OR c.staging_promotion->>'previousRuntimeAttemptId'=a.id::text)))))
  OR (w.kind='ticket'
    AND NOT EXISTS(SELECT 1 FROM kabiro.agent_turn t WHERE t.change_id=a.change_id AND t.state IN ('pending','dispatching','running','uncertain'))
    AND NOT EXISTS(SELECT 1 FROM kabiro.change s WHERE (s.id=a.change_id OR s.session_runtime_attempt_id=a.id) AND (s.session_stop_pending OR s.session_state IN ('starting','working')))
    AND (NOT EXISTS(SELECT 1 FROM kabiro.verification v WHERE v.change_id=a.change_id AND v.state IN ('pending','runner-starting','running'))
      OR EXISTS(SELECT 1 FROM kabiro.verification v JOIN kabiro.runtime_attempt vr ON vr.id=v.runtime_attempt_id
        WHERE v.change_id=a.change_id AND v.state IN ('pending','runner-starting') AND vr.state='starting' AND vr.meta->>'computeWaitReason'='compute-capacity'))
    AND NOT EXISTS(SELECT 1 FROM kabiro.candidate_review r WHERE r.change_id=a.change_id AND r.state IN ('pending','running')))
)`;

async function restorePausingAttempt(database: Database, attemptID: string): Promise<boolean> {
  const restored = await database.db
    .update(runtimeAttempt)
    .set({ state: "ready", failure: null, updatedAt: expression`now()` })
    .where(and(eq(runtimeAttempt.id, attemptID), eq(runtimeAttempt.state, "pausing")))
    .returning({ id: runtimeAttempt.id });
  if (restored.length === 0) return false;
  await notifyRuntimeAttemptById(database.db, attemptID);
  return true;
}

async function runWithOwnerSingleflight<T>(
  ownerID: string | null,
  mode: "blocking" | "try",
  work: () => Promise<T>,
  fallback: T,
): Promise<T> {
  if (!ownerID) return work();
  if (mode === "blocking") return withRuntimeSingleflight(`runtime:${ownerID}`, work);
  const probe = await withTryRuntimeSingleflight(`runtime:${ownerID}`, work);
  return probe.acquired ? probe.value : fallback;
}

async function claimAndPauseAttempt(
  database: Database,
  input: {
    attemptID: string;
    ownerID: string | null;
    singleflight: "blocking" | "try";
    hub?: IdleHub | undefined;
    precheck?: () => boolean;
    lockAndCheckIdle: (tx: DatabaseTransaction) => Promise<boolean>;
    claimHub: () => { allowed: boolean; claimed: boolean };
    executePause: () => Promise<unknown>;
    alwaysReleaseOnPauseError?: boolean;
  },
): Promise<boolean> {
  const { attemptID, hub } = input;
  if (input.precheck && !input.precheck()) return false;
  let claimed = false;
  const recorded = await runWithOwnerSingleflight(
    input.ownerID,
    input.singleflight,
    async () => {
      try {
        return await database.client.begin(async (tx) => {
          if (!(await input.lockAndCheckIdle(tx))) return false;
          const hubClaim = input.claimHub();
          if (!hubClaim.allowed) return false;
          claimed = hubClaim.claimed;
          const pausing = await drizzleTransaction(tx)
            .update(runtimeAttempt)
            .set({ state: "pausing", updatedAt: expression`now()` })
            .where(and(eq(runtimeAttempt.id, attemptID), eq(runtimeAttempt.state, "ready")))
            .returning({ id: runtimeAttempt.id });
          if (pausing.length === 0) return false;
          await notifyRuntimeAttemptById(tx, attemptID);
          return true;
        });
      } catch (cause) {
        if (claimed) hub?.releaseIdle(attemptID);
        throw cause;
      }
    },
    false,
  );
  if (!recorded) {
    if (claimed) hub?.releaseIdle(attemptID);
    return false;
  }
  const wasConnected = hub?.connected ? hub.connected(attemptID) : false;
  try {
    await input.executePause();
    return true;
  } catch (cause) {
    if (input.alwaysReleaseOnPauseError) {
      try {
        if (wasConnected && hub?.connected?.(attemptID))
          await restorePausingAttempt(database, attemptID);
      } finally {
        if (claimed) hub?.releaseIdle(attemptID);
      }
    } else if (hub?.connected?.(attemptID) && (await restorePausingAttempt(database, attemptID))) {
      hub.releaseIdle(attemptID);
    }
    throw cause;
  }
}

export type IdlePreemptHandler = (excludeAttemptID: string) => Promise<boolean>;
const hubIdlePreempters = new WeakMap<RuntimeHub, IdlePreemptHandler>();

export const registerRuntimeIdlePreempter = (hub: RuntimeHub, preemptIdle: IdlePreemptHandler) => {
  hubIdlePreempters.set(hub, preemptIdle);
};
export const isResourceExhaustedError = (cause: unknown): cause is SubstrateRPCError =>
  cause instanceof SubstrateRPCError && cause.code === "ResourceExhausted";

/** Executes ResumeActor and, on ResourceExhausted for a preemptable target, suspends an idle sandbox and retries. */
export async function resumeWithIdlePreemption(
  call: () => Promise<unknown>,
  attemptID: string,
  canPreempt: boolean,
  hub: RuntimeHub,
): Promise<void> {
  const preemptIdle = hubIdlePreempters.get(hub);
  for (let attempt = 0; ; attempt++) {
    try {
      await call();
      return;
    } catch (cause) {
      if (
        attempt >= 2 ||
        !canPreempt ||
        !preemptIdle ||
        !isResourceExhaustedError(cause) ||
        !(await preemptIdle(attemptID).catch(() => false))
      )
        throw cause;
    }
  }
}

export type CapacityPreemptionController = {
  pause(
    attemptID: string,
    options?: { durability?: "asynchronous" | "synchronous" },
  ): Promise<unknown>;
};
export type CapacityPreemptionOptions = {
  hub?: IdleHub | undefined;
  personalIdleMS?: number | undefined;
  personalQuietMS?: number | undefined;
  stagingIdleMS?: number | undefined;
  stagingQuietMS?: number | undefined;
  ticketIdleMS?: number | undefined;
  ticketQuietMS?: number | undefined;
};

export async function preemptIdleAttemptForCapacity(
  database: Database,
  controller: CapacityPreemptionController,
  excludeAttemptID: string,
  options?: CapacityPreemptionOptions,
): Promise<boolean> {
  const sql = database.client;
  const rows = await sql<
    {
      id: string;
      workspaceID: string | null;
      isolatedOwnerID: string | null;
      changeID: string | null;
      isolatedKind: string | null;
      workspaceKind: string | null;
      lastActivityAt: Date;
    }[]
  >`
    SELECT a.id, a.workspace_id AS "workspaceID", a.isolated_owner_id AS "isolatedOwnerID",
      a.change_id AS "changeID", a.isolated_kind AS "isolatedKind", w.kind AS "workspaceKind",
      COALESCE(a.updated_at, a.ready_at, a.created_at) AS "lastActivityAt"
    FROM kabiro.runtime_attempt a
    LEFT JOIN kabiro.development_workspace w ON w.id=a.workspace_id
    WHERE a.state='ready' AND a.id<>${excludeAttemptID} AND a.deleted_at IS NULL
      AND ${PREEMPTION_IDLE_SQL(sql)}
    LIMIT 32`;

  const candidates = rankIdlePreemptionCandidates(
    rows.flatMap((row): IdlePreemptionCandidate[] => {
      const kind: IdlePreemptionKind | null =
        row.workspaceKind === "personal"
          ? "personal"
          : row.isolatedKind === "staging"
            ? "staging"
            : row.workspaceKind === "ticket"
              ? "ticket"
              : null;
      return kind ? [{ ...row, kind }] : [];
    }),
    excludeAttemptID,
  );
  const windows: Record<IdlePreemptionKind, [number, number]> = {
    personal: [options?.personalIdleMS ?? 30_000, options?.personalQuietMS ?? 10_000],
    staging: [options?.stagingIdleMS ?? 5_000, options?.stagingQuietMS ?? 3_000],
    ticket: [options?.ticketIdleMS ?? 30_000, options?.ticketQuietMS ?? 0],
  };

  for (const candidate of candidates) {
    try {
      const paused = await claimAndPauseAttempt(database, {
        attemptID: candidate.id,
        ownerID: candidate.workspaceID ?? candidate.isolatedOwnerID ?? null,
        singleflight: "try",
        hub: options?.hub,
        lockAndCheckIdle: async (tx) => {
          const [locked] = await tx<{ id: string }[]>`
            SELECT id FROM kabiro.runtime_attempt
            WHERE id=${candidate.id} AND state='ready' AND deleted_at IS NULL FOR UPDATE SKIP LOCKED`;
          if (!locked) return false;
          const [stillIdle] = await tx<{ id: string }[]>`
            SELECT a.id FROM kabiro.runtime_attempt a
            LEFT JOIN kabiro.development_workspace w ON w.id=a.workspace_id
            WHERE a.id=${candidate.id} AND ${PREEMPTION_IDLE_SQL(tx)}`;
          return Boolean(stillIdle);
        },
        claimHub: () => {
          const hub = options?.hub;
          if (!hub) return { allowed: true, claimed: false };
          if (hub.connected?.(candidate.id) === false) return { allowed: false, claimed: false };
          const [idleMS, quietMS] = windows[candidate.kind];
          const claimed = hub.claimIdle(candidate.id, idleMS, quietMS);
          return { allowed: claimed, claimed };
        },
        executePause: () => controller.pause(candidate.id, { durability: "asynchronous" }),
        alwaysReleaseOnPauseError: true,
      });
      if (paused) return true;
    } catch (cause) {
      reportFailure("Idle capacity preemption failed")(cause);
    }
  }
  return false;
}

// Activity stays in memory. Restart starts a new grace; it never stores user heartbeats.
export function createIdleCompute(
  database: Database,
  hub: IdleHub,
  runtimes: {
    pause(attemptID: string): Promise<unknown>;
    recoverAttempt?(attemptID: string): Promise<unknown>;
  },
  idleMS = executionIdleMS(process.env),
  quietMS = Math.min(executionQuietMS(process.env), idleMS),
  reviewMS = executionReviewMS(process.env),
  onSweep?: () => Promise<unknown>,
) {
  const stalledPauseBackoff = createExponentialBackoffMap();
  let running: Promise<boolean> | null = null;
  let timer: ReturnType<typeof setInterval> | undefined;
  let closed = false;
  let after: string | null = null;

  const pauseIdleCandidate = (attempt: {
    id: string;
    workspaceID: string;
    changeID: string | null;
  }) =>
    claimAndPauseAttempt(database, {
      attemptID: attempt.id,
      ownerID: attempt.workspaceID,
      singleflight: "blocking",
      hub,
      precheck: () => !hub.isIdleCandidate || hub.isIdleCandidate(attempt.id, idleMS, quietMS),
      lockAndCheckIdle: async (tx) => {
        if (attempt.changeID) {
          await tx`SELECT c.id FROM kabiro.change c JOIN kabiro.ticket t ON t.id=c.ticket_id WHERE c.id=${attempt.changeID} FOR UPDATE OF c, t`;
        }
        const [current] = await tx<{ state: string }[]>`
          SELECT state FROM kabiro.runtime_attempt WHERE id=${attempt.id} FOR UPDATE`;
        if (current?.state !== "ready") return false;
        const [idle] = await tx<{ id: string }[]>`
          SELECT a.id FROM kabiro.runtime_attempt a
          WHERE a.id=${attempt.id}
            AND NOT EXISTS(SELECT 1 FROM kabiro.agent_turn t WHERE t.change_id=a.change_id AND t.state IN ('pending','dispatching','running','uncertain'))
            AND NOT EXISTS(SELECT 1 FROM kabiro.change s WHERE s.id=a.change_id AND (s.session_stop_pending OR s.session_state IN ('starting','working')))
            AND NOT (${reviewMS > 0}
              AND (EXISTS(SELECT 1 FROM kabiro.verification v WHERE v.change_id=a.change_id AND (v.state IN ('pending','runner-starting','running') OR v.updated_at > now() - make_interval(secs => ${reviewMS / 1000})))
                OR EXISTS(SELECT 1 FROM kabiro.change c WHERE c.id=a.change_id AND c.head_sha IS NOT NULL AND c.failure IS NULL
                  AND COALESCE((c.meta->>'committedAt')::timestamptz, c.session_updated_at, c.created_at) > now() - make_interval(secs => ${reviewMS / 1000})))
              AND NOT EXISTS(SELECT 1 FROM kabiro.verification v JOIN kabiro.runtime_attempt vr ON vr.id=v.runtime_attempt_id
                WHERE v.change_id=a.change_id AND v.state IN ('pending','runner-starting') AND vr.state='starting' AND vr.meta->>'computeWaitReason'='compute-capacity'))`;
        return Boolean(idle);
      },
      claimHub: () => {
        const claimed = hub.claimIdle(attempt.id, idleMS, quietMS);
        return { allowed: claimed, claimed };
      },
      executePause: () => runtimes.pause(attempt.id),
    });

  async function reconcileStalledPauses(
    recordError: (label: string, cause: unknown) => void,
  ): Promise<boolean> {
    const stalled = await database.client<{ id: string; ownerID: string | null }[]>`
      SELECT id, COALESCE(workspace_id, isolated_owner_id) AS "ownerID"
      FROM kabiro.runtime_attempt
      WHERE (workspace_id IS NOT NULL OR isolated_kind='staging') AND state='pausing'
        AND updated_at < now() - interval '180 seconds'
      ORDER BY updated_at ASC LIMIT 16`;
    const activeIDs = new Set(stalled.map((item) => item.id));
    stalledPauseBackoff.prune((id) => activeIDs.has(id));
    const now = Date.now();
    let worked = false;
    for (const attempt of stalled) {
      if (closed) return worked;
      if (stalledPauseBackoff.isBlocked(attempt.id, now)) continue;
      const stillStalled = await runWithOwnerSingleflight(
        attempt.ownerID,
        "try",
        async () => {
          const [cur] = await database.client<
            { state: string }[]
          >`SELECT state FROM kabiro.runtime_attempt WHERE id=${attempt.id}`;
          return cur?.state === "pausing";
        },
        false,
      );
      if (!stillStalled) continue;
      worked = true;
      try {
        await (runtimes.recoverAttempt
          ? runtimes.recoverAttempt(attempt.id)
          : runtimes.pause(attempt.id));
        stalledPauseBackoff.clear(attempt.id);
      } catch (cause) {
        stalledPauseBackoff.recordFailure(attempt.id);
        recordError("Interrupted pause reconciliation failed", cause);
      }
    }
    return worked;
  }

  async function runOptionalSweep(recordError: (label: string, cause: unknown) => void) {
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
    const candidates = await database.client<
      { id: string; workspaceID: string; changeID: string | null }[]
    >`
      SELECT id, workspace_id AS "workspaceID", change_id AS "changeID"
      FROM kabiro.runtime_attempt
      WHERE workspace_id IS NOT NULL AND state='ready' ${after ? database.client`AND id > ${after}` : database.client``}
      ORDER BY id ASC LIMIT 64`;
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
    let pausedAny = false;
    for (const attempt of candidates) {
      if (closed) break;
      try {
        if (await pauseIdleCandidate(attempt)) pausedAny = true;
      } catch (cause) {
        recordError("Idle compute candidate failed", cause);
      }
    }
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
