import type { createDatabase, DatabaseTransaction } from "#db/client";
import { SubstrateRPCError } from "#runtime-kubernetes/substrate-control";
import {
  withRuntimeSingleflight,
  withTryRuntimeSingleflight,
} from "../../platform/installation/maintenance";
import { reportFailure } from "../../platform/server/failure-log";
import { runBounded } from "../../shared/run-bounded";
import type { RuntimeHub } from "./hub";

type Database = ReturnType<typeof createDatabase>;
type Env = Readonly<Record<string, string | undefined>>;
type IdleHub = Pick<RuntimeHub, "claimIdle" | "releaseIdle"> &
  Partial<Pick<RuntimeHub, "connected" | "isIdleCandidate">>;
type IdlePreemptionKind = "personal" | "staging" | "ticket";
export type IdlePreemptHandler = (excludeAttemptID: string) => Promise<boolean>;

function minutes(env: Env, name: string, fallback: string) {
  const configured = env[name] ?? fallback;
  if (!/^\d+$/.test(configured) || Number(configured) > 1440)
    throw new Error(`${name} requires 0–1440 minutes`);
  return Number(configured) * 60_000;
}

export const executionIdleMS = (env: Env) => minutes(env, "KABIRO_EXECUTION_IDLE_MINUTES", "15");
export const executionQuietMS = (env: Env) =>
  Math.min(minutes(env, "KABIRO_EXECUTION_QUIET_MINUTES", "5"), executionIdleMS(env));
export const executionReviewMS = (env: Env) =>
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
const timestampMS = (v: Date | string | number) => {
  const n = typeof v === "number" ? v : v instanceof Date ? v.getTime() : Date.parse(v);
  return Number.isFinite(n) ? n : 0;
};

export function rankIdlePreemptionCandidates<T extends IdlePreemptionCandidate>(
  candidates: readonly T[],
  excludeAttemptID: string,
): T[] {
  return candidates
    .filter((c) => c.id !== excludeAttemptID)
    .sort(
      (a, b) =>
        PREEMPTION_KIND_PRIORITY[a.kind] - PREEMPTION_KIND_PRIORITY[b.kind] ||
        timestampMS(a.lastActivityAt) - timestampMS(b.lastActivityAt) ||
        a.id.localeCompare(b.id),
    );
}

/** Unified SQL idle predicate shared by periodic idle sweeps and capacity preemption. */
function idleAttemptSQL(
  sql: Database["client"] | DatabaseTransaction,
  opts: { includeStaging: boolean; reviewMS?: number },
) {
  const reviewSec = (opts.reviewMS ?? 0) / 1000;
  const capacityBlockedVerification = sql`EXISTS(
    SELECT 1 FROM kabiro.verification v JOIN kabiro.runtime_attempt vr ON vr.id=v.runtime_attempt_id
    WHERE v.change_id=a.change_id AND v.state IN ('pending','runner-starting')
      AND vr.state='starting' AND vr.meta->>'computeWaitReason'='compute-capacity')`;
  const ticketReviewBusy =
    reviewSec > 0
      ? sql`AND NOT (
          (EXISTS(SELECT 1 FROM kabiro.verification v WHERE v.change_id=a.change_id
              AND (v.state IN ('pending','runner-starting','running') OR v.updated_at > now() - make_interval(secs => ${reviewSec})))
            OR EXISTS(SELECT 1 FROM kabiro.change c WHERE c.id=a.change_id AND c.head_sha IS NOT NULL AND c.failure IS NULL
              AND COALESCE((c.meta->>'committedAt')::timestamptz, c.session_updated_at, c.created_at) > now() - make_interval(secs => ${reviewSec})))
          AND NOT ${capacityBlockedVerification})`
      : sql`AND (NOT EXISTS(SELECT 1 FROM kabiro.verification v WHERE v.change_id=a.change_id AND v.state IN ('pending','runner-starting','running'))
          OR ${capacityBlockedVerification})
          AND NOT EXISTS(SELECT 1 FROM kabiro.candidate_review r WHERE r.change_id=a.change_id AND r.state IN ('pending','running'))`;
  const stagingBranch = opts.includeStaging
    ? sql`OR (a.isolated_kind='staging' AND a.workspace_id IS NULL AND NOT EXISTS(
        SELECT 1 FROM kabiro.change c WHERE c.project_id=a.project_id AND (c.state='delivering'
          OR (c.staging_promotion->>'state' IN ('pending','starting')
            AND (c.staging_promotion->>'replacementRuntimeAttemptId'=a.id::text
              OR c.staging_promotion->>'previousRuntimeAttemptId'=a.id::text)))))`
    : sql``;
  return sql`(
    (w.kind='personal' AND NOT EXISTS(
      SELECT 1 FROM kabiro.workspace_coding_session s
      WHERE (s.workspace_id=a.workspace_id OR s.runtime_attempt_id=a.id)
        AND (s.state='working' OR s.active_prompt_id IS NOT NULL)))
    ${stagingBranch}
    OR (w.kind='ticket'
      AND NOT EXISTS(SELECT 1 FROM kabiro.agent_turn t WHERE t.change_id=a.change_id AND t.state IN ('pending','dispatching','running'))
      AND NOT EXISTS(SELECT 1 FROM kabiro.change s WHERE (s.id=a.change_id OR s.session_runtime_attempt_id=a.id) AND (s.session_stop_pending OR s.session_state IN ('starting','working')))
      ${ticketReviewBusy})
  )`;
}

