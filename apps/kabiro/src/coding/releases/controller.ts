import { timingSafeEqual } from "node:crypto";
import {
  and,
  DrizzleQueryError,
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
  type SQL,
} from "drizzle-orm";
import type { z } from "zod";
import { drizzleTransaction } from "#db/client";
import {
  operation as operationTable,
  projectRelease,
  project as projectTable,
  releaseAccessGrant,
  runtimeAttempt,
} from "#db/schema";
import {
  publishRelease,
  releaseArtifact,
  type ReleaseArtifact,
  releaseContract,
  releasePackageOwner,
  releaseSettingsView,
  versionSuggestions,
} from "#domain/project";
import { runtimePublicationToken } from "#domain/runtime";
import type { ForgeRepository } from "#forge/contracts";
import { projectDevelopmentAuthorityIn } from "../../platform/access/authority";
import { reportFailure } from "../../platform/server/failure-log";
import { CommandError } from "../../shared/command-error";
import { currentPromotionSubquery } from "../delivery/api";
import {
  createReleaseAccessGrants,
  publicationWorkflow,
  type ReleaseAccessGrants,
  type ReleaseControllerOptions,
  type ReleaseRow,
  type ReleaseSQL,
  validatePublicationWorkflow,
} from "./access-grants";

function isUniqueViolation(cause: unknown): boolean {
  if (cause instanceof DrizzleQueryError) return isUniqueViolation(cause.cause);
  return Boolean(cause && typeof cause === "object" && "code" in cause && cause.code === "23505");
}

