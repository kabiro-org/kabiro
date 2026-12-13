import { and, count, eq, exists, isNotNull, or } from "drizzle-orm";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import {
  type InvalidationEvent,
  notifyInvalidation,
  projectCreatedInvalidationEvents,
} from "#db/invalidation";
import { accountAccess, project, projectMembership } from "#db/schema";
import { desktopBackgroundKeys } from "#domain/interface";
import { commitProjectRegistrationIn } from "../../platform/access/api";

export const projectFields = {
  id: project.id,
  slug: project.slug,
  name: project.name,
  desktopBackgroundKey: project.desktopBackgroundKey,
  repositoryUrl: project.repositoryUrl,
  defaultBranch: project.defaultBranch,
  actorTemplatePath: project.actorTemplatePath,
  createdAt: project.createdAt,
};

export type CreateProjectInInput = Pick<
  typeof project.$inferInsert,
  "id" | "slug" | "name" | "repositoryUrl" | "defaultBranch" | "actorTemplatePath" | "createdBy"
>;

type ProjectVisibilityDB = Pick<
  ReturnType<typeof createDatabase>["db"] | ReturnType<typeof drizzleTransaction>,
  "select"
>;

export function visibleProjectsWhere(db: ProjectVisibilityDB, userID: string) {
  return or(
    exists(
      db
        .select({ userId: accountAccess.userId })
        .from(accountAccess)
        .where(and(eq(accountAccess.userId, userID), isNotNull(accountAccess.administratorSince))),
    ),
    exists(
      db
        .select({ projectId: projectMembership.projectId })
        .from(projectMembership)
        .where(
          and(eq(projectMembership.projectId, project.id), eq(projectMembership.userId, userID)),
        ),
    ),
  );
}

// Both registration paths allocate the shared background in their creation transaction.
// Direct database fixtures use the schema's fixed default, not product selection policy.
export async function createProjectIn(
  transaction: DatabaseTransaction,
  input: CreateProjectInInput,
) {
  const db = drizzleTransaction(transaction);
  const used = await db
    .select({ key: project.desktopBackgroundKey, count: count() })
    .from(project)
    .where(visibleProjectsWhere(db, input.createdBy))
    .groupBy(project.desktopBackgroundKey);
  const counts = new Map(used.map((row) => [row.key, row.count]));
  const least = Math.min(...desktopBackgroundKeys.map((key) => counts.get(key) ?? 0));
  const available = desktopBackgroundKeys.filter((key) => (counts.get(key) ?? 0) === least);
  const background = available[Math.floor(Math.random() * available.length)];
  if (!background) throw new Error("Project background catalogue is empty");
  const rows = await db
    .insert(project)
    .values({ ...input, desktopBackgroundKey: background })
    .returning(projectFields);
  if (!rows[0]) throw new Error("Project insert returned no row");
  await notifyInvalidation(
    transaction,
    projectCreatedInvalidationEvents(rows[0].id, input.createdBy),
  );
  return rows;
}

export function commitRegisteredProjectIn<TCreated = Awaited<ReturnType<typeof createProjectIn>>>(
  transaction: DatabaseTransaction,
  input: CreateProjectInInput,
  options?: {
    createProject?: (
      transaction: DatabaseTransaction,
      input: CreateProjectInInput,
    ) => Promise<TCreated>;
    afterAccessEnqueued?: (
      db: ReturnType<typeof drizzleTransaction>,
      projectId: string,
    ) => Promise<void>;
    extraInvalidations?: InvalidationEvent[];
  },
): Promise<{ created: TCreated; skippedAdmins: string[] }> {
  const create =
    options?.createProject ??
    (createProjectIn as (
      transaction: DatabaseTransaction,
      input: CreateProjectInInput,
    ) => Promise<TCreated>);
  return commitProjectRegistrationIn(transaction, input, {
    createProject: () => create(transaction, input),
    ...(options?.afterAccessEnqueued ? { afterAccessEnqueued: options.afterAccessEnqueued } : {}),
    ...(options?.extraInvalidations ? { extraInvalidations: options.extraInvalidations } : {}),
  });
}
