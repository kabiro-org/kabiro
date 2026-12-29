import {
  and,
  eq,
  exists,
  sql as expression,
  inArray,
  isNotNull,
  isNull,
  not,
  or,
} from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { ticket, verification, workspace, workspaceCodingSession } from "#db/schema";
import { activeRuns } from "../../agents/active-runs";
import { reportFailure } from "../../platform/server/failure-log";
import { withRuntimeSingleflight } from "../../shared/singleflight";
import type { RuntimeHub } from "./hub";

type Database = ReturnType<typeof createDatabase>;
type Env = Readonly<Record<string, string | undefined>>;
type IdleHub = Pick<RuntimeHub, "isIdle"> & Partial<Pick<RuntimeHub, "watchIdle">>;

function minutes(env: Env, name: string, fallback: string) {
  const raw = env[name] ?? fallback;
  if (!/^\d+$/.test(raw) || Number(raw) > 1440) throw new Error(`${name} requires 0–1440 minutes`);
  return Number(raw) * 60_000;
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
    pauseIfIdle?(attemptID: string, check: () => Promise<boolean>): Promise<boolean>;
  },
  idleMS = executionIdleMS(process.env),
  quietMS = Math.min(executionQuietMS(process.env), idleMS),
  reviewMS = executionReviewMS(process.env),
) {
  let closed = false;
  const inflight = new Map<string, Promise<boolean>>();
  const reviewSec = reviewMS / 1000;
  const recentWindow = expression`now() - make_interval(secs => ${reviewSec})`;
  const db = database.db;

  const isIdleWorkspace = (workspaceID: string) =>
    and(
      eq(workspace.id, workspaceID),
      inArray(workspace.kind, ["personal", "ticket"]),
      or(
        and(
          eq(workspace.kind, "personal"),
          not(
            exists(
              db
                .select({ one: expression`1` })
                .from(workspaceCodingSession)
                .where(
                  and(
                    eq(workspaceCodingSession.workspaceId, workspace.id),
                    isNotNull(workspaceCodingSession.admission),
                  ),
                ),
            ),
          ),
        ),
        and(
          eq(workspace.kind, "ticket"),
          not(
            exists(
              db
                .select({ one: expression`1` })
                .from(ticket)
                .where(and(eq(ticket.id, workspace.ticketId), isNotNull(ticket.codingAdmission))),
            ),
          ),
          reviewSec > 0
            ? not(
                or(
                  exists(
                    db
                      .select({ one: expression`1` })
                      .from(verification)
                      .where(
                        and(
                          eq(verification.ticketId, workspace.ticketId),
                          or(
                            and(isNull(verification.cancelledAt), isNull(verification.completedAt)),
                            expression`${verification.updatedAt} > ${recentWindow}`,
                          ),
                        ),
                      ),
                  ),
                  exists(
                    db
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

  function check(workspaceID: string): Promise<boolean> {
    if (!idleMS || closed || !hub.isIdle(workspaceID, idleMS, quietMS))
      return Promise.resolve(false);
    const existing = inflight.get(workspaceID);
    if (existing) return existing;
    const isStillIdle = async () => {
      const [row] = await db
        .select({ id: workspace.id, ticketID: workspace.ticketId })
        .from(workspace)
        .where(isIdleWorkspace(workspaceID));
      return Boolean(
        row &&
          !(row.ticketID && activeRuns.byTicket(row.ticketID)) &&
          hub.isIdle(workspaceID, idleMS, quietMS),
      );
    };
    const task = (
      runtimes.pauseIfIdle
        ? runtimes.pauseIfIdle(workspaceID, isStillIdle)
        : withRuntimeSingleflight(`runtime:${workspaceID}`, async () => {
            if (!(await isStillIdle())) return false;
            await runtimes.pause(workspaceID);
            return true;
          })
    ).finally(() => {
      if (inflight.get(workspaceID) === task) inflight.delete(workspaceID);
    });
    inflight.set(workspaceID, task);
    return task;
  }

  const unwatchIdle =
    idleMS > 0 && hub.watchIdle
      ? hub.watchIdle(idleMS, quietMS, (id) =>
          check(id).catch((cause) => {
            reportFailure("Idle compute candidate failed")(cause);
            return false;
          }),
        )
      : () => {};

  return {
    check,
    async close() {
      closed = true;
      unwatchIdle();
      await Promise.allSettled([...inflight.values()]);
    },
  };
}
