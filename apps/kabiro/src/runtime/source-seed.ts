import { and, eq, isNotNull, isNull } from "drizzle-orm";
import { z } from "zod";
import { type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { developmentWorkspace, runtimeAttempt } from "#db/schema";
import { CommandError } from "../command-error";

export const initialSourceSeed = z.strictObject({
  version: z.literal(1),
  id: z.uuid(),
  workspaceID: z.uuid(),
  projectID: z.uuid(),
  repositoryURL: z.string().min(1),
  revision: z.string().regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/),
  branch: z.string().min(1),
});
export type InitialSourceSeed = z.infer<typeof initialSourceSeed>;

/** The caller holds runtime authority and its Workspace lock; this admits no execution. */
export async function admitInitialSourceSeedIn(
  sql: DatabaseTransaction,
  input: Omit<InitialSourceSeed, "version" | "id">,
) {
  await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`source:${input.workspaceID}`}, 0))`;
  const db = drizzleTransaction(sql);
  if (
    (
      await db
        .select({ id: developmentWorkspace.id })
        .from(developmentWorkspace)
        .where(
          and(
            eq(developmentWorkspace.id, input.workspaceID),
            isNotNull(developmentWorkspace.sourceOwner),
          ),
        )
    ).length
  )
    return;
  if (
    (
      await db
        .select({ id: runtimeAttempt.id })
        .from(runtimeAttempt)
        .where(eq(runtimeAttempt.workspaceId, input.workspaceID))
        .limit(1)
    ).length
  )
    throw new CommandError("unavailable", "Retained Source is missing; reinitialization refused");
  const seed = initialSourceSeed.parse({ ...input, version: 1, id: crypto.randomUUID() });
  const updated = await db
    .update(developmentWorkspace)
    .set({
      sourceActorUid: null,
      sourceOwner: "service",
      sourceServiceBase: seed.id,
      sourceSeed: seed,
    })
    .where(
      and(eq(developmentWorkspace.id, seed.workspaceID), isNull(developmentWorkspace.sourceOwner)),
    )
    .returning({ id: developmentWorkspace.id });
  if (updated.length !== 1) throw new CommandError("not-found", "Native Workspace not found");
}
