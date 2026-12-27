import { and, eq, isNotNull } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { project as projectTable, ticket as ticketTable } from "#db/schema";
import type { createForgejoClient } from "#forge/forge";
import { createKeyedQueue } from "../../shared/singleflight";

const forgeKeyQueue = createKeyedQueue();

export function createForgeAccessReconciliation(options: {
  database: ReturnType<typeof createDatabase>;
  forge: Pick<ReturnType<typeof createForgejoClient>, "protectBranch">;
  owner: string;
}) {
  const { database, forge, owner } = options;

  return {
    async protectChange(changeID: string, writers: readonly string[]) {
      const [row] = await database.db
        .select({
          projectID: ticketTable.projectId,
          repository: projectTable.slug,
          branch: ticketTable.branchName,
        })
        .from(ticketTable)
        .innerJoin(projectTable, eq(projectTable.id, ticketTable.projectId))
        .where(and(eq(ticketTable.id, changeID), isNotNull(ticketTable.branchName)));
      if (!row?.branch) throw new Error("Forge Change branch is unavailable");
      await forgeKeyQueue.run(`forge-branch:${row.projectID}:${row.branch}`, async () => {
        await forge.protectBranch({
          repository: { owner, name: row.repository },
          branch: row.branch as string,
          writers,
          merger: owner,
        });
      });
    },
  };
}
