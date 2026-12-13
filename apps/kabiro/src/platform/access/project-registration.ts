import { type DatabaseTransaction, drizzleTransaction } from "#db/client";
import {
  type InvalidationEvent,
  membershipInvalidationEvents,
  notifyInvalidation,
} from "#db/invalidation";
import { projectMembership } from "#db/schema";
import { enqueueProjectAccessIn } from "./revocation";

export async function commitProjectRegistrationIn<TCreated>(
  transaction: DatabaseTransaction,
  input: { id: string; createdBy: string },
  options: {
    createProject: () => Promise<TCreated>;
    afterAccessEnqueued?: (
      db: ReturnType<typeof drizzleTransaction>,
      projectId: string,
    ) => Promise<void>;
    extraInvalidations?: InvalidationEvent[];
  },
): Promise<{ created: TCreated; skippedAdmins: string[] }> {
  const db = drizzleTransaction(transaction);
  const created = await options.createProject();
  await db.insert(projectMembership).values({
    projectId: input.id,
    userId: input.createdBy,
    role: "developer",
    manageProject: true,
    updatedBy: input.createdBy,
  });
  const skippedAdmins = await enqueueProjectAccessIn(transaction, input.id, input.createdBy);
  await options.afterAccessEnqueued?.(db, input.id);
  await notifyInvalidation(transaction, [
    ...membershipInvalidationEvents(input.id, input.createdBy),
    ...(options.extraInvalidations ?? []),
    { projectId: input.id, scope: "lifecycle" },
  ]);
  return { created, skippedAdmins };
}
