import { timingSafeEqual } from "node:crypto";
import { eq, sql as query } from "drizzle-orm";
import { z } from "zod";
import { drizzleTransaction } from "#db/client";
import { projectRelease } from "#db/schema";
import { type ReleaseArtifact, releaseArtifact, releasePackageOwner } from "#domain/project";
import { runtimePublicationToken } from "#domain/runtime";
import type { ForgeRepository } from "#forge/contracts";
import { projectDevelopmentAuthorityIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";
import { registerEphemeralForgeRunner } from "../delivery/api";
import {
  notifyReleaseInvalidation,
  type ReleaseAccessGrants,
  type ReleaseControllerOptions,
  type ReleaseRow,
  readProjectReleaseGrants,
} from "./access-grants";

type DrizzleTx = ReturnType<typeof drizzleTransaction>;
type RunCandidate =
  | NonNullable<Awaited<ReturnType<ReleaseControllerOptions["publication"]["run"]>>>
  | Awaited<ReturnType<ReleaseControllerOptions["publication"]["runs"]>>[number];

const SAFE_RECONCILE_ERRORS = new Set([
  "Publication run identity differs from its admitted commit and inputs",
  "Publication job identity is missing or ambiguous",
  "Publication credential receipt is missing",
  "Publication credential receipt is unavailable",
  "Expected release artifact is unavailable",
  "Expected generic package is unavailable",
  "Expected release file is unavailable",
  "Registry manifest digest is unavailable",
  "Published artifact references changed after their identities were recorded",
]);

function matchesWorkflowRun(
  candidate: RunCandidate | null | undefined,
  row: ReleaseRow,
  owner: string,
  requireExactRun: boolean,
): boolean {
  if (
    candidate?.event !== "workflow_dispatch" ||
    candidate.workflow_id !== "kabiro-release.yml" ||
    candidate.trigger_user.login !== owner
  )
    return false;
  if (
    requireExactRun &&
    (candidate.id !== row.runID ||
      ("commit_sha" in candidate && candidate.commit_sha !== row.commitSHA))
  )
    return false;
  try {
    const inputs = JSON.parse(candidate.event_payload).inputs;
    if (inputs?.kabiro_release_id !== row.attemptID) return false;
    return (
      !requireExactRun ||
      (inputs?.version === row.version &&
        inputs?.package_owner === releasePackageOwner(row.projectID))
    );
  } catch {
    return false;
  }
}

export function createReleaseReconciler(
  options: ReleaseControllerOptions,
  grants: ReleaseAccessGrants,
) {
  const { database, forge, publication, runtime, secrets } = options;

  async function ensurePublicationRun(repository: ForgeRepository, row: ReleaseRow) {
    if (!row.runID && row.dispatchIntended) {
      const matching = (await publication.runs(repository, row.commitSHA)).filter((v) =>
        matchesWorkflowRun(v, row, repository.owner, false),
      );
      if (matching.length !== 1 || !matching[0]) {
        await grants.state(
          row,
          "uncertain",
          "Publication dispatch outcome is unconfirmed. Check outcome before retrying.",
        );
        return false;
      }
      row.runID = matching[0].id;
      await grants.patchAttempt(row.id, row.attemptID, { runId: row.runID });
    }
    if (!row.runID) {
      await publication.protectReleaseTags(repository);
      await grants.state(row, "dispatching");
      await grants.patchAttempt(
        row.id,
        row.attemptID,
        (a, now) => (a["dispatchIntendedAt"] == null ? { dispatchIntendedAt: now } : null),
        (tx) => projectDevelopmentAuthorityIn(tx, row.createdBy, row.projectID),
      );
      const admitted = await publication.dispatch(
        repository,
        row.commitSHA,
        row.attemptID,
        row.version,
        releasePackageOwner(row.projectID),
      );
      if (admitted.jobs.length !== 1)
        throw new Error("Publication run must contain exactly one job");
      row.runID = admitted.id;
      await grants.patchAttempt(row.id, row.attemptID, { runId: row.runID });
    }
    return true;
  }

  async function advanceActivePublication(repository: ForgeRepository, row: ReleaseRow) {
    if (row.runtimeAttemptID) {
      const [attempt] = await database.client<{ state: string }[]>`
        SELECT state FROM kabiro.runtime_attempt WHERE id=${row.runtimeAttemptID}`;
      if (attempt && ["failed", "stopped"].includes(attempt.state)) {
        await grants.state(
          row,
          "failed",
          "Publication Sandbox ended. Existing artifacts are retained; use a new version for another build.",
        );
        await grants.cleanup(row);
        return;
      }
    }
    if (!row.jobHandle) {
      const jobs = await publication.jobs(repository, `kabiro-release-${row.attemptID}`);
      if (!jobs.length) {
        await grants.state(row, "running");
        return;
      }
      if (jobs.length !== 1 || !jobs[0])
        throw new Error("Publication job identity is missing or ambiguous");
      row.jobHandle = jobs[0].handle;
      await grants.patchAttempt(row.id, row.attemptID, { jobHandle: row.jobHandle });
    }
    if (!row.runnerUUID) {
      const runner = await registerEphemeralForgeRunner({
        forge,
        repository,
        name: `kabiro-release-${row.attemptID}`,
        persist: async (reg) => {
          await grants.patchAttempt(row.id, row.attemptID, {
            runnerId: reg.id,
            runnerUuid: reg.uuid,
            runnerToken: reg.token,
          });
          return true;
        },
      });
      if (runner) {
        row.runnerID = runner.id;
        row.runnerUUID = runner.uuid;
        row.runnerToken = runner.token;
      }
    }
    await grants.state(row, "running");
    await runtime.startPublication(row.attemptID, row.createdBy);
  }

  async function verifyContractArtifacts(db: DrizzleTx, row: ReleaseRow) {
    const contract = row.contract;
    if (!contract) return;
    const grant = (await readProjectReleaseGrants(db, row.projectID)).find(
      (g) => g.releaseId === row.id && g.scope === "publish" && g.state === "active",
    );
    if (!grant) throw new Error("Publication credential receipt is missing");
    const cred = await secrets.read(`release-publish/${row.projectID}/${grant.id}`);
    if (!cred?.token) throw new Error("Publication credential receipt is unavailable");
    const owner = releasePackageOwner(row.projectID);
    const targets = [
      ...contract.images.map((name) => ["image", name] as const),
      ...(contract.chart ? [["chart", contract.chart] as const] : []),
    ];
    const [registryArtifacts, fileArtifacts] = await Promise.all([
      Promise.all(
        targets.map(async ([kind, name]) => {
          const obs = await publication.manifest(
            owner,
            name,
            row.version,
            cred.username,
            cred.token as string,
          );
          if ((kind === "chart") !== obs.helm)
            throw new Error("Artifact type differs from the release contract");
          return releaseArtifact.parse({ kind, name, digest: obs.digest });
        }),
      ),
      Promise.all(
        contract.files.map(async (file) =>
          releaseArtifact.parse({
            kind: "file",
            ...file,
            digest: await publication.genericFile(
              owner,
              file.name,
              row.version,
              file.filename,
              cred.username,
              cred.token as string,
            ),
          }),
        ),
      ),
    ]);
    const artifacts: ReleaseArtifact[] = [...registryArtifacts, ...fileArtifacts];
    if (
      row.artifacts.length &&
      JSON.stringify(releaseArtifact.array().parse(row.artifacts)) !== JSON.stringify(artifacts)
    )
      throw new Error("Published artifact references changed after their identities were recorded");
    if (!row.artifacts.length) {
      await db.update(projectRelease).set({ artifacts }).where(eq(projectRelease.id, row.id));
      await notifyReleaseInvalidation(db, row.projectID);
    }
    row.artifacts = artifacts;
  }

  async function reconcileContractPublication(
    db: DrizzleTx,
    repository: ForgeRepository,
    row: ReleaseRow,
  ) {
    if (!(await ensurePublicationRun(repository, row)) || row.runID === null) return false;
    const observed = await publication.run(repository, row.runID);
    if (!observed || !matchesWorkflowRun(observed, row, repository.owner, true))
      throw new Error("Publication run identity differs from its admitted commit and inputs");
    const updatedRun = await database.client<{ id: string }[]>`
      UPDATE kabiro.project_release SET run_id=${observed.id}, run_url=${observed.html_url}
      WHERE id=${row.id} AND (run_id IS DISTINCT FROM ${observed.id} OR run_url IS DISTINCT FROM ${observed.html_url})
      RETURNING id`;
    if (updatedRun.length > 0) await notifyReleaseInvalidation(db, row.projectID);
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
      await advanceActivePublication(repository, row);
      return false;
    }
    await grants.state(row, "checking");
    await verifyContractArtifacts(db, row);
    return true;
  }

  async function publishFinalRelease(repository: ForgeRepository, row: ReleaseRow) {
    await grants.updateRelease(
      row.id,
      row.attemptID,
      ({ state: cur }) => ({
        attemptPatch: { state: "publishing" },
        ...(cur !== "published" ? { release: { state: "publishing", failure: null } } : {}),
      }),
      (tx) => projectDevelopmentAuthorityIn(tx, row.createdBy, row.projectID),
    );
    row.state = "publishing";
    row.attemptState = "publishing";
    const receipt = row.artifacts.map((a) =>
      a.kind === "file"
        ? `- ${a.name}/${a.filename}: \`${a.digest}\``
        : `- ${releasePackageOwner(row.projectID)}/${a.name}@${a.digest}`,
    );
    const url = await publication.ensureRelease(
      repository,
      row.version,
      row.commitSHA,
      `${row.notes}\n\nSource: \`${row.commitSHA}\`${receipt.length ? `\n\nArtifacts:\n${receipt.join("\n")}` : ""}\n\n<!-- kabiro-release:${row.id} -->`,
    );
    await grants.updateRelease(row.id, row.attemptID, ({ state: cur }) => ({
      attemptPatch: { state: "published" },
      ...(cur === "publishing"
        ? {
            release: {
              state: "published",
              releaseUrl: url,
              publishedAt: query`now()`,
              failure: null,
            },
          }
        : {}),
    }));
    row.state = "published";
    await grants.cleanup(row);
  }

  async function handleReconcileFailure(row: ReleaseRow, cause: unknown) {
    if (row.state === "published") return;
    if (cause instanceof CommandError && ["forbidden", "not-found"].includes(cause.code)) {
      await grants.state(row, "failed", "Publication authority ended");
      await grants.cleanup(row);
      return;
    }
    const message = cause instanceof Error ? cause.message : "";
    const safe =
      SAFE_RECONCILE_ERRORS.has(message) ||
      /^Forgejo publication operation failed \(\d{3}\)$/.test(message);
    await grants.state(
      row,
      "uncertain",
      safe
        ? message
        : "Publication outcome needs reconciliation. Existing artifacts have not been rolled back.",
    );
  }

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
        await grants.authorize(sql, row.createdBy, row.projectID);
        const { repository } = await grants.project(row.projectID);
        if (row.contract && !(await reconcileContractPublication(db, repository, row))) return;
        await publishFinalRelease(repository, row);
      } catch (cause) {
        await handleReconcileFailure(row, cause);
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

  async function credentials(request: Request, attemptID: string) {
    const supplied = Buffer.from(
      request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "",
    );
    const expected = Buffer.from(runtimePublicationToken(options.signingKey, attemptID));
    if (
      request.method !== "POST" ||
      supplied.length !== expected.length ||
      !timingSafeEqual(supplied, expected) ||
      !z.uuid().safeParse(attemptID).success
    )
      return new Response(null, { status: 403 });
    const [link] = await database.client<{ releaseID: string }[]>`
      SELECT id AS "releaseID" FROM kabiro.project_release
      WHERE attempt IS NOT NULL AND (id=${attemptID} OR attempt->>'id'=${attemptID})`;
    if (!link) return new Response(null, { status: 403 });
    // The same cross-process lock fences both credential issuance and End attempt.
    return lock(link.releaseID, async (sql) => {
      const db = drizzleTransaction(sql);
      const row = await record(link.releaseID);
      if (
        !row ||
        row.attemptID !== attemptID ||
        !row.runID ||
        !row.dispatchIntended ||
        !row.jobHandle ||
        row.state !== "running" ||
        row.ended ||
        !row.runtimeAttemptID ||
        !row.contract
      )
        return new Response(null, { status: 409 });
      await authorize(sql, row.createdBy, row.projectID);
      const [rt] = await sql<{ id: string }[]>`
        SELECT id FROM kabiro.runtime_attempt
        WHERE id=${row.runtimeAttemptID} AND state IN ('starting','ready') AND isolated_kind='publication'`;
      if (!rt) return new Response(null, { status: 403 });
      const context = await project(row.projectID);
      const existingGrant = (await readProjectReleaseGrants(db, row.projectID)).find(
        (g) =>
          g.releaseId === row.id &&
          g.scope === "publish" &&
          (g.state === "pending" || g.state === "active"),
      );
      const grantID = existingGrant?.id ?? crypto.randomUUID();
      if (!existingGrant)
        await grantIntent(
          row.projectID,
          row.createdBy,
          grantID,
          `Release ${row.version}`,
          "publish",
          row.id,
        );
      let cred = await secrets.read(`release-publish/${row.projectID}/${grantID}`);
      let tokenId: number | undefined;
      if (!cred?.token) {
        const account = await provisionGrant(row.projectID, grantID);
        const token = await publication.issueToken(
          context.repository,
          account.username,
          account.password,
          "publish",
          grantID,
        );
        cred = { username: account.username, password: account.password, token: token.sha1 };
        await secrets.create(`release-publish/${row.projectID}/${grantID}`, cred);
        tokenId = token.id;
      }
      await grants.updateGrant(row.projectID, grantID, {
        state: "active",
        activeKey: `releases.access.publish:${row.id}`,
        ...(tokenId !== undefined ? { tokenId } : {}),
      });
      return Response.json(
        {
          username: cred.username,
          token: cred.token,
          packageOwner: releasePackageOwner(row.projectID),
        },
        { headers: { "cache-control": "no-store" } },
      );
    });
  }

  return { credentials };
}
