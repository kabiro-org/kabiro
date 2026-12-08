import { eq } from "drizzle-orm";
import { type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { project } from "#db/schema";
import { projectAuthorityIn, projectDevelopmentAuthorityIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";

export async function learningAuthorityIn(
  sql: DatabaseTransaction,
  actorId: string,
  scope: {
    projectId: string;
    ownerId: string | null;
    developerOnly: boolean;
    managerOnly?: boolean;
  },
) {
  if (scope.ownerId && scope.ownerId !== actorId)
    throw new CommandError("not-found", "Work review not found");
  await projectAuthorityIn(sql, actorId, scope.projectId, scope.managerOnly ?? false);
  if (scope.developerOnly) await projectDevelopmentAuthorityIn(sql, actorId, scope.projectId);
}
export async function learningEnabledIn(
  sql: DatabaseTransaction,
  projectId: string,
  ownerId: string | null,
) {
  await sql`SELECT pg_advisory_xact_lock_shared(hashtextextended(${`learning-policy:${projectId}:project`}, 0))`;
  if (ownerId)
    await sql`SELECT pg_advisory_xact_lock_shared(hashtextextended(${`learning-policy:${projectId}:${ownerId}`}, 0))`;
  const [row] = await drizzleTransaction(sql)
    .select({ learningPolicy: project.learningPolicy })
    .from(project)
    .where(eq(project.id, projectId));
  const policies = row?.learningPolicy;
  if (!policies) return true;
  if (policies["project"]?.enabled === false) return false;
  if (ownerId && policies[ownerId]?.enabled === false) return false;
  return true;
}
