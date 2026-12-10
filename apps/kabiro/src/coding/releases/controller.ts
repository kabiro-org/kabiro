import {
  and,
  desc,
  eq,
  exists,
  inArray,
  isNotNull,
  isNull,
  ne,
  notInArray,
  or,
  sql as query,
} from "drizzle-orm";
import type { z } from "zod";
import { drizzleTransaction, isUniqueViolation } from "#db/client";
import {
  operation as operationTable,
  projectRelease,
  project as projectTable,
  releaseAccessGrant,
  runtimeAttempt,
} from "#db/schema";
import {
  publishRelease,
  releaseContract,
  releasePackageOwner,
  releaseSettingsView,
  versionSuggestions,
} from "#domain/project";
import type { ForgeRepository } from "#forge/contracts";
import { projectAccessIn, projectDevelopmentAuthorityIn } from "../../platform/access/authority";
import { reportFailure } from "../../platform/server/failure-log";
import { CommandError } from "../../shared/command-error";
import { currentPromotionSubquery } from "../delivery/api";
import {
  createReleaseAccessGrants,
  publicationWorkflow,
  type ReleaseControllerOptions,
  validatePublicationWorkflow,
} from "./access-grants";
import { createReleaseCredentialsEndpoint, createReleaseReconciler } from "./reconciler";

