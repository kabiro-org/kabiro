import { z } from "zod";
import { drizzleTransaction, isUniqueViolation } from "#db/client";
import { projectRelease } from "#db/schema";
import {
  publishRelease,
  type ReleaseSettingsView,
  releaseArtifact,
  releaseContract,
  releasePackageOwner,
  versionSuggestions,
} from "#domain/project";
import type { ForgeRepository } from "#forge/contracts";
import { projectAccessIn, projectDevelopmentAuthorityIn } from "../../platform/access/authority";
import { reportFailure } from "../../platform/server/failure-log";
import { CommandError } from "../../shared/command-error";
import { createExponentialBackoffMap } from "../runtime/api";
import {
  createReleaseAccessGrants,
  notifyReleaseInvalidation,
  publicationWorkflow,
  type ReleaseControllerOptions,
  readProjectReleaseGrants,
  validatePublicationWorkflow,
} from "./access-grants";
import { createReleaseCredentialsEndpoint, createReleaseReconciler } from "./reconciler";

export function createReleaseController(options: ReleaseControllerOptions) {
  const { database, forge, publication, secrets } = options;
  const grants = createReleaseAccessGrants(options);
  const { access, authorize, cleanup, lock, project, record, revoke } = grants;
  const { reconcileOne } = createReleaseReconciler(options, grants);
  const { credentials } = createReleaseCredentialsEndpoint(options, grants);
  const uncertainCooldowns = createExponentialBackoffMap({ baseMS: 60_000, maxMS: 900_000 });

  async function configuration(repo: ForgeRepository, sha: string) {
    const source = await forge.getOptionalFile(repo, ".kabiro/release.json", sha);
    if (source === null) return null;
    if (source.length > 65_536) throw new Error("Release contract is too large");
    const contract = releaseContract.parse(JSON.parse(source));
    if (
      (contract.images.length || contract.chart) &&
      new URL(options.publicURL).protocol !== "https:"
    )
      throw new CommandError(
        "unavailable",
        "Configure an HTTPS Forgejo public origin before publishing images or charts",
      );
    const workflow = await forge.getOptionalFile(repo, publicationWorkflow, sha);
    if (workflow === null)
      throw new Error("Add .forgejo/workflows/kabiro-release.yml through a reviewed Change");
    validatePublicationWorkflow(workflow);
    return contract;
  }

  async function candidate(projectID: string) {
    const [row] = await database.client<{ sha: string }[]>`
      SELECT p.staging_preview->>'revision' AS sha FROM kabiro.project p
      JOIN kabiro.runtime_attempt a ON a.id=(p.staging_preview->>'runtimeAttemptId')::uuid AND a.state='ready'
      WHERE p.id=${projectID} AND p.staging_preview IS NOT NULL
        AND EXISTS(SELECT 1 FROM kabiro.change c WHERE c.project_id=${projectID}
          AND c.staging_promotion->>'commitSha'=p.staging_preview->>'revision'
          AND c.staging_promotion->>'state'='succeeded')`;
    return row?.sha ?? null;
  }

  async function resolveCurrentDefaultHead(repository: ForgeRepository, expectedSha: string) {
    const cached =
      typeof forge.getDefaultBranchCached === "function"
        ? await forge.getDefaultBranchCached(repository)
        : await forge.getDefaultBranch(repository);
    return cached.headSha === expectedSha || typeof forge.getDefaultBranchCached !== "function"
      ? cached
      : forge.getDefaultBranch(repository);
  }

  async function reconcileRecoveredRelease(row: {
    id: string;
    state: string;
    endedAt: Date | null;
  }): Promise<boolean> {
    const isUncertain = row.state === "uncertain" && row.endedAt === null;
    if (isUncertain) {
      if (uncertainCooldowns.isBlocked(row.id)) return false;
    } else uncertainCooldowns.clear(row.id);
    await reconcileOne(row.id).catch(reportFailure("Release reconciliation"));
    if (!isUncertain) return true;
    const [after] = await database.client<{ state: string; endedAt: Date | null }[]>`
      SELECT state, ended_at AS "endedAt" FROM kabiro.project_release WHERE id=${row.id}`;
    if (after?.state === "uncertain" && after.endedAt === null)
      uncertainCooldowns.recordFailure(row.id);
    else uncertainCooldowns.clear(row.id);
    return true;
  }

  return {
    async view(userID: string, projectID: string) {
      const projectAccess = await projectAccessIn(database.client, userID, projectID, false);
      const canPublish = projectAccess.develop;
      const canManageAccess = canPublish && projectAccess.manage;

      const [
        { context, sha, contract, configurationError },
        releases,
        accessGrantRows,
        [lastPublished],
      ] = await Promise.all([
        Promise.all([project(projectID), candidate(projectID)]).then(async ([ctx, sha]) => {
          let contract: z.output<typeof releaseContract> | null = null;
          let configurationError: string | null = null;
          if (sha) {
            try {
              contract = await configuration(ctx.repository, sha);
            } catch (cause) {
              configurationError =
                cause instanceof CommandError && cause.code === "unavailable"
                  ? cause.message
                  : "Release configuration is invalid. Check .kabiro/release.json and the single-job release workflow.";
            }
          }
          return { context: ctx, sha, contract, configurationError };
        }),
        database.client<
          Array<{
            id: string;
            version: string;
            commitSHA: string;
            state: ReleaseSettingsView["releases"][number]["state"];
            notes: string;
            createdAt: string;
            publishedAt: string | null;
            endedAt: string | null;
            runURL: string | null;
            releaseURL: string | null;
            failure: string | null;
            artifacts: unknown;
          }>
        >`
            SELECT id, version, commit_sha AS "commitSHA", state, notes, created_at::text AS "createdAt",
              published_at::text AS "publishedAt", ended_at::text AS "endedAt", run_url AS "runURL",
              release_url AS "releaseURL", failure, artifacts
            FROM kabiro.project_release WHERE project_id=${projectID} ORDER BY created_at DESC LIMIT 100`,
        canManageAccess ? readProjectReleaseGrants(database.db, projectID) : Promise.resolve([]),
        database.client<{ version: string }[]>`
            SELECT version FROM kabiro.project_release
            WHERE project_id=${projectID} AND state='published' ORDER BY published_at DESC, id DESC LIMIT 1`,
      ]);

      const accessGrants = accessGrantRows
        .filter((g): g is typeof g & { scope: "git" | "packages" } => g.scope !== "publish")
        .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
        .map(({ id, name, scope, state, createdAt, username }) => ({
          id,
          name,
          scope,
          state,
          createdAt,
          username,
        }));
      const lastVersion = lastPublished?.version ?? null;
      return {
        canPublish,
        canManageAccess,
        configured: publication.configuredAccess && secrets.configured,
        candidateSHA: sha,
        lastVersion,
        suggestions: versionSuggestions(lastVersion),
        repositoryURL: `${new URL(options.publicURL).origin}/${context.repository.owner}/${context.repository.name}.git`,
        registryURL: new URL("/", options.publicURL).origin,
        packageOwner: releasePackageOwner(projectID),
        contract,
        configurationError,
        releases: releases.map((row) => ({
          ...row,
          artifacts: z.array(releaseArtifact).parse(row.artifacts),
        })),
        access: canManageAccess ? accessGrants : [],
      } satisfies ReleaseSettingsView;
    },
    async publish(userID: string, projectID: string, input: z.input<typeof publishRelease>) {
      const command = publishRelease.parse(input);
      return lock(projectID, async (sql) => {
        await authorize(sql, userID, projectID);
        const [previous] = await sql<
          {
            id: string;
            commitSHA: string;
            version: string;
            notes: string;
            createdBy: string;
            projectID: string;
          }[]
        >`
          SELECT id, commit_sha AS "commitSHA", version, notes, created_by AS "createdBy", project_id AS "projectID"
          FROM kabiro.project_release WHERE command_id=${command.commandID}`;
        if (previous) {
          if (
            previous.projectID !== projectID ||
            previous.createdBy !== userID ||
            previous.commitSHA !== command.commitSHA ||
            previous.version !== command.version ||
            previous.notes !== command.notes
          )
            throw new CommandError("conflict", "Release command identity was already used");
          return { id: previous.id };
        }
        const context = await project(projectID);
        const [head, currentCandidate] = await Promise.all([
          resolveCurrentDefaultHead(context.repository, command.commitSHA),
          candidate(projectID),
        ]);
        if (currentCandidate !== command.commitSHA || head.headSha !== command.commitSHA)
          throw new CommandError(
            "conflict",
            "The selected commit is no longer the current delivered, healthy Staging revision",
          );
        const contract = await configuration(context.repository, command.commitSHA);
        if (contract && (!secrets.configured || !publication.configuredAccess))
          throw new CommandError("unavailable", "Publication credentials are not configured");
        const id = crypto.randomUUID();
        try {
          await sql.begin(async (tx) => {
            await projectDevelopmentAuthorityIn(tx, userID, projectID);
            await drizzleTransaction(tx)
              .insert(projectRelease)
              .values({
                id,
                projectId: projectID,
                commandId: command.commandID,
                version: command.version,
                commitSha: command.commitSHA,
                contract,
                notes: command.notes,
                createdBy: userID,
                attempt: {
                  id,
                  releaseId: id,
                  commandId: command.commandID,
                  ordinal: 1,
                  state: "pending",
                  dispatchIntendedAt: null,
                  runId: null,
                  runnerId: null,
                  runnerUuid: null,
                  runnerToken: null,
                  jobHandle: null,
                  runtimeAttemptId: null,
                  cleanedAt: null,
                  completedAt: null,
                  updatedAt: new Date().toISOString(),
                },
              });
            await notifyReleaseInvalidation(tx, projectID);
          });
        } catch (cause) {
          if (isUniqueViolation(cause))
            throw new CommandError(
              "conflict",
              "This version exists or another publication still needs attention",
            );
          throw cause;
        }
        void reconcileOne(id).catch(reportFailure("Release reconciliation is unavailable"));
        return { id };
      });
    },
    async reconcile(userID: string, projectID: string, id: string) {
      await access.requireDevelopment(userID, projectID);
      const row = await record(id);
      if (!row || row.projectID !== projectID)
        throw new CommandError("not-found", "Release not found");
      uncertainCooldowns.clear(id);
      await reconcileOne(id);
    },
    async end(userID: string, projectID: string, id: string) {
      return lock(id, async (sql) => {
        await authorize(sql, userID, projectID);
        const row = await record(id);
        if (!row || row.projectID !== projectID)
          throw new CommandError("not-found", "Release not found");
        if (row.state === "published")
          throw new CommandError("conflict", "A published release cannot be withdrawn");
        uncertainCooldowns.clear(id);
        await sql`
          UPDATE kabiro.project_release
          SET ended_at = COALESCE(ended_at, now()),
              failure = 'Publication ended by a human. Previously published content has not been rolled back; an unconfirmed outcome remains unconfirmed.'
          WHERE id=${id} AND state<>'published'`;
        await notifyReleaseInvalidation(sql, projectID);
        await cleanup(row);
      });
    },
    createAccess: grants.createAccess,
    rotateAccess: grants.rotateAccess,
    revokeAccess: grants.revokeAccess,
    credentials,
    async recover(): Promise<boolean> {
      const rows = await database.client<{ id: string; state: string; endedAt: Date | null }[]>`
        SELECT id, state, ended_at AS "endedAt" FROM kabiro.project_release
        WHERE (state IN ('pending','dispatching','running','checking','publishing','uncertain') AND ended_at IS NULL)
          OR (attempt IS NOT NULL AND (attempt->>'completedAt') IS NULL)`;
      const activeIDs = new Set(rows.map((r) => r.id));
      uncertainCooldowns.prune((id) => activeIDs.has(id));
      let reconciledReleases = 0;
      for (const row of rows) if (await reconcileRecoveredRelease(row)) reconciledReleases += 1;
      const pendingGrants = await database.client<{ id: string; projectID: string }[]>`
        SELECT g->>'id' AS id, p.id AS "projectID"
        FROM kabiro.project p, jsonb_array_elements(p.release_grants) AS g
        WHERE g->>'state' IN ('pending', 'revoking', 'uncertain') AND g->>'scope' <> 'publish'`;
      let revokedGrants = 0;
      for (const grant of pendingGrants) {
        await lock(grant.projectID, async () => {
          if (await revoke(grant.projectID, grant.id, ["pending", "revoking", "uncertain"]))
            revokedGrants += 1;
        }).catch(reportFailure("Release access revocation"));
      }
      return reconciledReleases > 0 || revokedGrants > 0;
    },
  };
}
