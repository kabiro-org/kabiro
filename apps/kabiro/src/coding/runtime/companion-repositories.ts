import { eq } from "drizzle-orm";
import type { DbExecutor } from "#db/client";
import { project, workspace, type WorkspaceSpec } from "#db/schema";
import type { SystemContract } from "#domain/system-contract";
import { projectDevelopmentAuthorityIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";
import { authorizeRuntimeSourceIn } from "./substrate-config";
import { parseSpecSystemContract } from "./substrate-template";
import { resolveRepositoryRevision } from "./git-http";

export async function readDefaultBranchCompanionSlugs(
  repository: string,
  defaultBranch: string,
  readConfiguration: (repository: string, revision: string) => Promise<SystemContract | null>,
) {
  const revision = await resolveRepositoryRevision(repository, defaultBranch);
  return (
    (await readConfiguration(repository, revision))?.companionRepos?.map(
      (repo) => repo.projectSlug,
    ) ?? []
  );
}

type CompanionWorkspace = {
  projectID: string;
  kind: string;
  ownerUserId?: string | null;
  createdBy?: string;
  ticketID: string | null;
  spec?: WorkspaceSpec | null;
};

export function verificationSystemContract(
  contract: SystemContract | null,
  approvedCompanionProjectSlugs: readonly string[],
): SystemContract | null {
  if (!contract) return null;
  return {
    version: 1,
    apps: [],
    ...(contract.runtime ? { runtime: contract.runtime } : {}),
    ...(contract.companionRepos?.length
      ? {
          companionRepos: contract.companionRepos.filter((repo) =>
            approvedCompanionProjectSlugs.includes(repo.projectSlug),
          ),
        }
      : {}),
  };
}

export async function authorizedCompanionIn(
  tx: DbExecutor,
  row: CompanionWorkspace,
  companion: NonNullable<SystemContract["companionRepos"]>[number],
) {
  if (!["personal", "ticket", "verification"].includes(row.kind))
    throw new CommandError("forbidden", "This workspace cannot mount companion repositories");
  const [repo] = await tx
    .select({
      id: project.id,
      repositoryUrl: project.repositoryUrl,
      defaultBranch: project.defaultBranch,
    })
    .from(project)
    .where(eq(project.slug, companion.projectSlug))
    .limit(1);
  if (!repo || repo.id === row.projectID)
    throw new CommandError(
      "invalid",
      `Companion project ${companion.projectSlug} is unavailable or is the primary Project`,
    );
  const userID = row.ownerUserId ?? (row.kind !== "personal" ? row.createdBy : undefined);
  if (!userID)
    throw new CommandError(
      "forbidden",
      "Companion repositories require an explicit Developer workspace owner or initiator",
    );
  await projectDevelopmentAuthorityIn(tx, userID, row.projectID);
  await projectDevelopmentAuthorityIn(tx, userID, repo.id);
  if (
    row.kind !== "personal" &&
    !row.spec?.approvedCompanionProjectSlugs?.includes(companion.projectSlug)
  )
    throw new CommandError(
      "forbidden",
      "Companion project is not approved on the primary Project default branch",
    );
  return repo;
}

export async function authorizeCompanionSourceIn(
  tx: DbExecutor,
  workspaceID: string,
  alias: string,
) {
  await authorizeRuntimeSourceIn(tx, workspaceID);
  const [row] = await tx
    .select({
      projectID: workspace.projectId,
      kind: workspace.kind,
      ownerUserId: workspace.ownerUserId,
      createdBy: workspace.createdBy,
      ticketID: workspace.ticketId,
      spec: workspace.spec,
    })
    .from(workspace)
    .where(eq(workspace.id, workspaceID))
    .limit(1);
  const companion = parseSpecSystemContract(row?.spec?.systemContract)?.companionRepos?.find(
    (repo) => repo.alias === alias,
  );
  if (!row || !companion)
    throw new CommandError("forbidden", "Companion repository is not declared by this workspace");
  return (await authorizedCompanionIn(tx, row, companion)).repositoryUrl;
}