export function createReleaseController(options: ReleaseControllerOptions) {
  const { database, forge, publication, secrets } = options;
  const grants = createReleaseAccessGrants(options);
  const { access, authorize, cleanup, lock, project, record, revoke } = grants;
  const { reconcileOne } = createReleaseReconciler(options, grants);
  const { credentials } = createReleaseCredentialsEndpoint(options, grants);

  async function configuration(repo: ForgeRepository, sha: string) {
    const [source, workflowResult] = await Promise.all([
      forge.getOptionalFile(repo, ".kabiro/release.json", sha),
      forge.getOptionalFile(repo, publicationWorkflow, sha).then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error }),
      ),
    ]);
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
    if (!workflowResult.ok) throw workflowResult.error;
    const workflow = workflowResult.value;
    if (workflow === null)
      throw new Error("Add .forgejo/workflows/kabiro-release.yml through a reviewed Change");
    validatePublicationWorkflow(workflow);
    return contract;
  }

  async function candidate(projectID: string) {
    const promotion = currentPromotionSubquery(database.db);
    const [row] = await database.db
      .select({ sha: query<string>`${projectTable.stagingPreview}->>'revision'` })
      .from(projectTable)
      .innerJoin(
        runtimeAttempt,
        and(
          eq(
            runtimeAttempt.id,
            query<string>`(${projectTable.stagingPreview}->>'runtimeAttemptId')::uuid`,
          ),
          eq(runtimeAttempt.state, "ready"),
        ),
      )
      .where(
        and(
          eq(projectTable.id, projectID),
          isNotNull(projectTable.stagingPreview),
          exists(
            database.db
              .select({ id: promotion.id })
              .from(promotion)
              .where(
                and(
                  eq(promotion.projectId, projectID),
                  eq(
                    promotion.commitSha,
                    query<string>`${projectTable.stagingPreview}->>'revision'`,
                  ),
                  eq(promotion.state, "succeeded"),
                ),
              ),
          ),
        ),
      );
    return row?.sha ?? null;
  }

  async function resolveCurrentDefaultHead(repository: ForgeRepository, expectedSha: string) {
    const cachedHead =
      typeof forge.getDefaultBranchCached === "function"
        ? await forge.getDefaultBranchCached(repository)
        : await forge.getDefaultBranch(repository);
    if (cachedHead.headSha === expectedSha || typeof forge.getDefaultBranchCached !== "function")
      return cachedHead;
    return forge.getDefaultBranch(repository);
  }

  return {
    async view(userID: string, projectID: string) {
      const projectAccess = await database.client.begin((tx) =>
        projectAccessIn(tx, userID, projectID),
      );
      const canPublish = projectAccess.develop;
      const canManageAccess = canPublish && projectAccess.manage;

      const configResultPromise = Promise.all([project(projectID), candidate(projectID)]).then(
        async ([context, sha]) => {
          let contract: z.output<typeof releaseContract> | null = null;
          let configurationError: string | null = null;
          if (sha) {
            try {
              contract = await configuration(context.repository, sha);
            } catch (cause) {
              configurationError =
                cause instanceof CommandError && cause.code === "unavailable"
                  ? cause.message
                  : "Release configuration is invalid. Check .kabiro/release.json and the single-job release workflow.";
            }
          }
          return { context, sha, contract, configurationError };
        },
      );

      const [
        { context, sha, contract, configurationError },
        releases,
        accessGrantRows,
        [lastPublished],
      ] = await Promise.all([
        configResultPromise,
        database.db
          .select({
            id: projectRelease.id,
            version: projectRelease.version,
            commitSHA: projectRelease.commitSha,
            state: projectRelease.state,
            notes: projectRelease.notes,
            createdAt: query<string>`${projectRelease.createdAt}::text`,
            publishedAt: query<string | null>`${projectRelease.publishedAt}::text`,
            endedAt: query<string | null>`${projectRelease.endedAt}::text`,
            runURL: projectRelease.runUrl,
            releaseURL: projectRelease.releaseUrl,
            failure: projectRelease.failure,
            artifacts: projectRelease.artifacts,
          })
          .from(projectRelease)
          .where(eq(projectRelease.projectId, projectID))
          .orderBy(desc(projectRelease.createdAt))
          .limit(100),
        canManageAccess
          ? database.db
              .select({
                id: releaseAccessGrant.id,
                state: releaseAccessGrant.state,
                createdAt: query<string>`${releaseAccessGrant.createdAt}::text`,
                payload: releaseAccessGrant.payload,
              })
              .from(releaseAccessGrant)
              .where(
                and(
                  eq(releaseAccessGrant.projectId, projectID),
                  query<boolean>`${releaseAccessGrant.payload}->>'scope' <> 'publish'`,
                ),
              )
              .orderBy(desc(releaseAccessGrant.createdAt))
          : Promise.resolve([]),
        database.db
          .select({ version: projectRelease.version })
          .from(projectRelease)
          .where(
            and(eq(projectRelease.projectId, projectID), eq(projectRelease.state, "published")),
          )
          .orderBy(desc(projectRelease.publishedAt), desc(projectRelease.id))
          .limit(1),
      ]);

      const accessGrants = accessGrantRows.map((grant) => ({
        id: grant.id,
        name: String(grant.payload["name"] ?? ""),
        scope: grant.payload["scope"] as "git" | "packages" | "publish",
        state: grant.state,
        createdAt: grant.createdAt,
        username: String(grant.payload["username"] ?? ""),
      }));
      const lastVersion = lastPublished?.version;
      return releaseSettingsView.parse({
        canPublish,
        canManageAccess,
        configured: publication.configuredAccess && secrets.configured,
        candidateSHA: sha,
        lastVersion: lastVersion ?? null,
        suggestions: versionSuggestions(lastVersion ?? null),
        repositoryURL: `${new URL(options.publicURL).origin}/${context.repository.owner}/${context.repository.name}.git`,
        registryURL: new URL("/", options.publicURL).origin,
        packageOwner: releasePackageOwner(projectID),
        contract,
        configurationError,
        releases,
        access: canManageAccess ? accessGrants : [],
      });
    },
    async publish(userID: string, projectID: string, input: z.input<typeof publishRelease>) {
      const command = publishRelease.parse(input);
      return lock(projectID, async (sql) => {
        await authorize(sql, userID, projectID);
        const [previous] = await drizzleTransaction(sql)
          .select({
            id: projectRelease.id,
            commitSHA: projectRelease.commitSha,
            version: projectRelease.version,
            notes: projectRelease.notes,
            createdBy: projectRelease.createdBy,
            projectID: projectRelease.projectId,
          })
          .from(projectRelease)
          .where(eq(projectRelease.commandId, command.commandID));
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
            const db = drizzleTransaction(tx);
            await db.insert(projectRelease).values({
              id,
              projectId: projectID,
              commandId: command.commandID,
              version: command.version,
              commitSha: command.commitSHA,
              workflow: contract ? publicationWorkflow : null,
              contract,
              notes: command.notes,
              createdBy: userID,
            });
            await db.insert(operationTable).values({
              id,
              kind: "releases.attempt",
              scopeType: "project_release",
              scopeId: id,
              idempotencyKey: `releases.attempt:${command.commandID}`,
              activeKey: `releases.attempt.ordinal:${id}:1`,
              state: "pending",
              createdBy: userID,
              payload: {
                id,
                releaseId: id,
                commandId: command.commandID,
                ordinal: 1,
                dispatchIntendedAt: null,
                runId: null,
                runnerId: null,
                runnerUuid: null,
                runnerToken: null,
                jobHandle: null,
                runtimeAttemptId: null,
                cleanedAt: null,
              },
            });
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
        await drizzleTransaction(sql)
          .update(projectRelease)
          .set({
            endedAt: query`COALESCE(${projectRelease.endedAt},now())`,
            failure:
              "Publication ended by a human. Previously published content has not been rolled back; an unconfirmed outcome remains unconfirmed.",
          })
          .where(and(eq(projectRelease.id, id), ne(projectRelease.state, "published")));
        await cleanup(row);
      });
    },
    createAccess: grants.createAccess,
    rotateAccess: grants.rotateAccess,
    revokeAccess: grants.revokeAccess,
    resolvePackagePullCredential: grants.resolvePackagePullCredential,
    credentials,
    async recover() {
      const db = database.db;
      const rows = await db
        .select({ id: projectRelease.id })
        .from(projectRelease)
        .where(
          or(
            and(
              notInArray(projectRelease.state, ["published", "failed"]),
              isNull(projectRelease.endedAt),
            ),
            exists(
              db
                .select({ id: operationTable.id })
                .from(operationTable)
                .where(
                  and(
                    eq(operationTable.kind, "releases.attempt"),
                    eq(operationTable.scopeType, "project_release"),
                    eq(operationTable.scopeId, query<string>`${projectRelease.id}::text`),
                    isNull(operationTable.completedAt),
                  ),
                ),
            ),
          ),
        );
      for (const row of rows)
        await reconcileOne(row.id).catch(reportFailure("Release reconciliation"));
      const pendingGrants = await db
        .select({ id: releaseAccessGrant.id, projectID: releaseAccessGrant.projectId })
        .from(releaseAccessGrant)
        .where(
          and(
            inArray(releaseAccessGrant.state, ["pending", "revoking", "uncertain"]),
            query<boolean>`${releaseAccessGrant.payload}->>'scope' <> 'publish'`,
          ),
        );
      for (const grant of pendingGrants)
        await lock(grant.projectID, async (sql) => {
          const [current] = await drizzleTransaction(sql)
            .select({ id: releaseAccessGrant.id })
            .from(releaseAccessGrant)
            .where(
              and(
                eq(releaseAccessGrant.id, grant.id),
                inArray(releaseAccessGrant.state, ["pending", "revoking", "uncertain"]),
              ),
            );
          if (current) await revoke(grant.id);
        }).catch(reportFailure("Release access revocation"));
    },
  };
}