async function claimAndPauseAttempt(
  database: Database,
  input: {
    attemptID: string;
    ownerID: string | null;
    singleflight: "blocking" | "try";
    hub?: IdleHub | undefined;
    precheck?: () => boolean;
    claimInTx: (tx: DatabaseTransaction) => Promise<boolean>;
    claimHub: () => { allowed: boolean; claimed: boolean };
    executePause: () => Promise<unknown>;
  },
): Promise<boolean> {
  const { attemptID, hub } = input;
  if (input.precheck && !input.precheck()) return false;
  let claimed = false;
  const runClaim = async () => {
    try {
      return await database.client.begin(async (tx) => {
        if (!(await input.claimInTx(tx))) return false;
        const hubClaim = input.claimHub();
        if (!hubClaim.allowed) return false;
        claimed = hubClaim.claimed;
        return true;
      });
    } catch (cause) {
      if (claimed) hub?.releaseIdle(attemptID);
      throw cause;
    }
  };
  const admitted = !input.ownerID
    ? await runClaim()
    : input.singleflight === "blocking"
      ? await withRuntimeSingleflight(`runtime:${input.ownerID}`, runClaim)
      : await withTryRuntimeSingleflight(`runtime:${input.ownerID}`, runClaim).then((p) =>
          p.acquired ? p.value : false,
        );
  if (!admitted) {
    if (claimed) hub?.releaseIdle(attemptID);
    return false;
  }
  try {
    await input.executePause();
    return true;
  } catch (cause) {
    if (claimed) hub?.releaseIdle(attemptID);
    throw cause;
  }
}

export const isResourceExhaustedError = (cause: unknown): cause is SubstrateRPCError =>
  cause instanceof SubstrateRPCError && cause.code === "ResourceExhausted";

