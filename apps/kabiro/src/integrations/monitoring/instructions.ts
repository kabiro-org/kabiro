import { and, eq, sql as expression, inArray } from "drizzle-orm";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { auditEvent, monitoringHook, monitoringIncident } from "#db/schema";
import { inputInstructions } from "#domain/conversation/monitoring";
import { CommandError } from "../../shared/command-error";
import {
  ACTIVE_INCIDENT_STATES,
  manageMonitoringIn,
  retainedInputAssignments,
  validateInputAssignmentsIn,
} from "./authority";

// Change only the saved task. Never renew a delegation, rotate a key, enable a
// Hook or reinterpret an admitted event as a request under different guidance.
export async function editInputInstructionsIn(
  database: ReturnType<typeof createDatabase>,
  sql: DatabaseTransaction,
  input: {
    hookId: string;
    policyId: string;
    version: number;
    instructions: string;
    revisionId: string;
    userId: string;
  },
) {
  const instructions = inputInstructions.parse(input.instructions);
  const db = drizzleTransaction(sql);
  const [hook] = await db
    .select({
      projectId: monitoringHook.projectId,
      policyId: monitoringHook.policyId,
      version: monitoringHook.version,
      delegatedBy: monitoringHook.delegatedBy,
      delegation: monitoringHook.delegation,
      instructions: monitoringHook.instructions,
      sourceAssignments: monitoringHook.sourceAssignments,
    })
    .from(monitoringHook)
    .where(eq(monitoringHook.id, input.hookId))
    .for("update");
  if (!hook) throw new CommandError("not-found", "Input not found");
  await manageMonitoringIn(sql, input.userId, hook.projectId, hook.delegation);
  await manageMonitoringIn(sql, hook.delegatedBy, hook.projectId, hook.delegation);
  if (hook.version !== input.version || hook.policyId !== input.policyId)
    throw new CommandError(
      "conflict",
      "Input instructions changed. Reload the exact current policy.",
    );
  if (hook.instructions === instructions)
    throw new CommandError("invalid", "The edit does not change the saved Input task.");
  const [busy] = await db
    .select({ id: monitoringIncident.id })
    .from(monitoringIncident)
    .where(
      and(
        eq(monitoringIncident.hookId, input.hookId),
        inArray(monitoringIncident.state, [...ACTIVE_INCIDENT_STATES]),
      ),
    )
    .limit(1);
  if (busy)
    throw new CommandError(
      "conflict",
      "Input work must settle before its saved instructions change.",
    );
  await validateInputAssignmentsIn(
    database,
    sql,
    retainedInputAssignments(hook),
    hook.projectId,
    hook.delegatedBy,
  );
  await db
    .update(monitoringHook)
    .set({
      policyId: input.revisionId,
      instructions,
      version: expression`${monitoringHook.version}+1`,
    })
    .where(eq(monitoringHook.id, input.hookId));
  await db.insert(auditEvent).values({
    id: crypto.randomUUID(),
    kind: "monitoring.instructions_edit",
    scopeType: "monitoring_hook",
    scopeId: input.hookId,
    dedupeKey: `monitoring.instructions_edit:${input.revisionId}`,
    actorId: input.userId,
    payload: {
      previousPolicyId: input.policyId,
      previousInstructions: hook.instructions,
      revisionId: input.revisionId,
      instructions,
    },
  });
  return { revisionId: input.revisionId, version: input.version + 1 };
}
