import { eq, sql as expression } from "drizzle-orm";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { notifyInvalidation } from "#db/invalidation";
import { auditEvent, monitoringHook } from "#db/schema";
import { inputInstructions } from "#domain/monitoring";
import { CommandError } from "../../shared/command-error";
import { manageMonitoringIn } from "./authority";

// Update only the saved task prompt. Keeps delegation, webhook secret, sources,
// and enabled state unchanged while enforcing normal monitoring RBAC.
export async function editInputInstructionsIn(
  _database: ReturnType<typeof createDatabase>,
  sql: DatabaseTransaction,
  input: {
    hookId: string;
    policyId?: string;
    version?: number;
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
      instructions: monitoringHook.instructions,
    })
    .from(monitoringHook)
    .where(eq(monitoringHook.id, input.hookId))
    .for("update");
  if (!hook) throw new CommandError("not-found", "Input not found");
  await manageMonitoringIn(sql, input.userId, hook.projectId);
  if (hook.instructions === instructions)
    throw new CommandError("invalid", "The edit does not change the saved Input task.");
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
      previousPolicyId: hook.policyId,
      previousInstructions: hook.instructions,
      revisionId: input.revisionId,
      instructions,
    },
  });
  await notifyInvalidation(sql, [
    { projectId: hook.projectId, scope: "inbox" },
    { projectId: hook.projectId, scope: "agents" },
    { projectId: hook.projectId, scope: "system" },
    { projectId: hook.projectId, scope: "inputs" },
  ]);
  return { revisionId: input.revisionId, version: hook.version + 1 };
}
