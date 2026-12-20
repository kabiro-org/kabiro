import { and, desc, eq, isNull, ne, notInArray, or, sql as query } from "drizzle-orm";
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
import { createWorkWatch, runBounded } from "../../shared/run-bounded";
import { reconcileEphemeralJob, teardownEphemeralRunnerResources } from "../delivery/api";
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
type ReleaseRow = Omit<typeof projectRelease.$inferSelect, "contract" | "artifacts"> & {
  contract: z.output<typeof releaseContract> | null;
  artifacts: ReleaseArtifact[];
};

const projectReleaseColumns = {
  id: projectRelease.id,
  projectId: projectRelease.projectId,
  commandId: projectRelease.commandId,
  version: projectRelease.version,
  commitSha: projectRelease.commitSha,
  contract: projectRelease.contract,
  notes: projectRelease.notes,
  state: projectRelease.state,
  createdBy: projectRelease.createdBy,
  createdAt: projectRelease.createdAt,
  publishedAt: projectRelease.publishedAt,
  endedAt: projectRelease.endedAt,
  runId: projectRelease.runId,
  runUrl: projectRelease.runUrl,
  releaseUrl: projectRelease.releaseUrl,
  artifacts: projectRelease.artifacts,
  runnerId: projectRelease.runnerId,
  runnerUuid: projectRelease.runnerUuid,
  runnerToken: projectRelease.runnerToken,
  jobHandle: projectRelease.jobHandle,
  runtimeAttemptId: projectRelease.runtimeAttemptId,
  attemptCompletedAt: projectRelease.attemptCompletedAt,
  failure: projectRelease.failure,
} as const;

