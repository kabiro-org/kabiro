import {
  and,
  asc,
  desc,
  eq,
  getTableColumns,
  gt,
  inArray,
  isNotNull,
  isNull,
  lte,
  ne,
  or,
  sql as query,
} from "drizzle-orm";
import { z } from "zod";
import { type createDatabase, type DbExecutor, isUniqueViolation } from "#db/client";
import { notifyInvalidation } from "#db/invalidation";
import { project as P, projectRelease as R, ticket as T, workspace as W } from "#db/schema";
import {
  publishRelease,
  type ReleaseArtifact,
  type ReleaseSettingsView,
  releaseArtifact,
  type releaseContract,
  releasePackageOwner,
  versionSuggestions,
} from "#domain/project";
import type { DeliveryRecord, ProvenanceBundle } from "#domain/provenance";
import { runtimePublicationToken } from "#domain/runtime";
import { parseSystemContract, SYSTEM_CONTRACT_PATH } from "#domain/system-contract";
import type { ForgeRepository } from "#forge/contracts";
import type { createForgejoClient } from "#forge/forge";
import type { createForgejoReleases } from "#forge/releases";
import { forgeRepositoryFromURL } from "#forge/repository";
import { timingSafeEqualString } from "../../agents/active-runs";
import { projectAccessIn } from "../../platform/access/authority";
import { createTypedOpenBaoStore, type OpenBaoOptions } from "../../platform/secrets/openbao";
import { reportFailure } from "../../platform/server/failure-log";
import { CommandError } from "../../shared/command-error";
import { runBounded } from "../../shared/run-bounded";
import { createKeyedQueue } from "../../shared/singleflight";
import { reconstructDeliveryRecordsBatchIn } from "../delivery/provenance";
import {
  createActionsReconciler,
  reconcileEphemeralJob,
  teardownEphemeralRunnerResources,
} from "../delivery/verification";
import { readWorkspaceCompute } from "../runtime/actor-lifecycle";

export type ReleaseCredential = { username: string; password: string; token?: string | undefined };
export type ReleaseSecrets = {
  configured: boolean;
  read(key: string): Promise<ReleaseCredential | undefined>;
  create(key: string, value: ReleaseCredential): Promise<void>;
};
type ReleaseControllerOptions = {
  database: ReturnType<typeof createDatabase>;
  secrets: ReleaseSecrets;
  signingKey: string;
  runtime: {
    get?(id: string): Promise<{ state: string } | null | undefined>;
    startPublication(id: string, userID: string): Promise<unknown>;
    stop(id: string): Promise<unknown>;
  };
  forge: ReturnType<typeof createForgejoClient>;
  publication: ReturnType<typeof createForgejoReleases>;
  publicURL: string;
};

export const createReleaseSecrets = (options?: OpenBaoOptions): ReleaseSecrets =>
  createTypedOpenBaoStore<ReleaseCredential>(undefined, options);
export const publicationWorkflow = ".forgejo/workflows/kabiro-release.yml";

const { provenanceBundle: _provenanceBundleCol, ...releaseColumnsWithoutBundle } =
  getTableColumns(R);

type ReleaseRow = Omit<typeof R.$inferSelect, "contract" | "artifacts" | "provenanceBundle"> & {
  contract: z.output<typeof releaseContract> | null;
  artifacts: ReleaseArtifact[];
  actorName: string | null;
  actorState: string | null;
};

const locks = createKeyedQueue();
const machineUser = (id: string) => `fr-${id.replaceAll("-", "")}`;
const repoOf = (url: string) =>
  forgeRepositoryFromURL(
    url,
    () =>
      new CommandError("conflict", "Project does not identify the configured Forgejo repository"),
  );
const notify = (db: DbExecutor, projectId: string, system = true) =>
  notifyInvalidation(
    db,
    system
      ? [
          { projectId, scope: "system" },
          { projectId, scope: "releases" },
        ]
      : { projectId, scope: "releases" },
  );

