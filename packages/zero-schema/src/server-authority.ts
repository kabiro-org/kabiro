import type { DrizzleTransaction } from "@rocicorp/zero/server/adapters/drizzle";
import { sql } from "drizzle-orm";
import type { createDatabase } from "#db/client";

export type ZeroDrizzleTransaction = DrizzleTransaction<ReturnType<typeof createDatabase>["db"]>;

export async function requireProjectAccess(
  db: ZeroDrizzleTransaction,
  userID: string,
  projectID: string,
) {
  const rows = await db.execute<{ allowed: boolean }>(sql`
    WITH account AS (SELECT user_id, administrator_since FROM kabiro.account_access WHERE user_id=${userID}::uuid
      AND disabled_at IS NULL AND directory_disabled_at IS NULL FOR SHARE), membership AS (
      SELECT user_id FROM kabiro.project_membership
      WHERE project_id = ${projectID}::uuid AND user_id = ${userID}::uuid FOR SHARE
    )
    SELECT (EXISTS(SELECT 1 FROM account WHERE administrator_since IS NOT NULL)
      OR EXISTS(SELECT 1 FROM membership)) AND EXISTS(SELECT 1 FROM account) AS allowed
  `);
  if (!rows[0]?.allowed) throw new Error("Project not found");
}
