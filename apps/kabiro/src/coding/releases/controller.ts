import { and, desc, eq, isNotNull, isNull, ne, notInArray, or, sql as query } from "drizzle-orm";
import { z } from "zod";
import { isUniqueViolation } from "#db/client";
import { projectRelease, projectReleaseGrant, runtimeAttempt } from "#db/schema";
import {
  publishRelease,
  type ReleaseArtifact,
  type ReleaseSettingsView,
  releaseArtifact,
  releaseContract,
  releasePackageOwner,
  versionSuggestions,
} from "#domain/project";
import { runtimePublicationToken } from "#domain/runtime";
import type { ForgeRepository } from "#forge/contracts";
import { timingSafeEqualString } from "../../agents/turn-authority/api";
import { projectAccessIn, projectDevelopmentAuthorityIn } from "../../platform/access/authority";
import { reportFailure } from "../../platform/server/failure-log";
import { CommandError } from "../../shared/command-error";
import { runBounded } from "../../shared/run-bounded";
import {
  reconcileEphemeralJob,
  registerEphemeralForgeRunner,
  teardownEphemeralRunnerResources,
} from "../delivery/api";
import {
  createReleaseAccessGrants,
  notifyReleaseInvalidation,
  publicationWorkflow,
  type ReleaseControllerOptions,
  readProjectReleaseGrants,
} from "./access-grants";

type ReleaseState = (typeof projectRelease.$inferSelect)["state"];
type AttemptPatch = Partial<
  Pick<
    typeof projectRelease.$inferInsert,
    "runId" | "runnerId" | "runnerUuid" | "runnerToken" | "jobHandle" | "attemptCompletedAt"
  >
>;
type ReleaseRow = {
  id: string;
  projectID: string;
  version: string;
  commitSHA: string;
  notes: string;
  state: string;
  createdBy: string;
  contract: z.output<typeof releaseContract> | null;
  attemptID: string;
  runID: number | null;
  runnerID: number | null;
  runnerUUID: string | null;
  jobHandle: string | null;
  runtimeAttemptID: string | null;
  ended: boolean;
  artifacts: ReleaseArtifact[];
};