function releaseBody(row: ReleaseRow, deliveryCount?: number) {
  const owner = releasePackageOwner(row.projectId);
  const receipt = row.artifacts.length
    ? row.artifacts.map((a) =>
        a.kind === "file"
          ? `- ${a.name}/${a.filename}: \`${a.digest}\``
          : `- ${owner}/${a.name}@${a.digest}`,
      )
    : row.contract
      ? [
          ...row.contract.images.map((n) => `- ${owner}/${n}:${row.version}`),
          ...(row.contract.chart ? [`- ${owner}/${row.contract.chart}:${row.version}`] : []),
          ...row.contract.files.map((f) => `- ${f.name}/${f.filename}`),
        ]
      : [];
  const list = receipt.length ? `\n\nArtifacts:\n${receipt.join("\n")}` : "";
  const provenanceLine =
    deliveryCount !== undefined ? `\nProvenance: ${deliveryCount} delivered change(s)` : "";
  return `${row.notes}\n\nSource: \`${row.commitSha}\`${provenanceLine}${list}\n\n<!-- kabiro-release:${row.id} -->`;
}

export function createReleaseController(options: ReleaseControllerOptions) {
  const {
    database: { db },
    forge,
    publication,
    runtime,
    secrets,
  } = options;
  const hasAccess = () => secrets.configured && publication.configuredAccess;

  const project = async (projectID: string) => {
    const [row] = await db
      .select({
        slug: P.slug,
        name: P.name,
        repositoryURL: P.repositoryUrl,
        branch: P.defaultBranch,
      })
      .from(P)
      .where(eq(P.id, projectID));
    if (!row) throw new CommandError("not-found", "Project not found");
    return { ...row, repository: repoOf(row.repositoryURL) };
  };

  async function fallbackReleaseRangeFilter(
    projectId: string,
    releaseCreatedAt: Date,
    prev:
      | { version: string; commitSha: string; createdAt: Date; publishedAt: Date | null }
      | undefined,
    endAnchor: { id: string; deliveredAt: Date | null } | undefined,
  ) {
    const startAnchor = prev
      ? (
          await db
            .select({ id: T.id, deliveredAt: T.deliveredAt })
            .from(T)
            .where(
              and(
                eq(T.projectId, projectId),
                eq(T.mergeSha, prev.commitSha),
                isNotNull(T.deliveredAt),
              ),
            )
            .limit(1)
        )[0]
      : undefined;
    const lowerBound = startAnchor?.deliveredAt
      ? or(
          gt(T.deliveredAt, startAnchor.deliveredAt),
          and(eq(T.deliveredAt, startAnchor.deliveredAt), query`${T.id} > ${startAnchor.id}`),
        )
      : prev
        ? gt(T.deliveredAt, prev.publishedAt ?? prev.createdAt)
        : undefined;
    const upperBound = endAnchor?.deliveredAt
      ? or(
          query`${T.deliveredAt} < ${endAnchor.deliveredAt}`,
          and(eq(T.deliveredAt, endAnchor.deliveredAt), query`${T.id} <= ${endAnchor.id}`),
        )
      : lte(T.deliveredAt, releaseCreatedAt);
    return and(
      eq(T.projectId, projectId),
      isNotNull(T.deliveredAt),
      isNotNull(T.mergeSha),
      lowerBound,
      upperBound,
    );
  }

  async function loadReleaseDeliveredRows(
    projectId: string,
    repositoryUrl: string,
    releaseCreatedAt: Date,
    commitSha: string,
    prev:
      | { version: string; commitSha: string; createdAt: Date; publishedAt: Date | null }
      | undefined,
    endAnchor: { id: string; deliveredAt: Date | null } | undefined,
  ) {
    if (prev && prev.commitSha === commitSha) return [];
    const rangeShas =
      prev && "commitRange" in forge && typeof forge.commitRange === "function"
        ? await forge
            .commitRange(forgeRepositoryFromURL(repositoryUrl), prev.commitSha, commitSha)
            .catch(() => null)
        : null;
    if (rangeShas !== null && rangeShas.length === 0) return [];
    const rangeFilter =
      rangeShas !== null
        ? and(eq(T.projectId, projectId), isNotNull(T.deliveredAt), inArray(T.mergeSha, rangeShas))
        : await fallbackReleaseRangeFilter(projectId, releaseCreatedAt, prev, endAnchor);
    return db
      .select({
        id: T.id,
        projectId: T.projectId,
        title: T.title,
        currentContent: T.currentContent,
        requirementApprovedAt: T.requirementApprovedAt,
        requirementApprovedBy: T.requirementApprovedBy,
        requirementDigest: T.requirementDigest,
        lastExecutionReceipt: T.lastExecutionReceipt,
        deliveryApproval: T.deliveryApproval,
        baseSha: T.baseSha,
        prNumber: T.prNumber,
        headSha: T.headSha,
        mergeSha: T.mergeSha,
        deliveredAt: T.deliveredAt,
        deliveryReceipt: T.deliveryReceipt,
      })
      .from(T)
      .where(rangeFilter)
      .orderBy(asc(T.deliveredAt), asc(T.id));
  }

  async function buildProvenanceBundle(
    row: Pick<
      ReleaseRow,
      | "id"
      | "projectId"
      | "version"
      | "commitSha"
      | "createdBy"
      | "createdAt"
      | "runUrl"
      | "artifacts"
    >,
    publishedAt: Date,
    releaseUrl: string | null,
  ): Promise<ProvenanceBundle> {
    const [proj, [endAnchor], [prev]] = await Promise.all([
      project(row.projectId),
      db
        .select({ id: T.id, deliveredAt: T.deliveredAt })
        .from(T)
        .where(
          and(
            eq(T.projectId, row.projectId),
            eq(T.mergeSha, row.commitSha),
            isNotNull(T.deliveredAt),
          ),
        )
        .limit(1),
      db
        .select({
          version: R.version,
          commitSha: R.commitSha,
          createdAt: R.createdAt,
          publishedAt: R.publishedAt,
        })
        .from(R)
        .where(
          and(
            eq(R.projectId, row.projectId),
            eq(R.state, "published"),
            ne(R.id, row.id),
            lte(R.createdAt, row.createdAt),
          ),
        )
        .orderBy(desc(R.createdAt), desc(R.id))
        .limit(1),
    ]);
    const deliveredRows = await loadReleaseDeliveredRows(
      row.projectId,
      proj.repositoryURL,
      row.createdAt,
      row.commitSha,
      prev,
      endAnchor,
    );

    const missingRows = deliveredRows.flatMap((tk) =>
      !tk.deliveryReceipt && tk.deliveredAt && tk.mergeSha
        ? [{ ...tk, deliveredAt: tk.deliveredAt, mergeSha: tk.mergeSha }]
        : [],
    );
    const reconstructed = await reconstructDeliveryRecordsBatchIn(db, missingRows);
    const deliveries: DeliveryRecord[] = [];
    for (const tk of deliveredRows) {
      const rec = tk.deliveryReceipt ?? reconstructed.get(tk.id);
      if (rec) deliveries.push(rec);
    }
    return {
      schemaVersion: "kabiro.provenance-bundle/v1",
      predicateType: "https://kabiro.dev/provenance/v1",
      generatedAt: publishedAt.toISOString(),
      project: {
        id: row.projectId,
        slug: proj.slug,
        name: proj.name,
        repositoryUrl: proj.repositoryURL,
      },
      release: {
        id: row.id,
        version: row.version,
        commitSha: row.commitSha,
        previousVersion: prev?.version ?? null,
        previousCommitSha: prev?.commitSha ?? null,
        publishedBy: row.createdBy,
        publishedAt: publishedAt.toISOString(),
        releaseUrl,
        runUrl: row.runUrl ?? null,
        artifacts: z.array(releaseArtifact).parse(row.artifacts),
      },
      deliveries,
    };
  }
  const authorize = async (exec: DbExecutor, userID: string, projectID: string) => {
    const caps = await projectAccessIn(exec, userID, projectID);
    if (!caps.develop) throw new CommandError("forbidden", "Developer access required");
  };
  const lock = <T>(id: string, fn: (exec: DbExecutor) => Promise<T>) =>
    locks.run(`release:${id}`, () => fn(db));
  const txConflict = (msg: string, fn: (tx: DbExecutor) => Promise<void>) =>
    db.transaction(fn).catch((cause) => {
      if (isUniqueViolation(cause)) throw new CommandError("conflict", msg);
      throw cause;
    });
  const record = (id: string) =>
    db
      .select({
        ...releaseColumnsWithoutBundle,
        actorName: W.actorName,
        actorState: query<string | null>`NULL`,
      })
      .from(R)
      .leftJoin(W, eq(W.id, R.id))
      .where(eq(R.id, id))
      .then(async ([r]) =>
        r
          ? ({
              ...r,
              actorState:
                (
                  await (options.runtime.get
                    ? options.runtime.get(r.id)
                    : readWorkspaceCompute(db, r.id))
                )?.state ?? "unknown",
            } as ReleaseRow)
          : undefined,
      );
  const patch = async (
    row: Pick<ReleaseRow, "id" | "projectId">,
    set: Partial<typeof R.$inferInsert>,
    guard?: "not-published" | "running" | "unregistered",
  ) => {
    const where = and(
      eq(R.id, row.id),
      guard === "not-published"
        ? ne(R.state, "published")
        : guard
          ? eq(R.state, "running")
          : undefined,
      guard === "unregistered" ? isNull(R.runnerUuid) : undefined,
    );
    const [updated] = await db.update(R).set(set).where(where).returning({ id: R.id });
    if (!updated) return false;
    await notify(db, row.projectId);
    return true;
  };

  async function provisionPublishCredentials(row: ReleaseRow) {
    const owner = releasePackageOwner(row.projectId);
    const secretKey = `release-publish/${row.projectId}/${row.id}`;
    const existing = await secrets.read(secretKey);
    if (!secrets.configured)
      throw new CommandError("unavailable", "Release credential store is unavailable");
    const username = existing?.username ?? row.publishUsername ?? machineUser(row.id);
    if (!(await patch(row, { publishUsername: username }, "running")))
      throw new CommandError("conflict", "Publication ended before credentials could be issued");
    if (existing?.token) return { username, token: existing.token };
    const password = existing?.password ?? crypto.randomUUID() + crypto.randomUUID();
    try {
      await publication.ensureMachine(username, password);
      await publication.packageGrant(owner, username);
      const { sha1: token } = await publication.issueToken(username, password, row.id);
      if (!(await patch(row, { publishUsername: username }, "running")))
        throw new CommandError("conflict", "Publication ended while credentials were issued");
      await secrets.create(secretKey, { username, password, token });
      return { username, token };
    } catch (cause) {
      if (!existing || (cause instanceof CommandError && cause.code === "conflict"))
        await publication
          .revokeMachine(owner, username)
          .catch(reportFailure("Release credential rollback failed"));
      throw cause;
    }
  }

  async function cleanup(row: ReleaseRow) {
    if (row.publishUsername) {
      await publication.revokeMachine(releasePackageOwner(row.projectId), row.publishUsername);
    }
    await teardownEphemeralRunnerResources({
      stopRuntime:
        row.actorName && row.actorState !== "stopped" ? () => runtime.stop(row.id) : undefined,
      revokeRunner: row.runnerId
        ? async () =>
            forge.deleteRunner((await project(row.projectId)).repository, row.runnerId as number)
        : undefined,
    });
    await patch(row, {
      endedAt: query`COALESCE(${R.endedAt}, now())` as unknown as Date,
      runnerToken: null,
      publishUsername: null,
    });
  }

  const fail = async (row: ReleaseRow, failure: string) => {
    if (!(await patch(row, { state: "failed", failure }, "not-published"))) return;
    row.state = "failed";
    await cleanup(row);
  };

  async function configuration(repo: ForgeRepository, sha: string) {
    const src = await forge.getOptionalFile(repo, SYSTEM_CONTRACT_PATH, sha);
    if (src === null) return null;
    const contract = parseSystemContract(src).release ?? null;
    if (!contract) return null;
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

  const candidate = (projectID: string) =>
    db
      .select({ sha: T.mergeSha })
      .from(T)
      .where(and(eq(T.projectId, projectID), isNotNull(T.deliveredAt), isNotNull(T.mergeSha)))
      .orderBy(desc(T.deliveredAt), desc(T.updatedAt))
      .limit(1)
      .then((rows) => rows[0]?.sha ?? null);

  async function advanceRunner(repository: ForgeRepository, row: ReleaseRow) {
    const name = `kabiro-release-${row.id}`;
    if (!row.jobHandle && !["failed", "stopped"].includes(row.actorState ?? "")) {
      const jobs = await publication.jobs(repository, name);
      if (!jobs.length) return;
      if (jobs.length !== 1 || !jobs[0])
        throw new Error("Publication job identity is missing or ambiguous");
      row.jobHandle = jobs[0].handle;
      if (!(await patch(row, { jobHandle: row.jobHandle }, "running"))) return;
    }
    await reconcileEphemeralJob({
      hasRuntimeAttempt: Boolean(row.actorName),
      runtimeState: row.actorState,
      onRuntimeEnded: () =>
        fail(
          row,
          "Publication Sandbox ended. Existing artifacts are retained; use a new version for another build.",
        ),
      hasRunner: Boolean(row.runnerUuid),
      runner: {
        forge,
        repository,
        name,
        persist: async (reg) => {
          return patch(
            row,
            { runnerId: reg.id, runnerUuid: reg.uuid, runnerToken: reg.token },
            "unregistered",
          );
        },
        onRegistered: (reg) => void Object.assign(row, { runnerId: reg.id, runnerUuid: reg.uuid }),
      },
      startRuntime: async () => {
        if (!(await patch(row, { failure: null }, "running"))) return;
        await runtime.startPublication(row.id, row.createdBy);
      },
    });
  }

  async function reconcileContract(repository: ForgeRepository, row: ReleaseRow) {
    if (!row.runId) {
      await publication.protectReleaseTags(repository);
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
      await patch(row, { runId: admitted.id });
    }
    const obs = await publication.run(repository, row.runId);
    if (!obs) throw new Error("Publication run is unavailable");
    if (row.runId !== obs.id || row.runUrl !== obs.html_url)
      await patch(row, { runId: obs.id, runUrl: obs.html_url });
    if (["failure", "cancelled", "skipped"].includes(obs.status)) {
      await fail(row, "Publication workflow did not succeed. Inspect the native Forgejo run.");
      return "none" as const;
    }
    if (obs.status === "success") return "ready" as const;
    await advanceRunner(repository, row);
    return row.state === "failed" ? ("none" as const) : ("watch" as const);
  }

  async function handleReconcileError(row: ReleaseRow, cause: unknown) {
    if (row.state === "published") return row.endedAt ? ("none" as const) : ("retry" as const);
    if (cause instanceof CommandError && ["forbidden", "not-found"].includes(cause.code)) {
      await fail(row, "Publication authority ended");
      return "none" as const;
    }
    const failure =
      cause instanceof Error && cause.message
        ? cause.message.slice(0, 1_000)
        : "Publication needs reconciliation.";
    await patch(row, { failure }, "not-published");
    return "retry" as const;
  }

  const reconciler = createActionsReconciler({
    baseRetryMs: 15_000,
    watchDelayMs: 10_000,
    onWatchError: reportFailure("Release reconciliation"),
    reconcile: (id) =>
      lock(id, async (exec) => {
        const row = await record(id);
        if (!row) return { followUp: "none" };
        if (row.state !== "running")
          return {
            followUp: await cleanup(row).then(
              () => "none" as const,
              () => "retry" as const,
            ),
          };
        try {
          await authorize(exec, row.createdBy, row.projectId);
          const { repository } = await project(row.projectId);
          if (row.contract) {
            const out = await reconcileContract(repository, row);
            if (out !== "ready") return { followUp: out };
          }
          const publishedAt = new Date();
          const draftBundle = await buildProvenanceBundle(row, publishedAt, null);
          const releaseUrl = await publication.ensureRelease(
            repository,
            row.version,
            row.commitSha,
            releaseBody(row, draftBundle.deliveries.length),
          );
          const provenanceBundle: ProvenanceBundle = {
            ...draftBundle,
            release: { ...draftBundle.release, releaseUrl },
          };
          const published = await patch(
            row,
            {
              state: "published",
              releaseUrl,
              publishedAt,
              provenanceBundle,
              failure: null,
            },
            "running",
          );
          if (!published) return { followUp: "none" };
          row.state = "published";
          await cleanup(row);
          return { followUp: "none" };
        } catch (cause) {
          return { followUp: await handleReconcileError(row, cause) };
        }
      }),
  });
  const reconcileOne = (id: string) => reconciler.run(id).then(() => {});

  return {
    async view(userID: string, projectID: string): Promise<ReleaseSettingsView> {
      const access = await projectAccessIn(db, userID, projectID);
      const [ctx, sha, releases, [last]] = await Promise.all([
        project(projectID),
        candidate(projectID),
        db
          .select(releaseColumnsWithoutBundle)
          .from(R)
          .where(eq(R.projectId, projectID))
          .orderBy(desc(R.createdAt))
          .limit(25),
        db
          .select({ version: R.version })
          .from(R)
          .where(and(eq(R.projectId, projectID), eq(R.state, "published")))
          .orderBy(desc(R.publishedAt), desc(R.id))
          .limit(1),
      ]);
      const [contract, configurationError] = sha
        ? await configuration(ctx.repository, sha).then(
            (c) => [c, null] as const,
            (e) =>
              [
                null,
                e instanceof CommandError && e.code === "unavailable"
                  ? e.message
                  : "Release configuration is invalid. Check .kabiro/system.json and the release workflow.",
              ] as const,
          )
        : ([null, null] as const);
      const [lastVersion, origin] = [last?.version ?? null, new URL(options.publicURL).origin];
      return {
        canPublish: access.develop,
        configured: hasAccess(),
        candidateSHA: sha,
        lastVersion,
        suggestions: versionSuggestions(lastVersion),
        repositoryURL: `${origin}/${ctx.repository.owner}/${ctx.repository.name}.git`,
        registryURL: origin,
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
      };
    },
    publish(userID: string, projectID: string, input: z.input<typeof publishRelease>) {
      const cmd = publishRelease.parse(input);
      return locks.run(projectID, async () => {
        await authorize(db, userID, projectID);
        const ctx = await project(projectID);
        const [cand, head] = await Promise.all([
          candidate(projectID),
          forge.getDefaultBranch(ctx.repository),
        ]);
        if (cand !== cmd.commitSHA || head.headSha !== cmd.commitSHA)
          throw new CommandError(
            "conflict",
            "The selected commit is no longer the latest delivered revision on the default branch",
          );
        const contract = await configuration(ctx.repository, cmd.commitSHA);
        if (contract && !hasAccess())
          throw new CommandError("unavailable", "Publication credentials are not configured");
        const id = crypto.randomUUID();
        await txConflict(
          "This version exists or another publication still needs attention",
          async (tx) => {
            await tx.insert(R).values({
              id,
              projectId: projectID,
              version: cmd.version,
              commitSha: cmd.commitSHA,
              contract,
              notes: cmd.notes,
              createdBy: userID,
            });
            await notify(tx, projectID);
          },
        );
        void reconcileOne(id).catch(reportFailure("Release reconciliation is unavailable"));
        return { id };
      });
    },
    async reconcile(userID: string, projectID: string, id: string) {
      await authorize(db, userID, projectID);
      const row = await record(id);
      if (!row || row.projectId !== projectID)
        throw new CommandError("not-found", "Release not found");
      await reconcileOne(id);
    },
    end: (userID: string, projectID: string, id: string) =>
      lock(id, async (exec) => {
        await authorize(exec, userID, projectID);
        reconciler.watch.reset(id);
        const row = await record(id);
        if (!row || row.projectId !== projectID)
          throw new CommandError("not-found", "Release not found");
        if (row.state === "published")
          throw new CommandError("conflict", "A published release cannot be withdrawn");
        await fail(
          row,
          "Publication ended by a human. Previously published content has not been rolled back.",
        );
      }),
    async exportProvenance(userID: string, projectID: string, id: string) {
      await projectAccessIn(db, userID, projectID);
      const [row] = await db
        .select({
          id: R.id,
          projectId: R.projectId,
          version: R.version,
          commitSha: R.commitSha,
          state: R.state,
          createdBy: R.createdBy,
          createdAt: R.createdAt,
          publishedAt: R.publishedAt,
          runUrl: R.runUrl,
          releaseUrl: R.releaseUrl,
          artifacts: R.artifacts,
          provenanceBundle: R.provenanceBundle,
        })
        .from(R)
        .where(and(eq(R.id, id), eq(R.projectId, projectID)))
        .limit(1);
      if (!row) throw new CommandError("not-found", "Release not found");
      if (row.state !== "published" || !row.publishedAt)
        throw new CommandError("conflict", "Provenance is available for published releases only");
      const bundle =
        row.provenanceBundle ??
        (await buildProvenanceBundle(
          { ...row, artifacts: z.array(releaseArtifact).parse(row.artifacts) },
          row.publishedAt,
          row.releaseUrl ?? null,
        ));
      return {
        filename: `release-provenance-${row.version}.json`,
        bundle,
      };
    },
    async credentials(request: Request, attemptID: string) {
      const supplied = request.headers.get("authorization")?.replace(/^Bearer /, "") ?? null;
      if (
        request.method !== "POST" ||
        !timingSafeEqualString(supplied, runtimePublicationToken(options.signingKey, attemptID)) ||
        !z.uuid().safeParse(attemptID).success
      )
        return new Response(null, { status: 403 });
      return lock(attemptID, async (exec) => {
        const row = await record(attemptID);
        if (!row) return new Response(null, { status: 403 });
        if (
          !row.runId ||
          !row.jobHandle ||
          row.state !== "running" ||
          !row.actorName ||
          !row.contract
        )
          return new Response(null, { status: 409 });
        await authorize(exec, row.createdBy, row.projectId);
        if (!["starting", "ready"].includes(row.actorState ?? ""))
          return new Response(null, { status: 403 });
        const owner = releasePackageOwner(row.projectId);
        const { username, token } = await provisionPublishCredentials(row);
        return Response.json(
          { username, token, packageOwner: owner },
          { headers: { "cache-control": "no-store" } },
        );
      });
    },
    async recover(): Promise<boolean> {
      const rows = await db
        .select({ id: R.id })
        .from(R)
        .where(or(eq(R.state, "running"), isNull(R.endedAt)));
      let reconciled = 0;
      await runBounded(rows, 6, (r) =>
        reconcileOne(r.id)
          .then(() => void reconciled++)
          .catch(reportFailure("Release reconciliation")),
      );
      return reconciled > 0;
    },
    close: () => reconciler.close(),
  };
}
