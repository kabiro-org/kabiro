import { and, eq, isNotNull, sql as typedSQL } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { project as projectTable, ticket as ticketTable } from "#db/schema";
import { type createForgejoClient, VERIFICATION_WORKFLOW_PATH } from "#forge/forge";
import { createKeyedQueue } from "../../shared/singleflight";

const forgeKeyQueue = createKeyedQueue();

export function createForgeAccessReconciliation(options: {
  database: ReturnType<typeof createDatabase>;
  forge: Pick<ReturnType<typeof createForgejoClient>, "protectBranch">;
  owner: string;
}) {
  const { database, forge, owner } = options;
  const protect = (
    projectID: string,
    repository: string,
    branch: string,
    writers: readonly string[],
    resolveProtectedFiles?: () => Promise<string | undefined>,
  ) =>
    forgeKeyQueue.run(`forge-branch:${projectID}:${branch}`, async () => {
      const protectedFiles = await resolveProtectedFiles?.();
      await forge.protectBranch({
        repository: { owner, name: repository },
        branch,
        writers,
        merger: owner,
        ...(protectedFiles !== undefined ? { protectedFiles } : {}),
      });
    });

  return {
    protectMain: (
      projectID: string,
      repository: string,
      branch: string,
      protectWorkflow?: boolean,
    ) =>
      protect(projectID, repository, branch, [], async () => {
        if (protectWorkflow !== undefined) return protectWorkflow ? VERIFICATION_WORKFLOW_PATH : "";
        const [unreadyImport] = await database.db
          .select({ id: projectTable.id })
          .from(projectTable)
          .where(
            and(
              eq(projectTable.id, projectID),
              typedSQL`${projectTable.setupState}->'repositoryIntent'->>'kind' = 'import'`,
              typedSQL`(${projectTable.setupReadiness}->'configuration'->>'state') IS DISTINCT FROM 'ready'`,
            ),
          )
          .limit(1);
        return unreadyImport ? undefined : VERIFICATION_WORKFLOW_PATH;
      }),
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
      await protect(row.projectID, row.repository, row.branch, writers);
    },
  };
}
