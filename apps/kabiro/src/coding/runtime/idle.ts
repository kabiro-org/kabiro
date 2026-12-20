import { sql as expression } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { activeRuns } from "../../agents/active-runs";
import { withRuntimeSingleflight } from "../../platform/installation/maintenance";
import { reportFailure } from "../../platform/server/failure-log";
import { runBounded } from "../../shared/run-bounded";
import type { RuntimeHub } from "./hub";

type Database = ReturnType<typeof createDatabase>;
type Env = Readonly<Record<string, string | undefined>>;
type IdleHub = Pick<RuntimeHub, "isIdle"> &
  Partial<Pick<RuntimeHub, "hasConnectedAttempts" | "watchIdle">>;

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
      ? expression`AND NOT (EXISTS(SELECT 1 FROM kabiro.verification v WHERE v.ticket_id = w.ticket_id AND (v.state IN ('pending', 'runner-starting', 'running') OR v.updated_at > now() - make_interval(secs => ${reviewSec})))
        OR EXISTS(SELECT 1 FROM kabiro.ticket t WHERE t.id = w.ticket_id AND t.head_sha IS NOT NULL AND t.delivery_error IS NULL AND t.updated_at > now() - make_interval(secs => ${reviewSec})))`
      : expression``;
  return expression`((w.kind = 'personal' AND NOT EXISTS(SELECT 1 FROM kabiro.workspace_coding_session s WHERE s.workspace_id = w.id AND (s.state = 'working' OR s.active_prompt_id IS NOT NULL)))
    OR (w.kind = 'ticket' ${reviewGuard}))`;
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
  let closed = false;
  let after: string | null = null;
  const activeChecks = new Set<Promise<void>>();
  const pause = (id: string) => (runtimes.pauseUnlocked ?? runtimes.pause)(id);
  const idlePredicate = periodicIdleSQL(reviewMS);

  async function pauseIfStillIdle(workspaceID: string): Promise<boolean> {
    if (!hub.isIdle(workspaceID, idleMS, quietMS)) return false;
    return withRuntimeSingleflight(`runtime:${workspaceID}`, async () => {
      const [stillIdle] = await database.db.execute<{ id: string; ticketID: string | null }>(
        expression`
          SELECT w.id, w.ticket_id AS "ticketID" FROM kabiro.workspace w
          WHERE w.id = ${workspaceID} AND w.state = 'ready' AND ${idlePredicate}`,
      );
      if (
        !stillIdle ||
        (stillIdle.ticketID && activeRuns.byTicket(stillIdle.ticketID)) ||
        !hub.isIdle(workspaceID, idleMS, quietMS)
      )
        return false;
      await pause(workspaceID);
      return true;
    });
  }

  async function reconcileOne(workspaceID: string): Promise<boolean> {
    if (!idleMS || closed || !hub.isIdle(workspaceID, idleMS, quietMS)) return false;
    const [row] = await database.db.execute<{ id: string; ticketID: string | null }>(expression`
      SELECT w.id, w.ticket_id AS "ticketID" FROM kabiro.workspace w
      WHERE w.id = ${workspaceID} AND w.kind IN ('personal', 'ticket') AND w.state = 'ready' AND ${idlePredicate}
      LIMIT 1`);
    if (!row || (row.ticketID && activeRuns.byTicket(row.ticketID))) return false;
    return pauseIfStillIdle(row.id);
  }

  async function reconcile(): Promise<boolean> {
    if (!idleMS || closed) return false;
    if (hub.hasConnectedAttempts && !hub.hasConnectedAttempts()) {
      after = null;
      return false;
    }
    const candidates = await database.db.execute<{ id: string; ticketID: string | null }>(
      expression`
        SELECT w.id, w.ticket_id AS "ticketID" FROM kabiro.workspace w
        WHERE w.kind IN ('personal', 'ticket') AND w.state = 'ready'
          ${after ? expression`AND w.id > ${after}` : expression``} AND ${idlePredicate}
        ORDER BY w.id ASC LIMIT 64`,
    );
    after = candidates.length === 64 ? (candidates.at(-1)?.id ?? null) : null;
    let firstError: unknown;
    let [hasError, pausedAny] = [false, false];
    await runBounded(
      candidates,
      8,
      async (ws) => {
        if (ws.ticketID && activeRuns.byTicket(ws.ticketID)) return;
        try {
          if (await pauseIfStillIdle(ws.id)) pausedAny = true;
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

  const unwatchIdle =
    idleMS > 0 && hub.watchIdle
      ? hub.watchIdle(idleMS, quietMS, (workspaceID) => {
          if (closed) return Promise.resolve(false);
          const p = reconcileOne(workspaceID).catch((cause) => {
            reportFailure("Idle compute candidate failed")(cause);
            return false;
          });
          const tracked = p.then(() => undefined).finally(() => activeChecks.delete(tracked));
          activeChecks.add(tracked);
          return p;
        })
      : () => {};

  return {
    sweep: (): Promise<boolean> =>
      (running ??= reconcile().finally(() => {
        running = null;
      })),
    reconcileOne,
    start() {},
    async close() {
      closed = true;
      unwatchIdle();
      await Promise.allSettled([running, ...activeChecks]);
    },
  };
}