export function createReleaseController(options: ReleaseControllerOptions) {
  const { database, forge, publication, secrets } = options;
  const grants = createReleaseAccessGrants(options);
  const { access, authorize, cleanup, lock, project, record, revoke } = grants;
  const { reconcileOne } = createReleaseReconciler(options, grants);
  const { credentials } = createReleaseCredentialsEndpoint(options, grants);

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

  return {
    async view(userID: string, projectID: string) {
      await access.requireProject(userID, projectID);
      const canPublish = await access.canDevelop(userID, projectID);
      let canManageAccess = false;
      if (canPublish) {
        try {
          await access.requireProject(userID, projectID, true);
          canManageAccess = true;
        } catch {
          /* read-only */
        }
      }
      const context = await project(projectID);
      const sha = await candidate(projectID);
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
      const releases = await database.db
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
        .limit(100);
      const accessGrantRows = await database.db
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
        .orderBy(desc(releaseAccessGrant.createdAt));
      const accessGrants = accessGrantRows.map((grant) => ({
        id: grant.id,
        name: String(grant.payload["name"] ?? ""),
        scope: grant.payload["scope"] as "git" | "packages" | "publish",
        state: grant.state,
        createdAt: grant.createdAt,
        username: String(grant.payload["username"] ?? ""),
      }));
      const [lastPublished] = await database.db
        .select({ version: projectRelease.version })
        .from(projectRelease)
        .where(and(eq(projectRelease.projectId, projectID), eq(projectRelease.state, "published")))
        .orderBy(desc(projectRelease.publishedAt), desc(projectRelease.id))
        .limit(1);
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
        const head = await forge.getDefaultBranch(context.repository);
        if (
          (await candidate(projectID)) !== command.commitSHA ||
          head.headSha !== command.commitSHA
        )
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

type DrizzleTx = ReturnType<typeof drizzleTransaction>;
type ObservedPublicationRun = NonNullable<
  Awaited<ReturnType<ReleaseControllerOptions["publication"]["run"]>>
>;
type DispatchedRunCandidate = Awaited<
  ReturnType<ReleaseControllerOptions["publication"]["runs"]>
>[number];

const safeReconcileErrors = new Set([
  "Publication run identity differs from its admitted commit and inputs",
  "Publication job identity is missing or ambiguous",
  "Publication credential receipt is missing",
  "Publication credential receipt is unavailable",
  "Expected release artifact is unavailable",
  "Expected generic package is unavailable",
  "Expected release file is unavailable",
  "Registry manifest digest mismatch",
  "Published artifact references changed after their identities were recorded",
]);

function matchesDispatchedRun(value: DispatchedRunCandidate, attemptID: string, owner: string) {
  try {
    return (
      value.event === "workflow_dispatch" &&
      value.workflow_id === "kabiro-release.yml" &&
      JSON.parse(value.event_payload).inputs?.kabiro_release_id === attemptID &&
      value.trigger_user.login === owner
    );
  } catch {
    return false;
  }
}

function matchesObservedWorkflowRun(
  observed: ObservedPublicationRun | null | undefined,
  row: ReleaseRow,
  owner: string,
): observed is ObservedPublicationRun {
  if (
    !observed ||
    observed.id !== row.runID ||
    observed.commit_sha !== row.commitSHA ||
    observed.event !== "workflow_dispatch" ||
    observed.workflow_id !== "kabiro-release.yml" ||
    observed.trigger_user.login !== owner
  )
    return false;
  const inputs = JSON.parse(observed.event_payload).inputs;
  return (
    inputs?.kabiro_release_id === row.attemptID &&
    inputs?.version === row.version &&
    inputs?.package_owner === releasePackageOwner(row.projectID)
  );
}

function assertObservedRunMatches(
  observed: ObservedPublicationRun | null | undefined,
  row: ReleaseRow,
  owner: string,
): asserts observed is ObservedPublicationRun {
  if (!matchesObservedWorkflowRun(observed, row, owner))
    throw new Error("Publication run identity differs from its admitted commit and inputs");
}

async function updateAttemptPayload(
  db: DrizzleTx,
  attemptID: string,
  payload: SQL,
  extraWhere?: SQL,
) {
  await db
    .update(operationTable)
    .set({ payload, updatedAt: query`now()` })
    .where(
      and(
        eq(operationTable.id, attemptID),
        eq(operationTable.kind, "releases.attempt"),
        extraWhere,
      ),
    );
}

async function resolveDispatchedRun(
  publication: ReleaseControllerOptions["publication"],
  repository: ForgeRepository,
  row: ReleaseRow,
  state: ReleaseAccessGrants["state"],
) {
  const runs = await publication.runs(repository, row.commitSHA);
  const matching = runs.filter((value) =>
    matchesDispatchedRun(value, row.attemptID, repository.owner),
  );
  const [run] = matching;
  if (matching.length !== 1 || !run) {
    await state(
      row,
      "uncertain",
      "Publication dispatch outcome is unconfirmed. Check outcome before retrying.",
    );
    return false;
  }
  row.runID = run.id;
  return true;
}

async function dispatchPublicationRun(
  sql: ReleaseSQL,
  db: DrizzleTx,
  publication: ReleaseControllerOptions["publication"],
  repository: ForgeRepository,
  row: ReleaseRow,
  state: ReleaseAccessGrants["state"],
) {
  await publication.protectReleaseTags(repository);
  await state(row, "dispatching");
  await updateAttemptPayload(
    db,
    row.attemptID,
    query`jsonb_set(${operationTable.payload}, '{dispatchIntendedAt}', to_jsonb(now()))`,
    query<boolean>`(${operationTable.payload}->>'dispatchIntendedAt') IS NULL`,
  );
  const admitted = await sql.begin(async (tx) => {
    await projectDevelopmentAuthorityIn(tx, row.createdBy, row.projectID);
    return publication.dispatch(
      repository,
      row.commitSHA,
      row.attemptID,
      row.version,
      releasePackageOwner(row.projectID),
    );
  });
  if (admitted.jobs.length !== 1) throw new Error("Publication run must contain exactly one job");
  row.runID = admitted.id;
}

async function ensurePublicationRun(
  sql: ReleaseSQL,
  db: DrizzleTx,
  publication: ReleaseControllerOptions["publication"],
  repository: ForgeRepository,
  row: ReleaseRow,
  state: ReleaseAccessGrants["state"],
) {
  if (!row.runID && row.dispatchIntended) {
    const resolved = await resolveDispatchedRun(publication, repository, row, state);
    if (!resolved) return false;
  }
  if (!row.runID) {
    await dispatchPublicationRun(sql, db, publication, repository, row, state);
  }
  await updateAttemptPayload(
    db,
    row.attemptID,
    query`jsonb_set(${operationTable.payload}, '{runId}', to_jsonb(${row.runID}::bigint))`,
  );
  return true;
}

async function hasPublicationSandboxEnded(db: DrizzleTx, row: ReleaseRow) {
  if (!row.runtimeAttemptID) return false;
  const [attempt] = await db
    .select({ state: runtimeAttempt.state })
    .from(runtimeAttempt)
    .where(eq(runtimeAttempt.id, row.runtimeAttemptID));
  return Boolean(attempt && ["failed", "stopped", "cleanup-failed"].includes(attempt.state));
}

async function ensurePublicationJob(
  db: DrizzleTx,
  publication: ReleaseControllerOptions["publication"],
  repository: ForgeRepository,
  row: ReleaseRow,
  state: ReleaseAccessGrants["state"],
) {
  if (row.jobHandle) return true;
  const jobs = await publication.jobs(repository, `kabiro-release-${row.attemptID}`);
  if (!jobs.length) {
    await state(row, "running");
    return false;
  }
  const [job] = jobs;
  if (jobs.length !== 1 || !job)
    throw new Error("Publication job identity is missing or ambiguous");
  row.jobHandle = job.handle;
  await updateAttemptPayload(
    db,
    row.attemptID,
    query`jsonb_set(${operationTable.payload}, '{jobHandle}', to_jsonb(${row.jobHandle}::text))`,
  );
  return true;
}

async function ensureEphemeralRunner(
  db: DrizzleTx,
  forge: ReleaseControllerOptions["forge"],
  repository: ForgeRepository,
  row: ReleaseRow,
) {
  if (row.runnerUUID) return;
  const runner = await forge.registerEphemeralRunner(repository, `kabiro-release-${row.attemptID}`);
  row.runnerID = runner.id;
  row.runnerUUID = runner.uuid;
  row.runnerToken = runner.token;
  await updateAttemptPayload(
    db,
    row.attemptID,
    query`${operationTable.payload} || jsonb_build_object(
      'runnerId', ${runner.id}::bigint,
      'runnerUuid', ${runner.uuid}::text,
      'runnerToken', ${runner.token}::text
    )`,
  );
}

async function advanceActivePublication(
  db: DrizzleTx,
  options: ReleaseControllerOptions,
  grants: ReleaseAccessGrants,
  repository: ForgeRepository,
  row: ReleaseRow,
) {
  if (await hasPublicationSandboxEnded(db, row)) {
    await grants.state(
      row,
      "failed",
      "Publication Sandbox ended. Existing artifacts are retained; use a new version for another build.",
    );
    await grants.cleanup(row);
    return;
  }
  const hasJob = await ensurePublicationJob(db, options.publication, repository, row, grants.state);
  if (!hasJob) return;
  await ensureEphemeralRunner(db, options.forge, repository, row);
  await grants.state(row, "running");
  await options.runtime.startPublication(row.attemptID, row.createdBy);
}

async function readPublicationCredential(
  db: DrizzleTx,
  secrets: ReleaseControllerOptions["secrets"],
  row: ReleaseRow,
) {
  const [grant] = await db
    .select({
      id: releaseAccessGrant.id,
      username: query<string>`${releaseAccessGrant.payload}->>'username'`,
    })
    .from(releaseAccessGrant)
    .where(
      and(
        query<boolean>`${releaseAccessGrant.payload}->>'releaseId' = ${row.id}`,
        query<boolean>`${releaseAccessGrant.payload}->>'scope' = 'publish'`,
        eq(releaseAccessGrant.state, "active"),
      ),
    );
  if (!grant) throw new Error("Publication credential receipt is missing");
  const credential = await secrets.read(`release-publish/${row.projectID}/${grant.id}`);
  if (!credential?.token) throw new Error("Publication credential receipt is unavailable");
  return { username: credential.username, token: credential.token };
}

async function verifyContractArtifacts(
  db: DrizzleTx,
  options: ReleaseControllerOptions,
  row: ReleaseRow,
) {
  const contract = row.contract;
  if (!contract) return;
  const credential = await readPublicationCredential(db, options.secrets, row);
  const owner = releasePackageOwner(row.projectID);
  const artifacts: ReleaseArtifact[] = [];
  const registryTargets = [
    ...contract.images.map((name) => ["image", name] as const),
    ...(contract.chart ? [["chart", contract.chart] as const] : []),
  ];
  for (const [kind, name] of registryTargets) {
    const observedArtifact = await options.publication.manifest(
      owner,
      name,
      row.version,
      credential.username,
      credential.token,
    );
    if ((kind === "chart") !== observedArtifact.helm)
      throw new Error("Artifact type differs from the release contract");
    artifacts.push(releaseArtifact.parse({ kind, name, digest: observedArtifact.digest }));
  }
  for (const file of contract.files) {
    const digest = await options.publication.genericFile(
      owner,
      file.name,
      row.version,
      file.filename,
      credential.username,
      credential.token,
    );
    artifacts.push(releaseArtifact.parse({ kind: "file", ...file, digest }));
  }
  if (
    row.artifacts.length &&
    JSON.stringify(releaseArtifact.array().parse(row.artifacts)) !== JSON.stringify(artifacts)
  )
    throw new Error("Published artifact references changed after their identities were recorded");
  if (!row.artifacts.length)
    await db.update(projectRelease).set({ artifacts }).where(eq(projectRelease.id, row.id));
  row.artifacts = artifacts;
}

async function reconcileContractPublication(
  sql: ReleaseSQL,
  db: DrizzleTx,
  options: ReleaseControllerOptions,
  grants: ReleaseAccessGrants,
  repository: ForgeRepository,
  row: ReleaseRow,
) {
  const hasRun = await ensurePublicationRun(
    sql,
    db,
    options.publication,
    repository,
    row,
    grants.state,
  );
  if (!hasRun || row.runID === null) return false;
  const observed = await options.publication.run(repository, row.runID);
  assertObservedRunMatches(observed, row, repository.owner);
  await db
    .update(projectRelease)
    .set({ runId: observed.id, runUrl: observed.html_url })
    .where(eq(projectRelease.id, row.id));
  if (["failure", "cancelled", "skipped"].includes(observed.status)) {
    await grants.state(
      row,
      "failed",
      "Publication workflow did not succeed. Inspect the native Forgejo run.",
    );
    await grants.cleanup(row);
    return false;
  }
  if (observed.status !== "success") {
    await advanceActivePublication(db, options, grants, repository, row);
    return false;
  }
  await grants.state(row, "checking");
  await verifyContractArtifacts(db, options, row);
  return true;
}

async function publishFinalRelease(
  sql: ReleaseSQL,
  publication: ReleaseControllerOptions["publication"],
  grants: ReleaseAccessGrants,
  repository: ForgeRepository,
  row: ReleaseRow,
) {
  await grants.state(row, "publishing");
  // The immutable intent exists before the native tag/Release write.
  await grants.authorize(sql, row.createdBy, row.projectID);
  const url = await sql.begin(async (tx) => {
    await projectDevelopmentAuthorityIn(tx, row.createdBy, row.projectID);
    const receipt = row.artifacts.map((artifact) =>
      artifact.kind === "file"
        ? `- ${artifact.name}/${artifact.filename}: \`${artifact.digest}\``
        : `- ${releasePackageOwner(row.projectID)}/${artifact.name}@${artifact.digest}`,
    );
    return publication.ensureRelease(
      repository,
      row.version,
      row.commitSHA,
      `${row.notes}\n\nSource: \`${row.commitSHA}\`${receipt.length ? `\n\nArtifacts:\n${receipt.join("\n")}` : ""}\n\n<!-- kabiro-release:${row.id} -->`,
    );
  });
  await sql.begin(async (tx) => {
    const txDb = drizzleTransaction(tx);
    await txDb
      .update(operationTable)
      .set({ state: "published", updatedAt: query`now()` })
      .where(
        and(eq(operationTable.id, row.attemptID), eq(operationTable.kind, "releases.attempt")),
      );
    await txDb
      .update(projectRelease)
      .set({ state: "published", releaseUrl: url, publishedAt: query`now()`, failure: null })
      .where(and(eq(projectRelease.id, row.id), eq(projectRelease.state, "publishing")));
  });
  row.state = "published";
  await grants.cleanup(row);
}

async function handleReconcileFailure(
  row: ReleaseRow,
  cause: unknown,
  grants: ReleaseAccessGrants,
) {
  if (row.state === "published") return;
  if (cause instanceof CommandError && ["forbidden", "not-found"].includes(cause.code)) {
    await grants.state(row, "failed", "Publication authority ended");
    await grants.cleanup(row);
    return;
  }
  const message = cause instanceof Error ? cause.message : "";
  const safe =
    safeReconcileErrors.has(message) ||
    /^Forgejo publication operation failed \(\d{3}\)$/.test(message);
  await grants.state(
    row,
    "uncertain",
    safe
      ? message
      : "Publication outcome needs reconciliation. Existing artifacts have not been rolled back.",
  );
}

async function reconcileActiveRelease(
  sql: ReleaseSQL,
  db: DrizzleTx,
  options: ReleaseControllerOptions,
  grants: ReleaseAccessGrants,
  row: ReleaseRow,
) {
  await grants.authorize(sql, row.createdBy, row.projectID);
  const context = await grants.project(row.projectID);
  if (row.contract) {
    const ready = await reconcileContractPublication(
      sql,
      db,
      options,
      grants,
      context.repository,
      row,
    );
    if (!ready) return;
  }
  await publishFinalRelease(sql, options.publication, grants, context.repository, row);
}

function createReleaseReconciler(options: ReleaseControllerOptions, grants: ReleaseAccessGrants) {
  async function reconcileOne(id: string) {
    return grants.lock(id, async (sql) => {
      const db = drizzleTransaction(sql);
      const row = await grants.record(id);
      if (!row) return;
      if (row.ended || ["published", "failed"].includes(row.state)) {
        await grants.cleanup(row);
        return;
      }
      try {
        await reconcileActiveRelease(sql, db, options, grants, row);
      } catch (cause) {
        await handleReconcileFailure(row, cause, grants);
      }
    });
  }

  return { reconcileOne };
}

function createReleaseCredentialsEndpoint(
  options: ReleaseControllerOptions,
  grants: ReleaseAccessGrants,
) {
  const { database, publication, secrets } = options;
  const { authorize, grantIntent, lock, project, provisionGrant, record } = grants;

  function isActiveAttemptRow(
    row: ReleaseRow | undefined,
    attemptID: string,
  ): row is ReleaseRow & {
    runID: NonNullable<ReleaseRow["runID"]>;
    jobHandle: NonNullable<ReleaseRow["jobHandle"]>;
    runtimeAttemptID: NonNullable<ReleaseRow["runtimeAttemptID"]>;
    contract: NonNullable<ReleaseRow["contract"]>;
  } {
    return Boolean(
      row &&
        row.attemptID === attemptID &&
        row.runID &&
        row.dispatchIntended &&
        row.jobHandle &&
        row.state === "running" &&
        !row.ended &&
        row.runtimeAttemptID &&
        row.contract,
    );
  }

  async function assertVersionNotPublished(
    projectID: string,
    version: string,
    contract: NonNullable<ReleaseRow["contract"]>,
  ) {
    const owner = releasePackageOwner(projectID);
    for (const name of [...contract.images, ...(contract.chart ? [contract.chart] : [])]) {
      if (await publication.versionExists(owner, name, version))
        throw new CommandError(
          "conflict",
          "This version already contains artifacts. Publish a new version instead of overwriting them.",
        );
    }
    for (const file of contract.files) {
      if (await publication.versionExists(owner, file.name, version, "generic"))
        throw new CommandError(
          "conflict",
          "This version already contains files. Publish a new version instead of overwriting them.",
        );
    }
  }

  async function credentials(request: Request, attemptID: string) {
    const supplied = request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
    const expected = runtimePublicationToken(options.signingKey, attemptID);
    const suppliedBytes = Buffer.from(supplied),
      expectedBytes = Buffer.from(expected);
    if (
      request.method !== "POST" ||
      suppliedBytes.length !== expectedBytes.length ||
      !timingSafeEqual(suppliedBytes, expectedBytes)
    )
      return new Response(null, { status: 403 });
    const [link] = await database.db
      .select({ releaseID: operationTable.scopeId })
      .from(operationTable)
      .where(
        and(
          eq(operationTable.id, attemptID),
          eq(operationTable.kind, "releases.attempt"),
          eq(operationTable.scopeType, "project_release"),
        ),
      );
    if (!link) return new Response(null, { status: 403 });
    // The same cross-process lock fences both credential issuance and End attempt.
    return lock(link.releaseID, async (sql) => {
      const db = drizzleTransaction(sql);
      const row = await record(link.releaseID);
      if (!isActiveAttemptRow(row, attemptID)) return new Response(null, { status: 409 });
      await authorize(sql, row.createdBy, row.projectID);
      const [runtime] = await db
        .select({ id: runtimeAttempt.id })
        .from(runtimeAttempt)
        .where(
          and(
            eq(runtimeAttempt.id, row.runtimeAttemptID),
            inArray(runtimeAttempt.state, ["starting", "ready"]),
            isNull(runtimeAttempt.stopIntendedAt),
            eq(runtimeAttempt.isolatedKind, "publication"),
          ),
        );
      const context = await project(row.projectID);
      const actual = await publication.run(context.repository, row.runID);
      if (
        !runtime ||
        !matchesObservedWorkflowRun(actual, row, context.repository.owner) ||
        !(await publication.attestTask(context.repository, row.jobHandle, actual))
      )
        return new Response(null, { status: 403 });
      let [grant] = await db
        .select({ id: releaseAccessGrant.id })
        .from(releaseAccessGrant)
        .where(
          and(
            query<boolean>`${releaseAccessGrant.payload}->>'releaseId' = ${row.id}`,
            query<boolean>`${releaseAccessGrant.payload}->>'scope' = 'publish'`,
            inArray(releaseAccessGrant.state, ["pending", "active"]),
          ),
        );
      if (!grant) {
        grant = { id: crypto.randomUUID() };
        await grantIntent(
          sql,
          row.projectID,
          row.createdBy,
          grant.id,
          `Release ${row.version}`,
          "publish",
          row.id,
        );
      }
      let credential = await secrets.read(`release-publish/${row.projectID}/${grant.id}`);
      if (!credential?.token) {
        // A retry must not silently replace content already published under this version.
        await assertVersionNotPublished(row.projectID, row.version, row.contract);
        const account = await provisionGrant(grant.id);
        const token = await sql.begin(async (tx) => {
          await projectDevelopmentAuthorityIn(tx, row.createdBy, row.projectID);
          return publication.issueToken(
            context.repository,
            account.username,
            account.password,
            "publish",
            grant.id,
          );
        });
        credential = {
          username: account.username,
          password: account.password,
          token: token.sha1,
        };
        await secrets.create(`release-publish/${row.projectID}/${grant.id}`, credential);
        await db
          .update(releaseAccessGrant)
          .set({
            payload: query`jsonb_set(${releaseAccessGrant.payload}, '{tokenId}', to_jsonb(${token.id}::bigint))`,
            updatedAt: query`now()`,
          })
          .where(eq(releaseAccessGrant.id, grant.id));
      }
      // Recover a lost DB acknowledgement after the immutable secret was sealed.
      await db
        .update(releaseAccessGrant)
        .set({
          state: "active",
          activeKey: `releases.access.publish:${row.id}`,
          updatedAt: query`now()`,
        })
        .where(eq(releaseAccessGrant.id, grant.id));
      return Response.json(
        {
          username: credential.username,
          token: credential.token,
          packageOwner: releasePackageOwner(row.projectID),
        },
        { headers: { "cache-control": "no-store" } },
      );
    });
  }

  return { credentials };
}
