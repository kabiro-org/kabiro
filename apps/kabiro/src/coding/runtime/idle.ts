import {
  and,
  asc,
  eq,
  exists,
  inArray,
  isNotNull,
  isNull,
  not,
  or,
  sql as expression,
} from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { ticket, verification, workspace, workspaceCodingSession } from "#db/schema";
import { activeRuns } from "../../agents/active-runs";
import { reportFailure } from "../../platform/server/failure-log";
import { runBounded } from "../../shared/run-bounded";
import { withRuntimeSingleflight } from "../../shared/singleflight";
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
  const activeChecks = new Set<Promise<void>>();
  const pause = (id: string) => (runtimes.pauseUnlocked ?? runtimes.pause)(id);
  const reviewSec = reviewMS / 1000;
  const recentWindow = expression`now() - make_interval(secs => ${reviewSec})`;
  const idleWhere = () =>
    and(
      inArray(workspace.kind, ["personal", "ticket"]),
      eq(workspace.state, "ready"),
      or(
        and(
          eq(workspace.kind, "personal"),
          not(
            exists(
              database.db
                .select({ one: expression`1` })
                .from(workspaceCodingSession)
                .where(
                  and(
                    eq(workspaceCodingSession.workspaceId, workspace.id),
                    or(
                      eq(workspaceCodingSession.state, "working"),
                      isNotNull(workspaceCodingSession.activePromptId),
                    ),
                  ),
                ),
            ),
          ),
        ),
        and(
          eq(workspace.kind, "ticket"),
          reviewSec > 0
            ? not(
                or(
                  exists(
                    database.db
                      .select({ one: expression`1` })
                      .from(verification)
                      .where(
                        and(
                          eq(verification.ticketId, workspace.ticketId),
                          or(
                            inArray(verification.state, ["pending", "runner-starting", "running"]),
                            expression`${verification.updatedAt} > ${recentWindow}`,
                          ),
                        ),
                      ),
                  ),
                  exists(
                    database.db
                      .select({ one: expression`1` })
                      .from(ticket)
                      .where(
                        and(
                          eq(ticket.id, workspace.ticketId),
                          isNotNull(ticket.headSha),
                          isNull(ticket.deliveryError),
                          expression`${ticket.updatedAt} > ${recentWindow}`,
                        ),
                      ),
                  ),
                ),
              )
            : undefined,
        ),
      ),
    );

  async function pauseIfIdle(workspaceID: string): Promise<boolean> {
    if (!idleMS || closed || !hub.isIdle(workspaceID, idleMS, quietMS)) return false;
    return withRuntimeSingleflight(`runtime:${workspaceID}`, async () => {
      const [row] = await database.db
        .select({ id: workspace.id, ticketID: workspace.ticketId })
        .from(workspace)
        .where(and(eq(workspace.id, workspaceID), idleWhere()));
      if (
        !row ||
        (row.ticketID && activeRuns.byTicket(row.ticketID)) ||
        !hub.isIdle(workspaceID, idleMS, quietMS)
      )
        return false;
      await pause(workspaceID);
      return true;
    });
  }

  async function reconcile(): Promise<boolean> {
    if (!idleMS || closed || (hub.hasConnectedAttempts && !hub.hasConnectedAttempts()))
      return false;
    const candidates = await database.db
      .select({ id: workspace.id, ticketID: workspace.ticketId })
      .from(workspace)
      .where(idleWhere())
      .orderBy(asc(workspace.id))
      .limit(64);
    let firstError: unknown;
    let [hasError, pausedAny] = [false, false];
    await runBounded(
      candidates,
      8,
      async (ws) => {
        if (ws.ticketID && activeRuns.byTicket(ws.ticketID)) return;
        try {
          if (await pauseIfIdle(ws.id)) pausedAny = true;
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
      ? hub.watchIdle(idleMS, quietMS, (id) => {
          if (closed) return Promise.resolve(false);
          const p = pauseIfIdle(id).catch((cause) => {
            reportFailure("Idle compute candidate failed")(cause);
            return false;
          });
          const tracked = p.then(() => undefined).finally(() => activeChecks.delete(tracked));
          activeChecks.add(tracked);
          return p;
        })
      : () => {};

  return {
    sweep: () =>
      (running ??= reconcile().finally(() => {
        running = null;
      })),
    start() {},
    async close() {
      closed = true;
      unwatchIdle();
      await Promise.allSettled([running, ...activeChecks]);
    },
  };
}
