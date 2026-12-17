import type { DbExecutor } from "#db/client";
import {
  type InvalidationEvent,
  membershipInvalidationEvents,
  notifyInvalidation,
} from "#db/invalidation";
import { projectMembership } from "#db/schema";

export async function commitProjectRegistrationIn<TCreated>(
  db: DbExecutor,
  input: { id: string; createdBy: string },
  options: {
    createProject: () => Promise<TCreated>;
    afterAccessEnqueued?: (db: DbExecutor, projectId: string) => Promise<void>;
    extraInvalidations?: InvalidationEvent[];
  },
): Promise<{ created: TCreated; skippedAdmins: string[] }> {
  const created = await options.createProject();
  await db.insert(projectMembership).values({
    projectId: input.id,
    userId: input.createdBy,
    role: "developer",
    manageProject: true,
    updatedBy: input.createdBy,
  });
  await options.afterAccessEnqueued?.(db, input.id);
  await notifyInvalidation(db, [
    ...membershipInvalidationEvents(input.id, input.createdBy),
    ...(options.extraInvalidations ?? []),
    { projectId: input.id, scope: "lifecycle" },
  ]);
  return { created, skippedAdmins: [] };
}
