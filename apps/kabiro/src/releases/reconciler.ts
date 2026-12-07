import { and, eq, sql as query } from "drizzle-orm";
import { drizzleTransaction } from "#db/client";
import {
  operation as operationTable,
  projectRelease,
  releaseAccessGrant,
  runtimeAttempt,
} from "#db/schema";
import {
  type ReleaseArtifact,
  releaseArtifact,
  releasePackageOwner,
} from "#domain/project/release";
import type { ForgeRepository } from "#forge/contracts";
import { projectDevelopmentAuthorityIn } from "../access/authority";
import { CommandError } from "../command-error";
import type {
  ReleaseAccessGrants,
  ReleaseControllerOptions,
  ReleaseRow,
  ReleaseSQL,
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

function assertObservedRunMatches(
  observed: ObservedPublicationRun | null | undefined,
  row: ReleaseRow,
  owner: string,
): asserts observed is ObservedPublicationRun {
  const mismatch = new Error(
    "Publication run identity differs from its admitted commit and inputs",
  );
  if (
    !observed ||
    observed.id !== row.runID ||
    observed.commit_sha !== row.commitSHA ||
    observed.event !== "workflow_dispatch" ||
    observed.workflow_id !== "kabiro-release.yml" ||
    observed.trigger_user.login !== owner
  )
    throw mismatch;
  const inputs = JSON.parse(observed.event_payload).inputs;
  if (
    inputs?.kabiro_release_id !== row.attemptID ||
    inputs?.version !== row.version ||
    inputs?.package_owner !== releasePackageOwner(row.projectID)
  )
    throw mismatch;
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
  await db
    .update(operationTable)
    .set({
      payload: query`jsonb_set(${operationTable.payload}, '{dispatchIntendedAt}', to_jsonb(now()))`,
      updatedAt: query`now()`,
    })
    .where(
      and(
        eq(operationTable.id, row.attemptID),
        eq(operationTable.kind, "releases.attempt"),
        query<boolean>`(${operationTable.payload}->>'dispatchIntendedAt') IS NULL`,
      ),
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
  await db
    .update(operationTable)
    .set({
      payload: query`jsonb_set(${operationTable.payload}, '{runId}', to_jsonb(${row.runID}::bigint))`,
      updatedAt: query`now()`,
    })
    .where(and(eq(operationTable.id, row.attemptID), eq(operationTable.kind, "releases.attempt")));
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
  await db
    .update(operationTable)
    .set({
      payload: query`jsonb_set(${operationTable.payload}, '{jobHandle}', to_jsonb(${row.jobHandle}::text))`,
      updatedAt: query`now()`,
    })
    .where(and(eq(operationTable.id, row.attemptID), eq(operationTable.kind, "releases.attempt")));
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
  await db
    .update(operationTable)
    .set({
      payload: query`${operationTable.payload} || jsonb_build_object(
        'runnerId', ${runner.id}::bigint,
        'runnerUuid', ${runner.uuid}::text,
        'runnerToken', ${runner.token}::text
      )`,
      updatedAt: query`now()`,
    })
    .where(and(eq(operationTable.id, row.attemptID), eq(operationTable.kind, "releases.attempt")));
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
