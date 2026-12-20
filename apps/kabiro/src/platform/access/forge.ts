import { and, eq, sql as typedSQL } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { change as changeTable, project as projectTable } from "#db/schema";
import type { createForgejoAccess } from "#forge/access";
import { VERIFICATION_WORKFLOW_PATH } from "#forge/forge";
import { createKeyedQueue } from "../../shared/singleflight";

const forgeKeyQueue = createKeyedQueue();

export function createForgeAccessReconciliation(options: {
  database: ReturnType<typeof createDatabase>;
  forge: ReturnType<typeof createForgejoAccess>;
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
      const [change] = await database.db
        .select({
          projectID: changeTable.projectId,
          repository: projectTable.slug,
          branch: changeTable.branchName,
        })
        .from(changeTable)
        .innerJoin(projectTable, eq(projectTable.id, changeTable.projectId))
        .where(eq(changeTable.id, changeID));
      if (!change) throw new Error("Forge Change branch is unavailable");
      await protect(change.projectID, change.repository, change.branch, writers);
    },
  };
}