export async function resumeWithIdlePreemption(
  call: () => Promise<unknown>,
  attemptID: string,
  canPreempt: boolean,
  preemptIdle?: IdlePreemptHandler,
): Promise<void> {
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
  >`SELECT a.id, a.workspace_id AS "workspaceID", a.isolated_owner_id AS "isolatedOwnerID",
      a.change_id AS "changeID", a.isolated_kind AS "isolatedKind", w.kind AS "workspaceKind",
      COALESCE(a.updated_at, a.ready_at, a.created_at) AS "lastActivityAt"
    FROM kabiro.runtime_attempt a LEFT JOIN kabiro.development_workspace w ON w.id=a.workspace_id
    WHERE a.state='ready' AND a.id<>${excludeAttemptID} AND a.deleted_at IS NULL
      AND ${idleAttemptSQL(sql, { includeStaging: true })}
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
      const [idleMS, quietMS] = windows[candidate.kind];
      const paused = await claimAndPauseAttempt(database, {
        attemptID: candidate.id,
        ownerID: candidate.workspaceID ?? candidate.isolatedOwnerID ?? null,
        singleflight: "try",
        hub: options?.hub,
        precheck: () => {
          const hub = options?.hub;
          if (!hub) return true;
          if (hub.connected?.(candidate.id) === false) return false;
          return !hub.isIdleCandidate || hub.isIdleCandidate(candidate.id, idleMS, quietMS);
        },
        claimInTx: async (tx) => {
          const [locked] = await tx<{ id: string }[]>`
            SELECT id FROM kabiro.runtime_attempt
            WHERE id=${candidate.id} AND state='ready' AND deleted_at IS NULL FOR UPDATE SKIP LOCKED`;
          if (!locked) return false;
          const [stillIdle] = await tx<{ id: string }[]>`
            SELECT a.id FROM kabiro.runtime_attempt a LEFT JOIN kabiro.development_workspace w ON w.id=a.workspace_id
            WHERE a.id=${candidate.id} AND ${idleAttemptSQL(tx, { includeStaging: true })}`;
          return Boolean(stillIdle);
        },
        claimHub: () => {
          const hub = options?.hub;
          if (!hub) return { allowed: true, claimed: false };
          if (hub.connected?.(candidate.id) === false) return { allowed: false, claimed: false };
          const claimed = hub.claimIdle(candidate.id, idleMS, quietMS);
          return { allowed: claimed, claimed };
        },
        executePause: () => controller.pause(candidate.id, { durability: "asynchronous" }),
      });
      if (paused) return true;
    } catch (cause) {
      reportFailure("Idle capacity preemption failed")(cause);
    }
  }
  return false;
}

export function createIdleCompute(
  database: Database,
  hub: IdleHub,
  runtimes: { pause(attemptID: string): Promise<unknown> },
  idleMS = executionIdleMS(process.env),
  quietMS = Math.min(executionQuietMS(process.env), idleMS),
  reviewMS = executionReviewMS(process.env),
  onSweep?: () => Promise<unknown>,
) {
  let running: Promise<boolean> | null = null;
  let timer: ReturnType<typeof setInterval> | undefined;
  let closed = false;
  let after: string | null = null;

  const pauseIdleCandidate = (attempt: { id: string; workspaceID: string }) =>
    claimAndPauseAttempt(database, {
      attemptID: attempt.id,
      ownerID: attempt.workspaceID,
      singleflight: "blocking",
      hub,
      precheck: () => !hub.isIdleCandidate || hub.isIdleCandidate(attempt.id, idleMS, quietMS),
      claimInTx: async (tx) => {
        const [locked] = await tx<{ id: string }[]>`
          SELECT id FROM kabiro.runtime_attempt
          WHERE id=${attempt.id} AND state='ready' FOR UPDATE`;
        if (!locked) return false;
        const [idle] = await tx<{ id: string }[]>`
          SELECT a.id FROM kabiro.runtime_attempt a
          JOIN kabiro.development_workspace w ON w.id=a.workspace_id
          WHERE a.id=${attempt.id} AND ${idleAttemptSQL(tx, { includeStaging: false, reviewMS })}`;
        return Boolean(idle);
      },
      claimHub: () => {
        const claimed = hub.claimIdle(attempt.id, idleMS, quietMS);
        return { allowed: claimed, claimed };
      },
      executePause: () => runtimes.pause(attempt.id),
    });

  async function reconcile(): Promise<boolean> {
    if (!idleMS || closed) return false;
    const candidates = await database.client<{ id: string; workspaceID: string }[]>`
      SELECT id, workspace_id AS "workspaceID"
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
    await runBounded(
      candidates,
      8,
      async (attempt) => {
        try {
          if (await pauseIdleCandidate(attempt)) pausedAny = true;
        } catch (cause) {
          recordError("Idle compute candidate failed", cause);
        }
      },
      { shouldStop: () => closed },
    );
    let sweepAny = false;
    if (onSweep && !closed) {
      try {
        sweepAny = (await onSweep()) === true;
      } catch (cause) {
        recordError("Periodic compute cleanup sweep failed", cause);
      }
    }
    if (hasError) throw firstError;
    return pausedAny || sweepAny;
  }

  const sweep = (): Promise<boolean> =>
    (running ??= reconcile().finally(() => {
      running = null;
    }));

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
