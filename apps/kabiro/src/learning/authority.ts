import { and, eq, inArray } from "drizzle-orm";
import { type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { learningPolicy } from "#db/schema";
import { projectAuthorityIn, projectDevelopmentAuthorityIn } from "../access/authority";
import { CommandError } from "../command-error";
import { policyScopeKey } from "./command-ledger";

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
  const projectKey = policyScopeKey(projectId, null);
  const [disabled] = await drizzleTransaction(sql)
    .select({ scopeKey: learningPolicy.scopeKey })
    .from(learningPolicy)
    .where(
      and(
        eq(learningPolicy.projectId, projectId),
        ownerId === null
          ? eq(learningPolicy.scopeKey, projectKey)
          : inArray(learningPolicy.scopeKey, [projectKey, policyScopeKey(projectId, ownerId)]),
        eq(learningPolicy.enabled, false),
      ),
    )
    .limit(1);
  return !disabled;
}
