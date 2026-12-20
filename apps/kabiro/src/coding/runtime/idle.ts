import { sql as expression } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { withRuntimeSingleflight } from "../../platform/installation/maintenance";
import { reportFailure } from "../../platform/server/failure-log";
import { runBounded } from "../../shared/run-bounded";
import type { RuntimeHub } from "./hub";

type Database = ReturnType<typeof createDatabase>;
type Env = Readonly<Record<string, string | undefined>>;
type IdleHub = Pick<RuntimeHub, "isIdle">;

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

function periodicIdleSQL(reviewMS: number) {
  const reviewSec = reviewMS / 1000;
  const reviewGuard =
    reviewSec > 0
      ? expression`AND NOT (
          EXISTS(SELECT 1 FROM kabiro.verification v WHERE v.change_id=a.change_id
            AND (v.state IN ('pending','runner-starting','running') OR v.updated_at > now() - make_interval(secs => ${reviewSec})))
          OR EXISTS(SELECT 1 FROM kabiro.change c WHERE c.id=a.change_id AND c.head_sha IS NOT NULL AND c.failure IS NULL
            AND COALESCE((c.meta->>'committedAt')::timestamptz, c.session_updated_at, c.created_at) > now() - make_interval(secs => ${reviewSec})))`
      : expression``;
  return expression`(
    (w.kind='personal' AND NOT EXISTS(
      SELECT 1 FROM kabiro.workspace_coding_session s
      WHERE (s.workspace_id=a.workspace_id OR s.runtime_attempt_id=a.id)
        AND (s.state='working' OR s.active_prompt_id IS NOT NULL)))
    OR (w.kind='ticket'
      AND NOT EXISTS(SELECT 1 FROM kabiro.agent_turn t WHERE t.change_id=a.change_id AND t.state IN ('pending','dispatching','running'))
      AND NOT EXISTS(SELECT 1 FROM kabiro.change s WHERE (s.id=a.change_id OR s.session_runtime_attempt_id=a.id) AND s.session_state IN ('starting','working'))
      ${reviewGuard})
  )`;
}

export function createIdleCompute(
  database: Database,
  hub: IdleHub,
  runtimes: {
    pause(attemptID: string): Promise<unknown>;
    pauseUnlocked?(attemptID: string): Promise<unknown>;
  },
  idleMS = executionIdleMS(process.env),
  quietMS = Math.min(executionQuietMS(process.env), idleMS),
  reviewMS = executionReviewMS(process.env),
) {
  let running: Promise<boolean> | null = null;
  let timer: ReturnType<typeof setInterval> | undefined;
  let closed = false;
  let after: string | null = null;
  const pause = (id: string) => (runtimes.pauseUnlocked ?? runtimes.pause)(id);
  const idlePredicate = periodicIdleSQL(reviewMS);

  async function reconcile(): Promise<boolean> {
    if (!idleMS || closed) return false;
    const candidates = await database.db.execute<{ id: string; workspaceID: string }>(expression`
      SELECT a.id, a.workspace_id AS "workspaceID"
      FROM kabiro.runtime_attempt a
      JOIN kabiro.development_workspace w ON w.id=a.workspace_id
      WHERE a.workspace_id IS NOT NULL AND a.state='ready'
        ${after ? expression`AND a.id > ${after}` : expression``}
        AND ${idlePredicate}
      ORDER BY a.id ASC LIMIT 64`);
    after = candidates.length === 64 ? (candidates.at(-1)?.id ?? null) : null;
    let firstError: unknown;
    let hasError = false;
    let pausedAny = false;
    await runBounded(
      candidates,
      8,
      async (attempt) => {
        if (!hub.isIdle(attempt.id, idleMS, quietMS)) return;
        try {
          const paused = await withRuntimeSingleflight(
            `runtime:${attempt.workspaceID}`,
            async () => {
              const [stillIdle] = await database.db.execute<{ id: string }>(expression`
                SELECT a.id FROM kabiro.runtime_attempt a JOIN kabiro.development_workspace w ON w.id=a.workspace_id
                WHERE a.id=${attempt.id} AND a.state='ready' AND ${idlePredicate}`);
              if (!stillIdle || !hub.isIdle(attempt.id, idleMS, quietMS)) return false;
              await pause(attempt.id);
              return true;
            },
          );
          if (paused) pausedAny = true;
        } catch (cause) {
          reportFailure("Idle compute candidate failed")(cause);
          if (!hasError) [hasError, firstError] = [true, cause];
        }
      },
      { shouldStop: () => closed },
    );
    if (hasError) throw firstError;
    return pausedAny;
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
