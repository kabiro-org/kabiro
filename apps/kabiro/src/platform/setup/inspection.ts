import { eq } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { notifyInvalidation } from "#db/invalidation";
import { project as projectTable } from "#db/schema";
import type { SetupInspectionView } from "#domain/project";
import type { ForgeRepository } from "#forge/contracts";
import type { createForgejoClient } from "#forge/forge";
import { CommandError } from "../../shared/command-error";
import { projectAuthorityIn } from "../access/authority";
import { requiredConfiguration, validateAdoptionFiles } from "./configuration";

const toView = (
  projectID: string,
  r: { sourceCommit: string; state: "complete" | "failed"; failure: string | null },
): SetupInspectionView => ({
  id: projectID,
  projectID,
  sourceCommit: r.sourceCommit,
  state: r.state,
  failure: r.failure,
});

export function createSetupInspection(input: {
  database: ReturnType<typeof createDatabase>;
  forge: ReturnType<typeof createForgejoClient>;
  forgeURL: string;
  forgePublicURL?: string;
  forgeOwner: string;
  resolveForgeSource: (
    value: string,
    apiURL: string,
    allowedOwner: string,
    publicURL?: string,
  ) => ForgeRepository;
  ready(projectID: string, userID: string): Promise<void>;
}) {
  const { db } = input.database;

  async function start(projectID: string, userID: string, _id?: string) {
    await projectAuthorityIn(db, userID, projectID, true);
    const [row] = await db
      .select({ url: projectTable.repositoryUrl, branch: projectTable.defaultBranch })
      .from(projectTable)
      .where(eq(projectTable.id, projectID));
    if (!row) throw new CommandError("not-found", "Project not found");
    const repository = input.resolveForgeSource(
      row.url,
      input.forgeURL,
      input.forgeOwner,
      input.forgePublicURL,
    );
    const branch = await input.forge.getBranch(repository, row.branch);
    if (!branch) throw new CommandError("conflict", "Project default branch is not available");

    const paths = new Set(
      (await input.forge.listFiles(repository, branch.headSha)).map((f) => f.path),
    );
    const missing = requiredConfiguration.filter((p) => !paths.has(p));
    let failure: string | null = null;
    if (missing.length > 0) {
      failure = `Missing required configuration files: ${missing.join(", ")}. Open Kabiro's Orchestrator to author them.`;
    } else {
      const checked = validateAdoptionFiles(
        await Promise.all(
          requiredConfiguration.map(async (path) => ({
            path,
            content: await input.forge.getFile(repository, path, branch.headSha),
          })),
        ),
      );
      if (!checked.valid)
        failure = `Invalid project configuration (${checked.errors.map((e) => `${e.path}: ${e.message}`).join("; ")}). Open Kabiro's Orchestrator to update them.`;
    }
    const record = {
      sourceCommit: branch.headSha,
      state: (failure ? "failed" : "complete") as "complete" | "failed",
      failure,
    };
    await db
      .update(projectTable)
      .set({
        inspectionCommitSha: record.sourceCommit,
        inspectionState: record.state,
        inspectionFailure: record.failure,
      })
      .where(eq(projectTable.id, projectID));
    await notifyInvalidation(db, [
      { projectId: projectID, scope: "lifecycle" },
      ...(record.state === "complete" ? [{ projectId: projectID, scope: "system" as const }] : []),
    ]);
    if (!failure) await input.ready(projectID, userID);
    return toView(projectID, record);
  }

  return {
    start,
    async view(projectID: string, userID: string) {
      await projectAuthorityIn(db, userID, projectID);
      const [row] = await db
        .select({
          commitSha: projectTable.inspectionCommitSha,
          state: projectTable.inspectionState,
          failure: projectTable.inspectionFailure,
        })
        .from(projectTable)
        .where(eq(projectTable.id, projectID));
      return row?.state
        ? toView(projectID, {
            sourceCommit: row.commitSha ?? "",
            state: row.state,
            failure: row.failure ?? null,
          })
        : null;
    },
  };
}