export function createReleaseController(options: ReleaseControllerOptions) {
  const { database, forge, publication, runtime, secrets } = options;
  const grants = createReleaseAccessGrants(options);
  const { access, authorize, lock, project, revoke } = grants;

  async function record(id: string): Promise<ReleaseRow | undefined> {
    const [row] = await database.db
      .select({
        id: projectRelease.id,
        projectID: projectRelease.projectId,
        version: projectRelease.version,
        commitSHA: projectRelease.commitSha,
        notes: projectRelease.notes,
        state: projectRelease.state,
        createdBy: projectRelease.createdBy,
        contract: projectRelease.contract,
        artifacts: projectRelease.artifacts,
        endedAt: projectRelease.endedAt,
        attemptID: projectRelease.attemptId,
        runID: projectRelease.runId,
        runnerID: projectRelease.runnerId,
        runnerUUID: projectRelease.runnerUuid,
        jobHandle: projectRelease.jobHandle,
        runtimeAttemptID: projectRelease.runtimeAttemptId,
      })
      .from(projectRelease)
      .where(and(eq(projectRelease.id, id), isNotNull(projectRelease.attemptId)));
    if (!row?.attemptID) return undefined;
    return {
      id: row.id,
      projectID: row.projectID,
      version: row.version,
      commitSHA: row.commitSHA,
      notes: row.notes,
      state: row.state,
      createdBy: row.createdBy,
      contract: row.contract as z.output<typeof releaseContract> | null,
      attemptID: row.attemptID,
      runID: row.runID,
      runnerID: row.runnerID,
      runnerUUID: row.runnerUUID,
      jobHandle: row.jobHandle,
      runtimeAttemptID: row.runtimeAttemptID,
      ended: row.endedAt !== null,
      artifacts: row.artifacts as ReleaseArtifact[],
    };
  }

  async function patchRelease(
    row: Pick<ReleaseRow, "id" | "projectID" | "attemptID">,
    attemptPatch: AttemptPatch,
    next?: { state: ReleaseState; failure?: string | null },
  ) {
    const now = new Date();
    if (next) {
      await database.db
        .update(projectRelease)
        .set({
          state: next.state,
          failure: next.failure ?? null,
          attemptState: query`CASE WHEN ${projectRelease.attemptId} = ${row.attemptID} THEN ${next.state} ELSE ${projectRelease.attemptState} END`,
          attemptUpdatedAt: query`CASE WHEN ${projectRelease.attemptId} = ${row.attemptID} THEN ${now} ELSE ${projectRelease.attemptUpdatedAt} END`,
          ...attemptPatch,
        })
        .where(and(eq(projectRelease.id, row.id), ne(projectRelease.state, "published")));
    } else {
      await database.db
        .update(projectRelease)
        .set({ ...attemptPatch, attemptUpdatedAt: now })
        .where(and(eq(projectRelease.id, row.id), eq(projectRelease.attemptId, row.attemptID)));
    }
    await notifyReleaseInvalidation(database.db, row.projectID);
  }

  async function cleanup(row: ReleaseRow) {
    const releaseGrants = await database.db
      .select({ id: projectReleaseGrant.id })
      .from(projectReleaseGrant)
      .where(
        and(
          eq(projectReleaseGrant.projectId, row.projectID),
          eq(projectReleaseGrant.releaseId, row.id),
        ),
      );
    await runBounded(releaseGrants, 6, async (g) => {
      await revoke(row.projectID, g.id);
    });
    const { runtimeAttemptID, runnerID } = row;
    await teardownEphemeralRunnerResources({
      stopRuntime: runtimeAttemptID ? () => runtime.stop(runtimeAttemptID) : undefined,
      revokeRunner: runnerID
        ? async () => forge.deleteRunner((await project(row.projectID)).repository, runnerID)
        : undefined,
    });
    await patchRelease(row, { attemptCompletedAt: new Date(), runnerToken: null });
  }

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
    if ((await forge.getOptionalFile(repo, publicationWorkflow, sha)) === null)
      throw new Error("Add .forgejo/workflows/kabiro-release.yml through a reviewed Change");
    return contract;
  }

  async function candidate(projectID: string) {
    const [row] = await database.client<{ sha: string }[]>`
      SELECT p.staging_preview->>'revision' AS sha FROM kabiro.project p
      JOIN kabiro.runtime_attempt a ON a.id=(p.staging_preview->>'runtimeAttemptId')::uuid AND a.state='ready'
      WHERE p.id=${projectID} AND p.staging_preview IS NOT NULL
        AND EXISTS(SELECT 1 FROM kabiro.change c WHERE c.project_id=${projectID}
          AND c.staging_promotion->>'commitSha'=p.staging_preview->>'revision' AND c.staging_promotion->>'state'='succeeded')`;
    return row?.sha ?? null;
  }

  async function advanceRun(repository: ForgeRepository, row: ReleaseRow) {
    const attemptState = row.runtimeAttemptID
      ? (
          await database.db
            .select({ state: runtimeAttempt.state })
            .from(runtimeAttempt)
            .where(eq(runtimeAttempt.id, row.runtimeAttemptID))
        )[0]?.state
      : null;
    if (!row.jobHandle && (!attemptState || !["failed", "stopped"].includes(attemptState))) {
      const jobs = await publication.jobs(repository, `kabiro-release-${row.attemptID}`);
      if (!jobs.length) return patchRelease(row, {}, { state: "running" });
      if (jobs.length !== 1 || !jobs[0])
        throw new Error("Publication job identity is missing or ambiguous");
      row.jobHandle = jobs[0].handle;
      await patchRelease(row, { jobHandle: row.jobHandle });
    }
    await reconcileEphemeralJob({
      hasRuntimeAttempt: Boolean(row.runtimeAttemptID),
      runtimeState: attemptState,
      onRuntimeEnded: async () => {
        await patchRelease(
          row,
          {},
          {
            state: "failed",
            failure:
              "Publication Sandbox ended. Existing artifacts are retained; use a new version for another build.",
          },
        );
        await cleanup(row);
      },
      hasRunner: Boolean(row.runnerUUID),
      registerRunner: async () => {
        const runner = await registerEphemeralForgeRunner({
          forge,
          repository,
          name: `kabiro-release-${row.attemptID}`,
          persist: async (reg) => {
            await patchRelease(row, {
              runnerId: reg.id,
              runnerUuid: reg.uuid,
              runnerToken: reg.token,
            });
            return true;
          },
        });
        if (runner) Object.assign(row, { runnerID: runner.id, runnerUUID: runner.uuid });
        return Boolean(runner);
      },
      startRuntime: async () => {
        await patchRelease(row, {}, { state: "running" });
        await runtime.startPublication(row.attemptID, row.createdBy);
      },
    });
  }

  async function verifyArtifacts(row: ReleaseRow) {
    if (!row.contract || row.artifacts.length) return;
    const [grant] = await database.db
      .select({ id: projectReleaseGrant.id })
      .from(projectReleaseGrant)
      .where(
        and(
          eq(projectReleaseGrant.projectId, row.projectID),
          eq(projectReleaseGrant.releaseId, row.id),
          eq(projectReleaseGrant.scope, "publish"),
        ),
      )
      .limit(1);
    const cred = grant
      ? await secrets.read(`release-publish/${row.projectID}/${grant.id}`)
      : undefined;
    if (!cred?.token) throw new Error("Publication credential receipt is unavailable");
    const owner = releasePackageOwner(row.projectID);
    const token = cred.token;
    const targets = [
      ...row.contract.images.map((n) => ["image", n] as const),
      ...(row.contract.chart ? [["chart", row.contract.chart] as const] : []),
    ];
    const artifacts: ReleaseArtifact[] = [
      ...(await Promise.all(
        targets.map(async ([kind, name]) => {
          const obs = await publication.manifest(owner, name, row.version, cred.username, token);
          if ((kind === "chart") !== obs.helm)
            throw new Error("Artifact type differs from the release contract");
          return releaseArtifact.parse({ kind, name, digest: obs.digest });
        }),
      )),
      ...(await Promise.all(
        row.contract.files.map(async (f) =>
          releaseArtifact.parse({
            kind: "file",
            ...f,
            digest: await publication.genericFile(
              owner,
              f.name,
              row.version,
              f.filename,
              cred.username,
              token,
            ),
          }),
        ),
      )),
    ];
    await database.db
      .update(projectRelease)
      .set({ artifacts })
      .where(eq(projectRelease.id, row.id));
    await notifyReleaseInvalidation(database.db, row.projectID);
    row.artifacts = artifacts;
  }

  async function reconcileContract(repository: ForgeRepository, row: ReleaseRow) {
    if (!row.runID) {
      await publication.protectReleaseTags(repository);
      await patchRelease(row, {}, { state: "dispatching" });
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
      await patchRelease(row, { runId: row.runID });
    }
    const observed = await publication.run(repository, row.runID);
    if (!observed) throw new Error("Publication run is unavailable");
    const [updatedRun] = await database.client<{ id: string }[]>`
      UPDATE kabiro.project_release SET run_id=${observed.id}, run_url=${observed.html_url}
      WHERE id=${row.id} AND (run_id IS DISTINCT FROM ${observed.id} OR run_url IS DISTINCT FROM ${observed.html_url}) RETURNING id`;
    if (updatedRun) await notifyReleaseInvalidation(database.db, row.projectID);
    if (["failure", "cancelled", "skipped"].includes(observed.status)) {
      await patchRelease(
        row,
        {},
        {
          state: "failed",
          failure: "Publication workflow did not succeed. Inspect the native Forgejo run.",
        },
      );
      await cleanup(row);
      return false;
    }
    if (observed.status !== "success") {
      await advanceRun(repository, row);
      return false;
    }
    await patchRelease(row, {}, { state: "checking" });
    await verifyArtifacts(row);
    return true;
  }

  async function publishTag(repository: ForgeRepository, row: ReleaseRow) {
    await patchRelease(row, {}, { state: "publishing" });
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
    const now = new Date();
    await database.db
      .update(projectRelease)
      .set({
        state: "published",
        releaseUrl: url,
        publishedAt: now,
        failure: null,
        attemptState: query`CASE WHEN ${projectRelease.attemptId} = ${row.attemptID} THEN 'published' ELSE ${projectRelease.attemptState} END`,
        attemptUpdatedAt: query`CASE WHEN ${projectRelease.attemptId} = ${row.attemptID} THEN ${now} ELSE ${projectRelease.attemptUpdatedAt} END`,
      })
      .where(and(eq(projectRelease.id, row.id), eq(projectRelease.state, "publishing")));
    await notifyReleaseInvalidation(database.db, row.projectID);
    row.state = "published";
    await cleanup(row);
  }

  async function failReconcile(row: ReleaseRow, cause: unknown) {
    if (row.state === "published") return;
    if (cause instanceof CommandError && ["forbidden", "not-found"].includes(cause.code)) {
      await patchRelease(row, {}, { state: "failed", failure: "Publication authority ended" });
      return cleanup(row);
    }
    const failure =
      cause instanceof Error && cause.message
        ? cause.message.slice(0, 1_000)
        : "Publication needs reconciliation.";
    await database.db
      .update(projectRelease)
      .set({ failure })
      .where(and(eq(projectRelease.id, row.id), query`${projectRelease.state} <> 'published'`));
    await notifyReleaseInvalidation(database.db, row.projectID);
  }

  const reconcileOne = (id: string) =>
    lock(id, async (db) => {
      const row = await record(id);
      if (!row) return;
      if (row.ended || ["published", "failed"].includes(row.state)) return cleanup(row);
      try {
        await authorize(db, row.createdBy, row.projectID);
        const { repository } = await project(row.projectID);
        if (row.contract && !(await reconcileContract(repository, row))) return;
        await publishTag(repository, row);
      } catch (cause) {
        await failReconcile(row, cause);
      }
    });

  async function insertRelease(
    id: string,
    userID: string,
    projectID: string,
    cmd: z.output<typeof publishRelease>,
    contract: z.output<typeof releaseContract> | null,
  ) {
    try {
      await database.db.transaction(async (tx) => {
        await projectDevelopmentAuthorityIn(tx, userID, projectID);
        await tx.insert(projectRelease).values({
          id,
          projectId: projectID,
          commandId: cmd.commandID,
          version: cmd.version,
          commitSha: cmd.commitSHA,
          contract,
          notes: cmd.notes,
          createdBy: userID,
          attemptId: id,
          attemptState: "pending",
          attemptUpdatedAt: new Date(),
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
  }

  return {
    async view(userID: string, projectID: string) {
      const projectAccess = await projectAccessIn(database.db, userID, projectID);
      const canManageAccess = projectAccess.develop && projectAccess.manage;
      const [ctx, sha, releases, grantRows, [lastPublished]] = await Promise.all([
        project(projectID),
        candidate(projectID),
        database.db
          .select()
          .from(projectRelease)
          .where(eq(projectRelease.projectId, projectID))
          .orderBy(desc(projectRelease.createdAt))
          .limit(100),
        canManageAccess ? readProjectReleaseGrants(database.db, projectID) : Promise.resolve([]),
        database.db
          .select({ version: projectRelease.version })
          .from(projectRelease)
          .where(
            and(eq(projectRelease.projectId, projectID), eq(projectRelease.state, "published")),
          )
          .orderBy(desc(projectRelease.publishedAt), desc(projectRelease.id))
          .limit(1),
      ]);
      let contract: z.output<typeof releaseContract> | null = null;
      let configurationError: string | null = null;
      if (sha) {
        try {
          contract = await configuration(ctx.repository, sha);
        } catch (cause) {
          configurationError =
            cause instanceof CommandError && cause.code === "unavailable"
              ? cause.message
              : "Release configuration is invalid. Check .kabiro/release.json and the release workflow.";
        }
      }
      const lastVersion = lastPublished?.version ?? null;
      return {
        canPublish: projectAccess.develop,
        canManageAccess,
        configured: publication.configuredAccess && secrets.configured,
        candidateSHA: sha,
        lastVersion,
        suggestions: versionSuggestions(lastVersion),
        repositoryURL: `${new URL(options.publicURL).origin}/${ctx.repository.owner}/${ctx.repository.name}.git`,
        registryURL: new URL("/", options.publicURL).origin,
        packageOwner: releasePackageOwner(projectID),
        contract,
        configurationError,
        releases: releases.map((r) => ({
          id: r.id,
          version: r.version,
          commitSHA: r.commitSha,
          state: r.state,
          notes: r.notes,
          createdAt: r.createdAt.toISOString(),
          publishedAt: r.publishedAt?.toISOString() ?? null,
          endedAt: r.endedAt?.toISOString() ?? null,
          runURL: r.runUrl,
          releaseURL: r.releaseUrl,
          failure: r.failure,
          artifacts: z.array(releaseArtifact).parse(r.artifacts),
        })),
        access: canManageAccess
          ? grantRows
              .filter((g): g is typeof g & { scope: "git" | "packages" } => g.scope !== "publish")
              .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
              .map(({ id, name, scope, createdAt, username }) => ({
                id,
                name,
                scope,
                createdAt,
                username,
              }))
          : [],
      } satisfies ReleaseSettingsView;
    },
    publish(userID: string, projectID: string, input: z.input<typeof publishRelease>) {
      const cmd = publishRelease.parse(input);
      return grants.runProjectLock(projectID, async () => {
        await authorize(database.db, userID, projectID);
        const [prev] = await database.db
          .select()
          .from(projectRelease)
          .where(eq(projectRelease.commandId, cmd.commandID));
        if (prev) {
          if (
            prev.projectId !== projectID ||
            prev.createdBy !== userID ||
            prev.commitSha !== cmd.commitSHA ||
            prev.version !== cmd.version ||
            prev.notes !== cmd.notes
          )
            throw new CommandError("conflict", "Release command identity was already used");
          return { id: prev.id };
        }
        const ctx = await project(projectID);
        const head =
          typeof forge.getDefaultBranchCached === "function"
            ? await forge
                .getDefaultBranchCached(ctx.repository)
                .then((c) =>
                  c.headSha === cmd.commitSHA ? c : forge.getDefaultBranch(ctx.repository),
                )
            : await forge.getDefaultBranch(ctx.repository);
        if ((await candidate(projectID)) !== cmd.commitSHA || head.headSha !== cmd.commitSHA)
          throw new CommandError(
            "conflict",
            "The selected commit is no longer the current delivered, healthy Staging revision",
          );
        const contract = await configuration(ctx.repository, cmd.commitSHA);
        if (contract && (!secrets.configured || !publication.configuredAccess))
          throw new CommandError("unavailable", "Publication credentials are not configured");
        const id = crypto.randomUUID();
        await insertRelease(id, userID, projectID, cmd, contract);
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
    end: (userID: string, projectID: string, id: string) =>
      lock(id, async (db) => {
        await authorize(db, userID, projectID);
        const row = await record(id);
        if (!row || row.projectID !== projectID)
          throw new CommandError("not-found", "Release not found");
        if (row.state === "published")
          throw new CommandError("conflict", "A published release cannot be withdrawn");
        await db.execute(query`
          UPDATE kabiro.project_release SET ended_at=COALESCE(ended_at, now()),
            failure='Publication ended by a human. Previously published content has not been rolled back.'
          WHERE id=${id} AND state<>'published'`);
        await notifyReleaseInvalidation(db, projectID);
        await cleanup(row);
      }),
    createAccess: grants.createAccess,
    rotateAccess: grants.rotateAccess,
    revokeAccess: grants.revokeAccess,
    async credentials(request: Request, attemptID: string) {
      const supplied = request.headers.get("authorization")?.replace(/^Bearer /, "") ?? null;
      if (
        request.method !== "POST" ||
        !timingSafeEqualString(supplied, runtimePublicationToken(options.signingKey, attemptID)) ||
        !z.uuid().safeParse(attemptID).success
      )
        return new Response(null, { status: 403 });
      const [link] = await database.db
        .select({ releaseID: projectRelease.id })
        .from(projectRelease)
        .where(
          and(
            isNotNull(projectRelease.attemptId),
            or(eq(projectRelease.id, attemptID), eq(projectRelease.attemptId, attemptID)),
          ),
        );
      if (!link) return new Response(null, { status: 403 });
      return lock(link.releaseID, async (db) => {
        const row = await record(link.releaseID);
        if (
          !row ||
          row.attemptID !== attemptID ||
          !row.runID ||
          !row.jobHandle ||
          row.state !== "running" ||
          row.ended ||
          !row.runtimeAttemptID ||
          !row.contract
        )
          return new Response(null, { status: 409 });
        await authorize(db, row.createdBy, row.projectID);
        const [rt] = await db.execute<{ id: string }>(query`
          SELECT id FROM kabiro.runtime_attempt WHERE id=${row.runtimeAttemptID} AND state IN ('starting','ready') AND isolated_kind='publication'`);
        if (!rt) return new Response(null, { status: 403 });
        const { repositoryURL, repository } = await project(row.projectID);
        const [existing] = await db
          .select({
            id: projectReleaseGrant.id,
            username: projectReleaseGrant.username,
            secretKey: projectReleaseGrant.secretKey,
            createdAt: projectReleaseGrant.createdAt,
          })
          .from(projectReleaseGrant)
          .where(
            and(
              eq(projectReleaseGrant.projectId, row.projectID),
              eq(projectReleaseGrant.releaseId, row.id),
              eq(projectReleaseGrant.scope, "publish"),
            ),
          )
          .limit(1);
        const grantID = existing?.id ?? crypto.randomUUID();
        const username = existing?.username ?? `fr-${grantID.replaceAll("-", "")}`;
        const secretKey = existing?.secretKey ?? `release-access/${row.projectID}/${grantID}`;
        let cred = await secrets.read(`release-publish/${row.projectID}/${grantID}`);
        try {
          if (!cred?.token) {
            const account = await grants.provisionMachine(
              row.projectID,
              repositoryURL,
              username,
              secretKey,
              "publish",
            );
            const token = await publication.issueToken(
              repository,
              account.username,
              account.password,
              "publish",
              grantID,
            );
            cred = { username: account.username, password: account.password, token: token.sha1 };
            await secrets.create(`release-publish/${row.projectID}/${grantID}`, cred);
          }
          await grants.saveActiveGrant(row.projectID, {
            id: grantID,
            name: `Release ${row.version}`,
            scope: "publish",
            username,
            secretKey,
            releaseId: row.id,
            ...(existing?.createdAt ? { createdAt: existing.createdAt.toISOString() } : {}),
          });
        } catch (cause) {
          if (!existing) {
            await publication
              .revokeMachine(repository, releasePackageOwner(row.projectID), username)
              .catch(reportFailure("Publish credential rollback failed"));
          }
          throw cause;
        }
        return Response.json(
          {
            username: cred.username,
            token: cred.token,
            packageOwner: releasePackageOwner(row.projectID),
          },
          { headers: { "cache-control": "no-store" } },
        );
      });
    },
    async recover(): Promise<boolean> {
      const rows = await database.db
        .select({ id: projectRelease.id })
        .from(projectRelease)
        .where(
          or(
            and(
              notInArray(projectRelease.state, ["published", "failed"]),
              isNull(projectRelease.endedAt),
            ),
            and(isNotNull(projectRelease.attemptId), isNull(projectRelease.attemptCompletedAt)),
          ),
        );
      let reconciled = 0;
      await runBounded(rows, 6, async (row) => {
        await reconcileOne(row.id)
          .then(() => {
            reconciled += 1;
          })
          .catch(reportFailure("Release reconciliation"));
      });
      return reconciled > 0;
    },
  };
}
