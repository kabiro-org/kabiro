import { timingSafeEqual } from "node:crypto";
import { and, eq, inArray, isNotNull, isNull, sql as query } from "drizzle-orm";
import { drizzleTransaction } from "#db/client";
import { notifyInvalidation } from "#db/invalidation";
import { projectRelease, runtimeAttempt } from "#db/schema";
import { type ReleaseArtifact, releaseArtifact, releasePackageOwner } from "#domain/project";
import { runtimePublicationToken } from "#domain/runtime";
import type { ForgeRepository } from "#forge/contracts";
import { projectDevelopmentAuthorityIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";
import {
  type ReleaseAccessGrants,
  type ReleaseControllerOptions,
  type ReleaseRow,
  type ReleaseSQL,
  readProjectReleaseGrants,
} from "./access-grants";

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

async function updateAttempt(
  sql: ReleaseSQL,
  releaseID: string,
  attemptID: string,
  mutate: (attempt: Record<string, unknown>) => Record<string, unknown> | null,
) {
  await sql.begin(async (tx) => {
    const db = drizzleTransaction(tx);
    const [locked] = await db
      .select({ projectId: projectRelease.projectId, attempt: projectRelease.attempt })
      .from(projectRelease)
      .where(eq(projectRelease.id, releaseID))
      .for("no key update");
    if (!locked?.attempt || locked.attempt["id"] !== attemptID) return;
    const next = mutate(locked.attempt);
    if (!next) return;
    await db
      .update(projectRelease)
      .set({ attempt: { ...next, updatedAt: new Date().toISOString() } })
      .where(eq(projectRelease.id, releaseID));
    await notifyInvalidation(tx, [
      { projectId: locked.projectId, scope: "system" },
      { projectId: locked.projectId, scope: "releases" },
    ]);
  });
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
  publication: ReleaseControllerOptions["publication"],
  repository: ForgeRepository,
  row: ReleaseRow,
  state: ReleaseAccessGrants["state"],
) {
  await publication.protectReleaseTags(repository);
  await state(row, "dispatching");
  // Claim dispatch intent and verify authority in a short transaction before calling Forgejo.
  await sql.begin(async (tx) => {
    await projectDevelopmentAuthorityIn(tx, row.createdBy, row.projectID);
    const db = drizzleTransaction(tx);
    const [locked] = await db
      .select({ attempt: projectRelease.attempt })
      .from(projectRelease)
      .where(eq(projectRelease.id, row.id))
      .for("no key update");
    if (
      locked?.attempt &&
      locked.attempt["id"] === row.attemptID &&
      locked.attempt["dispatchIntendedAt"] == null
    ) {
      const now = new Date().toISOString();
      await db
        .update(projectRelease)
        .set({
          attempt: {
            ...locked.attempt,
            dispatchIntendedAt: now,
            updatedAt: now,
          },
        })
        .where(eq(projectRelease.id, row.id));
      await notifyInvalidation(tx, [
        { projectId: row.projectID, scope: "system" },
        { projectId: row.projectID, scope: "releases" },
      ]);
    }
  });
  const admitted = await publication.dispatch(
    repository,
    row.commitSHA,
    row.attemptID,
    row.version,
    releasePackageOwner(row.projectID),
  );
  if (admitted.jobs.length !== 1) throw new Error("Publication run must contain exactly one job");
  row.runID = admitted.id;
  await updateAttempt(sql, row.id, row.attemptID, (attempt) => ({ ...attempt, runId: row.runID }));
}

async function ensurePublicationRun(
  sql: ReleaseSQL,
  publication: ReleaseControllerOptions["publication"],
  repository: ForgeRepository,
  row: ReleaseRow,
  state: ReleaseAccessGrants["state"],
) {
  if (!row.runID && row.dispatchIntended) {
    const resolved = await resolveDispatchedRun(publication, repository, row, state);
    if (!resolved) return false;
    await updateAttempt(sql, row.id, row.attemptID, (attempt) => ({
      ...attempt,
      runId: row.runID,
    }));
  }
  if (!row.runID) {
    await dispatchPublicationRun(sql, publication, repository, row, state);
  }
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
  sql: ReleaseSQL,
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
  await updateAttempt(sql, row.id, row.attemptID, (attempt) => ({
    ...attempt,
    jobHandle: row.jobHandle,
  }));
  return true;
}

async function ensureEphemeralRunner(
  sql: ReleaseSQL,
  forge: ReleaseControllerOptions["forge"],
  repository: ForgeRepository,
  row: ReleaseRow,
) {
  if (row.runnerUUID) return;
  const runner = await forge.registerEphemeralRunner(repository, `kabiro-release-${row.attemptID}`);
  row.runnerID = runner.id;
  row.runnerUUID = runner.uuid;
  row.runnerToken = runner.token;
  await updateAttempt(sql, row.id, row.attemptID, (attempt) => ({
    ...attempt,
    runnerId: runner.id,
    runnerUuid: runner.uuid,
    runnerToken: runner.token,
  }));
}

async function advanceActivePublication(
  sql: ReleaseSQL,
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
  const hasJob = await ensurePublicationJob(
    sql,
    options.publication,
    repository,
    row,
    grants.state,
  );
  if (!hasJob) return;
  await ensureEphemeralRunner(sql, options.forge, repository, row);
  await grants.state(row, "running");
  await options.runtime.startPublication(row.attemptID, row.createdBy);
}

async function readPublicationCredential(
  db: DrizzleTx,
  secrets: ReleaseControllerOptions["secrets"],
  row: ReleaseRow,
) {
  const grant = (await readProjectReleaseGrants(db, row.projectID)).find(
    (g) => g.releaseId === row.id && g.scope === "publish" && g.state === "active",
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
  if (!row.artifacts.length) {
    await db.update(projectRelease).set({ artifacts }).where(eq(projectRelease.id, row.id));
    await notifyInvalidation(db, [
      { projectId: row.projectID, scope: "system" },
      { projectId: row.projectID, scope: "releases" },
    ]);
  }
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
  await notifyInvalidation(db, [
    { projectId: row.projectID, scope: "system" },
    { projectId: row.projectID, scope: "releases" },
  ]);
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
    await advanceActivePublication(sql, db, options, grants, repository, row);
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
  const receipt = row.artifacts.map((artifact) =>
    artifact.kind === "file"
      ? `- ${artifact.name}/${artifact.filename}: \`${artifact.digest}\``
      : `- ${releasePackageOwner(row.projectID)}/${artifact.name}@${artifact.digest}`,
  );
  const url = await publication.ensureRelease(
    repository,
    row.version,
    row.commitSHA,
    `${row.notes}\n\nSource: \`${row.commitSHA}\`${receipt.length ? `\n\nArtifacts:\n${receipt.join("\n")}` : ""}\n\n<!-- kabiro-release:${row.id} -->`,
  );
  await sql.begin(async (tx) => {
    const txDb = drizzleTransaction(tx);
    const [locked] = await txDb
      .select({ state: projectRelease.state, attempt: projectRelease.attempt })
      .from(projectRelease)
      .where(eq(projectRelease.id, row.id))
      .for("no key update");
    if (!locked) return;
    const nextAttempt =
      locked.attempt && locked.attempt["id"] === row.attemptID
        ? { ...locked.attempt, state: "published", updatedAt: new Date().toISOString() }
        : locked.attempt;
    await txDb
      .update(projectRelease)
      .set({
        attempt: nextAttempt,
        ...(locked.state === "publishing"
          ? { state: "published", releaseUrl: url, publishedAt: query`now()`, failure: null }
          : {}),
      })
      .where(eq(projectRelease.id, row.id));
    await notifyInvalidation(tx, [
      { projectId: row.projectID, scope: "system" },
      { projectId: row.projectID, scope: "releases" },
    ]);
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

export function createReleaseReconciler(
  options: ReleaseControllerOptions,
  grants: ReleaseAccessGrants,
) {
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

export function createReleaseCredentialsEndpoint(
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
      .select({ releaseID: projectRelease.id })
      .from(projectRelease)
      .where(
        and(
          isNotNull(projectRelease.attempt),
          query`${projectRelease.attempt}->>'id' = ${attemptID}`,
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
      const existingGrant = (await readProjectReleaseGrants(db, row.projectID)).find(
        (g) =>
          g.releaseId === row.id &&
          g.scope === "publish" &&
          (g.state === "pending" || g.state === "active"),
      );
      let grant = existingGrant ? { id: existingGrant.id } : undefined;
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
        const account = await provisionGrant(row.projectID, grant.id);
        await sql.begin((tx) => projectDevelopmentAuthorityIn(tx, row.createdBy, row.projectID));
        const token = await publication.issueToken(
          context.repository,
          account.username,
          account.password,
          "publish",
          grant.id,
        );
        credential = {
          username: account.username,
          password: account.password,
          token: token.sha1,
        };
        await secrets.create(`release-publish/${row.projectID}/${grant.id}`, credential);
        await grants.updateGrant(row.projectID, grant.id, (g) => ({
          ...g,
          tokenId: token.id,
          updatedAt: new Date().toISOString(),
        }));
      }
      // Recover a lost DB acknowledgement after the immutable secret was sealed.
      await grants.updateGrant(row.projectID, grant.id, (g) => ({
        ...g,
        state: "active",
        activeKey: `releases.access.publish:${row.id}`,
        updatedAt: new Date().toISOString(),
      }));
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
