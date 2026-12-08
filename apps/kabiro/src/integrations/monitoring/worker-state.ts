import { and, eq, gt, inArray, sql as query } from "drizzle-orm";
import { type createDatabase, drizzleTransaction } from "#db/client";
import { monitoringIncident } from "#db/schema";
import { CommandError } from "../../shared/command-error";
import type { InputClarification } from "../../agents/project-agent/api";
import { readTextBlob } from "../../platform/storage/objects";
import { ACTIVE_INCIDENT_STATES, monitoringAuthorityIn } from "./authority";

export type Database = ReturnType<typeof createDatabase>;
export type TransactionDb = ReturnType<typeof drizzleTransaction>;

export type IncidentState =
  | "queued"
  | "diagnosing"
  | "insufficient-context"
  | "not-application-defect"
  | "prepared"
  | "implementing"
  | "delivered"
  | "blocked"
  | "uncertain";

const BUSY_INCIDENT_STATES = ["diagnosing", "implementing"] as const;

export type Incident = {
  id: string;
  projectId: string;
  title: string;
  reference: string | null;
  context: string;
  ticketId: string | null;
  diagnosis: InputClarification | null;
};

export const incidentColumns = {
  id: monitoringIncident.id,
  projectId: monitoringIncident.projectId,
  title: monitoringIncident.title,
  reference: monitoringIncident.reference,
  context: query<string>`coalesce(${monitoringIncident.meta}->>'context', '')`,
  ticketId: monitoringIncident.ticketId,
  diagnosis: query<InputClarification | null>`${monitoringIncident.meta}->'diagnosis'`,
};

export function readIncidentContext(stored: string): Promise<string> {
  return readTextBlob(stored);
}

export const monitoringUsageId = (id: string) => `monitoring:${id}`;

export async function lockMonitoringProjectIn(db: TransactionDb, projectId: string): Promise<void> {
  await db.execute(
    query`SELECT pg_advisory_xact_lock(hashtextextended(${`monitoring-project:${projectId}`}, 0))`,
  );
}

export async function hasBusyProjectIncidentIn(
  db: TransactionDb,
  projectId: string,
): Promise<boolean> {
  const [busy] = await db
    .select({ id: monitoringIncident.id })
    .from(monitoringIncident)
    .where(
      and(
        eq(monitoringIncident.projectId, projectId),
        inArray(monitoringIncident.state, [...BUSY_INCIDENT_STATES]),
      ),
    )
    .limit(1);
  return Boolean(busy);
}

export async function requireOwnedDiagnosingIncidentIn(
  db: TransactionDb,
  incidentId: string,
  token: string,
  lostMessage: string,
): Promise<void> {
  const [owned] = await db
    .select({ id: monitoringIncident.id })
    .from(monitoringIncident)
    .where(
      and(
        eq(monitoringIncident.id, incidentId),
        eq(monitoringIncident.state, "diagnosing"),
        eq(monitoringIncident.ownerToken, token),
        gt(monitoringIncident.ownerExpiresAt, query`now()`),
      ),
    )
    .for("update");
  if (!owned) throw new CommandError("conflict", lostMessage);
}

export async function settleIncidentFailure(
  database: Database,
  id: string,
  reason: string,
  state: "blocked" | "uncertain" = "blocked",
  options: { token?: string; allowedFrom?: readonly IncidentState[] } = {},
): Promise<void> {
  const allowedFrom = options.allowedFrom ?? ACTIVE_INCIDENT_STATES;
  await database.db
    .update(monitoringIncident)
    .set({
      state,
      reason: reason.slice(0, 2_000),
      ownerToken: null,
      ownerExpiresAt: null,
      settledAt: query<Date>`now()`,
    })
    .where(
      and(
        eq(monitoringIncident.id, id),
        inArray(monitoringIncident.state, [...allowedFrom]),
        options.token === undefined ? undefined : eq(monitoringIncident.ownerToken, options.token),
      ),
    );
}

export function createIncidentLease(
  database: Database,
  incidentId: string,
  token: string,
  controller: AbortController,
) {
  const authorize = async () => {
    controller.signal.throwIfAborted();
    return database.client.begin(async (sql) => {
      const db = drizzleTransaction(sql);
      const authority = await monitoringAuthorityIn(database, sql, incidentId);
      await requireOwnedDiagnosingIncidentIn(
        db,
        incidentId,
        token,
        "Monitoring diagnosis lost execution ownership",
      );
      await db
        .update(monitoringIncident)
        .set({ ownerExpiresAt: query<Date>`now()+interval '2 minutes'` })
        .where(
          and(eq(monitoringIncident.id, incidentId), eq(monitoringIncident.ownerToken, token)),
        );
      return authority;
    });
  };
  let renewal: Promise<unknown> | undefined;
  const renewalTimer = setInterval(() => {
    if (renewal) return;
    renewal = authorize()
      .catch(() => controller.abort())
      .finally(() => {
        renewal = undefined;
      });
  }, 15_000);
  renewalTimer.unref();
  return {
    authorize,
    async stop() {
      clearInterval(renewalTimer);
      await renewal;
    },
  };
}