export function createReleaseController(options: ReleaseControllerOptions) {
  const { database, forge, publication, runtime, secrets } = options;
  const grants = createReleaseAccessGrants(options);
  const { authorize, lock, project, revoke } = grants;

  async function record(id: string): Promise<ReleaseRow | undefined> {
    const [row] = await database.db
      .select(projectReleaseColumns)
      .from(projectRelease)
      .where(eq(projectRelease.id, id));
    return row
      ? {
          ...row,
          contract: row.contract as z.output<typeof releaseContract> | null,
          artifacts: row.artifacts as ReleaseArtifact[],
        }
      : undefined;
  }

  async function patchRelease(
    row: Pick<ReleaseRow, "id" | "projectId">,
    attemptPatch: AttemptPatch,
    next?: { state: ReleaseState; failure?: string | null },
  ) {
    await database.db
      .update(projectRelease)
      .set(next ? { state: next.state, failure: next.failure ?? null } : attemptPatch)
      .where(
        next
          ? and(eq(projectRelease.id, row.id), ne(projectRelease.state, "published"))
          : eq(projectRelease.id, row.id),
      );
    await notifyReleaseInvalidation(database.db, row.projectId);
  }

  async function cleanup(row: ReleaseRow) {
    const releaseGrants = await database.db
      .select({ id: projectReleaseGrant.id })
      .from(projectReleaseGrant)
      .where(
        and(
          eq(projectReleaseGrant.projectId, row.projectId),
          eq(projectReleaseGrant.releaseId, row.id),
        ),
      );
    await runBounded(releaseGrants, 6, async (g) => {
      await revoke(row.projectId, g.id);
    });
    await teardownEphemeralRunnerResources({
      stopRuntime: row.runtimeAttemptId
        ? () => runtime.stop(row.runtimeAttemptId as string)
        : undefined,
      revokeRunner: row.runnerId
        ? async () =>
            forge.deleteRunner((await project(row.projectId)).repository, row.runnerId as number)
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

  const candidate = async (projectID: string) =>
    (
      await database.client<{ sha: string }[]>`
        SELECT a.revision AS sha FROM kabiro.project p
        JOIN kabiro.runtime_attempt a ON a.id=p.staging_attempt_id AND a.state='ready'
        WHERE p.id=${projectID}
          AND EXISTS(SELECT 1 FROM kabiro.change c WHERE c.project_id=${projectID}
            AND c.staging_promotion->>'commitSha'=a.revision AND c.staging_promotion->>'state'='succeeded')`
    )[0]?.sha ?? null;

  async function advanceRun(repository: ForgeRepository, row: ReleaseRow) {
    const attemptState = row.runtimeAttemptId
      ? (
          await database.db
            .select({ state: runtimeAttempt.state })
            .from(runtimeAttempt)
            .where(eq(runtimeAttempt.id, row.runtimeAttemptId))
        )[0]?.state
      : null;
    if (!row.jobHandle && (!attemptState || !["failed", "stopped"].includes(attemptState))) {
      const jobs = await publication.jobs(repository, `kabiro-release-${row.id}`);
      if (!jobs.length) return patchRelease(row, {}, { state: "running" });
      if (jobs.length !== 1 || !jobs[0])
        throw new Error("Publication job identity is missing or ambiguous");
      row.jobHandle = jobs[0].handle;
      await patchRelease(row, { jobHandle: row.jobHandle });
    }
    await reconcileEphemeralJob({
      hasRuntimeAttempt: Boolean(row.runtimeAttemptId),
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
      hasRunner: Boolean(row.runnerUuid),
      runner: {
        forge,
        repository,
        name: `kabiro-release-${row.id}`,
        persist: async (reg) => {
          await patchRelease(row, {
            runnerId: reg.id,
            runnerUuid: reg.uuid,
            runnerToken: reg.token,
          });
          return true;
        },
        onRegistered: (reg) => {
          Object.assign(row, { runnerId: reg.id, runnerUuid: reg.uuid });
        },
      },
      startRuntime: async () => {
        await patchRelease(row, {}, { state: "running" });
        await runtime.startPublication(row.id, row.createdBy);
      },
    });
  }

  async function verifyArtifacts(row: ReleaseRow) {
    if (!row.contract || row.artifacts.length) return;
    const cred = await secrets.read(`release-publish/${row.projectId}/${row.id}`);
    if (!cred?.token) throw new Error("Publication credential receipt is unavailable");
    const owner = releasePackageOwner(row.projectId);
    const token = cred.token;
    const targets = [
      ...row.contract.images.map((n) => ["image", n] as const),
      ...(row.contract.chart ? [["chart", row.contract.chart] as const] : []),
    ];
    const imageArtifacts = new Array<ReleaseArtifact>(targets.length);
    await runBounded(targets, 4, async ([kind, name], idx) => {
      const obs = await publication.manifest(owner, name, row.version, cred.username, token);
      if ((kind === "chart") !== obs.helm)
        throw new Error("Artifact type differs from the release contract");
      imageArtifacts[idx] = releaseArtifact.parse({ kind, name, digest: obs.digest });
    });
    const fileArtifacts = new Array<ReleaseArtifact>(row.contract.files.length);
    await runBounded(row.contract.files, 4, async (f, idx) => {
      fileArtifacts[idx] = releaseArtifact.parse({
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
      });
    });
    const artifacts: ReleaseArtifact[] = [...imageArtifacts, ...fileArtifacts];
    await database.db
      .update(projectRelease)
      .set({ artifacts })
      .where(eq(projectRelease.id, row.id));
    await notifyReleaseInvalidation(database.db, row.projectId);
    row.artifacts = artifacts;
  }

  async function reconcileContract(repository: ForgeRepository, row: ReleaseRow) {
    if (!row.runId) {
      await publication.protectReleaseTags(repository);
      await patchRelease(row, {}, { state: "dispatching" });
      const admitted = await publication.dispatch(
        repository,
        row.commitSha,
        row.id,
        row.version,
        releasePackageOwner(row.projectId),
      );
      if (admitted.jobs.length !== 1)
        throw new Error("Publication run must contain exactly one job");
      row.runId = admitted.id;
      await patchRelease(row, { runId: row.runId });
    }
    const observed = await publication.run(repository, row.runId);
    if (!observed) throw new Error("Publication run is unavailable");
    const [updatedRun] = await database.client<{ id: string }[]>`
      UPDATE kabiro.project_release SET run_id=${observed.id}, run_url=${observed.html_url}
      WHERE id=${row.id} AND (run_id IS DISTINCT FROM ${observed.id} OR run_url IS DISTINCT FROM ${observed.html_url}) RETURNING id`;
    if (updatedRun) await notifyReleaseInvalidation(database.db, row.projectId);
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
      return "terminal" as const;
    }
    if (observed.status !== "success") {
      await advanceRun(repository, row);
      return row.state === "failed" ? ("terminal" as const) : ("pending" as const);
    }
    await patchRelease(row, {}, { state: "checking" });
    await verifyArtifacts(row);
    return "ready" as const;
  }

  async function publishTag(repository: ForgeRepository, row: ReleaseRow) {
    await patchRelease(row, {}, { state: "publishing" });
    const receipt = row.artifacts.map((a) =>
      a.kind === "file"
        ? `- ${a.name}/${a.filename}: \`${a.digest}\``
        : `- ${releasePackageOwner(row.projectId)}/${a.name}@${a.digest}`,
    );
    const url = await publication.ensureRelease(
      repository,
      row.version,
      row.commitSha,
      `${row.notes}\n\nSource: \`${row.commitSha}\`${receipt.length ? `\n\nArtifacts:\n${receipt.join("\n")}` : ""}\n\n<!-- kabiro-release:${row.id} -->`,
    );
    await database.db
      .update(projectRelease)
      .set({ state: "published", releaseUrl: url, publishedAt: new Date(), failure: null })
      .where(and(eq(projectRelease.id, row.id), eq(projectRelease.state, "publishing")));
    await notifyReleaseInvalidation(database.db, row.projectId);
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
      .where(and(eq(projectRelease.id, row.id), ne(projectRelease.state, "published")));
    await notifyReleaseInvalidation(database.db, row.projectId);
  }

  const watch = createWorkWatch<string>(
    (id) => void reconcileOne(id).catch(reportFailure("Release reconciliation")),
    { baseRetryMs: 15_000 },
  );
  const isAuthRevocationError = (cause: unknown) =>
    cause instanceof CommandError && ["forbidden", "not-found"].includes(cause.code);

  async function cleanupTerminalRelease(id: string, row: ReleaseRow) {
    try {
      await cleanup(row);
      watch.reset(id);
    } catch {
      watch.retry(id);
    }
  }

  const reconcileOne = (id: string) => {
    watch.clear(id);
    return lock(id, async (db) => {
      const row = await record(id);
      if (!row) return;
      if (row.endedAt !== null || ["published", "failed"].includes(row.state))
        return cleanupTerminalRelease(id, row);
      try {
        await authorize(db, row.createdBy, row.projectId);
        const { repository } = await project(row.projectId);
        if (row.contract) {
          const outcome = await reconcileContract(repository, row);
          watch.reset(id);
          if (outcome === "pending") return watch.schedule(id, 10_000);
          if (outcome === "terminal") return;
        }
        await publishTag(repository, row);
        watch.reset(id);
      } catch (cause) {
        await failReconcile(row, cause);
        if (!isAuthRevocationError(cause)) watch.retry(id);
      }
    });
  };

  return {
    async view(userID: string, projectID: string) {
      const projectAccess = await projectAccessIn(database.db, userID, projectID);
      const canManageAccess = projectAccess.develop && projectAccess.manage;
      const [ctx, sha, releases, grantRows, [lastPublished]] = await Promise.all([
        project(projectID),
        candidate(projectID),
        database.db
          .select({
            id: projectRelease.id,
            version: projectRelease.version,
            commitSha: projectRelease.commitSha,
            state: projectRelease.state,
            notes: projectRelease.notes,
            createdAt: projectRelease.createdAt,
            publishedAt: projectRelease.publishedAt,
            endedAt: projectRelease.endedAt,
            runUrl: projectRelease.runUrl,
            releaseUrl: projectRelease.releaseUrl,
            failure: projectRelease.failure,
            artifacts: projectRelease.artifacts,
          })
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
          .select({
            id: projectRelease.id,
            projectId: projectRelease.projectId,
            createdBy: projectRelease.createdBy,
            commitSha: projectRelease.commitSha,
            version: projectRelease.version,
            notes: projectRelease.notes,
          })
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
        await database.db
          .transaction(async (tx) => {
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
            });
            await notifyReleaseInvalidation(tx, projectID);
          })
          .catch((cause) => {
            if (isUniqueViolation(cause))
              throw new CommandError(
                "conflict",
                "This version exists or another publication still needs attention",
              );
            throw cause;
          });
        void reconcileOne(id).catch(reportFailure("Release reconciliation is unavailable"));
        return { id };
      });
    },
    async reconcile(userID: string, projectID: string, id: string) {
      await projectDevelopmentAuthorityIn(database.db, userID, projectID);
      const row = await record(id);
      if (!row || row.projectId !== projectID)
        throw new CommandError("not-found", "Release not found");
      await reconcileOne(id);
    },
    end: (userID: string, projectID: string, id: string) => {
      watch.reset(id);
      return lock(id, async (db) => {
        await authorize(db, userID, projectID);
        const row = await record(id);
        if (!row || row.projectId !== projectID)
          throw new CommandError("not-found", "Release not found");
        if (row.state === "published")
          throw new CommandError("conflict", "A published release cannot be withdrawn");
        await db.execute(query`
          UPDATE kabiro.project_release SET ended_at=COALESCE(ended_at, now()),
            failure='Publication ended by a human. Previously published content has not been rolled back.'
          WHERE id=${id} AND state<>'published'`);
        await notifyReleaseInvalidation(db, projectID);
        await cleanup(row);
      });
    },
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
        .where(eq(projectRelease.id, attemptID));
      if (!link) return new Response(null, { status: 403 });
      return lock(link.releaseID, async (db) => {
        const row = await record(link.releaseID);
        if (
          !row?.runId ||
          !row.jobHandle ||
          row.state !== "running" ||
          row.endedAt !== null ||
          !row.runtimeAttemptId ||
          !row.contract
        )
          return new Response(null, { status: 409 });
        await authorize(db, row.createdBy, row.projectId);
        const [rt] = await db.execute<{ id: string }>(query`
          SELECT id FROM kabiro.runtime_attempt WHERE id=${row.runtimeAttemptId} AND state IN ('starting','ready') AND isolated_kind='publication'`);
        if (!rt) return new Response(null, { status: 403 });
        const [{ repository }, [existing]] = await Promise.all([
          project(row.projectId),
          db
            .select({
              id: projectReleaseGrant.id,
              username: projectReleaseGrant.username,
              createdAt: projectReleaseGrant.createdAt,
            })
            .from(projectReleaseGrant)
            .where(
              and(
                eq(projectReleaseGrant.projectId, row.projectId),
                eq(projectReleaseGrant.releaseId, row.id),
                eq(projectReleaseGrant.scope, "publish"),
              ),
            )
            .limit(1),
        ]);
        const grantID = existing?.id ?? crypto.randomUUID();
        const cred = await grants.provisionMachineGrant({
          projectID: row.projectId,
          repo: repository,
          grantID,
          name: `Release ${row.version}`,
          scope: "publish",
          username: existing?.username ?? `fr-${grantID.replaceAll("-", "")}`,
          secretKey: `release-publish/${row.projectId}/${row.id}`,
          releaseId: row.id,
          createdAt: existing?.createdAt.toISOString(),
          persistToken: true,
          rollbackOnError: !existing,
        });
        return Response.json(
          { ...cred, packageOwner: releasePackageOwner(row.projectId) },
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
            isNull(projectRelease.attemptCompletedAt),
          ),
        );
      let reconciled = 0;
      await runBounded(rows, 6, (row) =>
        reconcileOne(row.id)
          .then(() => {
            reconciled += 1;
          })
          .catch(reportFailure("Release reconciliation")),
      );
      return reconciled > 0;
    },
    close: watch.close,
  };
}
