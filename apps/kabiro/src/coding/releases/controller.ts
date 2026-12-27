import {
  and,
  desc,
  eq,
  getTableColumns,
  isNotNull,
  isNull,
  ne,
  or,
  sql as query,
} from "drizzle-orm";
import { z } from "zod";
import { type createDatabase, type DbExecutor, isUniqueViolation } from "#db/client";
import { notifyInvalidation } from "#db/invalidation";
import {
  projectReleaseGrant as G,
  project as P,
  projectRelease as R,
  ticket as T,
  workspace as W,
} from "#db/schema";
import {
  externalAccessInput,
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
import {
  createActionsReconciler,
  reconcileEphemeralJob,
  teardownEphemeralRunnerResources,
} from "../delivery/verification";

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

type ReleaseRow = Omit<typeof R.$inferSelect, "contract" | "artifacts"> & {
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

function releaseBody(row: ReleaseRow) {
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
  return `${row.notes}\n\nSource: \`${row.commitSha}\`${list}\n\n<!-- kabiro-release:${row.id} -->`;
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
      .select({ repositoryURL: P.repositoryUrl, branch: P.defaultBranch })
      .from(P)
      .where(eq(P.id, projectID));
    if (!row) throw new CommandError("not-found", "Project not found");
    return { ...row, repository: repoOf(row.repositoryURL) };
  };
  const authorize = async (exec: DbExecutor, userID: string, projectID: string, manage = false) => {
    const caps = await projectAccessIn(exec, userID, projectID);
    if (manage && !caps.manage)
      throw new CommandError("forbidden", "Project Manager access required");
    if (!caps.develop) throw new CommandError("forbidden", "Developer access required");
  };
  const lock = <T>(id: string, fn: (exec: DbExecutor) => Promise<T>) =>
    locks.run(`release:${id}`, () => fn(db));
  const manage = <T>(userID: string, projectID: string, fn: () => Promise<T>) =>
    locks.run(projectID, async () => {
      await authorize(db, userID, projectID, true);
      return fn();
    });
  const txConflict = (msg: string, fn: (tx: DbExecutor) => Promise<void>) =>
    db.transaction(fn).catch((cause) => {
      if (isUniqueViolation(cause)) throw new CommandError("conflict", msg);
      throw cause;
    });
  const record = (id: string) =>
    db
      .select({ ...getTableColumns(R), actorName: W.actorName, actorState: W.state })
      .from(R)
      .leftJoin(W, eq(W.id, R.id))
      .where(eq(R.id, id))
      .then(([r]) => r as ReleaseRow | undefined);
  const patch = async (
    row: Pick<ReleaseRow, "id" | "projectId">,
    set: Partial<typeof R.$inferInsert>,
    guard?: "not-published" | "running",
  ) => {
    const where =
      guard === "not-published"
        ? and(eq(R.id, row.id), ne(R.state, "published"))
        : guard === "running"
          ? and(eq(R.id, row.id), eq(R.state, "running"))
          : eq(R.id, row.id);
    await db.update(R).set(set).where(where);
    await notify(db, row.projectId);
  };

  async function revokeGrant(projectID: string, id: string) {
    const where = and(eq(G.id, id), eq(G.projectId, projectID));
    const [ctx] = await db
      .select({ url: P.repositoryUrl, username: G.username })
      .from(G)
      .innerJoin(P, eq(P.id, G.projectId))
      .where(where)
      .limit(1);
    if (!ctx) return;
    await publication.revokeMachine(repoOf(ctx.url), releasePackageOwner(projectID), ctx.username);
    await db.transaction(async (tx) => {
      await tx.delete(G).where(where);
      await notify(tx, projectID, false);
    });
  }

  async function provisionGrant(m: {
    projectID: string;
    repo: ForgeRepository;
    grantID: string;
    name: string;
    scope: "git" | "packages" | "publish";
    username: string;
    secretKey: string;
    releaseId: string | null;
    persistToken?: boolean;
    createdAt?: Date | undefined;
  }) {
    const owner = releasePackageOwner(m.projectID);
    const existing = m.persistToken ? await secrets.read(m.secretKey) : undefined;
    try {
      let issued = existing?.token ? { username: existing.username, token: existing.token } : null;
      if (!issued) {
        if (!secrets.configured)
          throw new CommandError("unavailable", "Release credential store is unavailable");
        const password = existing?.password ?? crypto.randomUUID() + crypto.randomUUID();
        const username = existing?.username ?? m.username;
        await publication.ensureMachine(username, password);
        if (m.scope === "git") await publication.gitGrant(m.repo, username);
        else await publication.packageGrant(owner, username, m.scope === "publish");
        const { sha1: token } = await publication.issueToken(
          m.repo,
          username,
          password,
          m.scope,
          m.grantID,
        );
        if (m.persistToken) await secrets.create(m.secretKey, { username, password, token });
        issued = { username, token };
      }
      const row = {
        id: m.grantID,
        name: m.name,
        scope: m.scope,
        username: issued.username,
        secretKey: m.secretKey,
        releaseId: m.releaseId,
      };
      await txConflict("Active release access grant already exists", async (tx) => {
        await tx
          .insert(G)
          .values({
            ...row,
            projectId: m.projectID,
            ...(m.createdAt && { createdAt: m.createdAt }),
          })
          .onConflictDoUpdate({ target: G.id, set: { ...row, updatedAt: query`now()` } });
        await notify(tx, m.projectID, false);
      });
      return { id: m.grantID, ...issued };
    } catch (cause) {
      if (!existing)
        await publication
          .revokeMachine(m.repo, owner, m.username)
          .catch(reportFailure("Release credential rollback failed"));
      throw cause;
    }
  }

  async function createGrant(
    projectID: string,
    cmd: z.output<typeof externalAccessInput>,
    replacesID?: string,
  ) {
    if (!hasAccess()) throw new CommandError("unavailable", "Machine access is unavailable");
    const grantID = crypto.randomUUID();
    const created = await provisionGrant({
      projectID,
      repo: (await project(projectID)).repository,
      grantID,
      name: cmd.name,
      scope: cmd.scope,
      username: machineUser(grantID),
      secretKey: `release-access/${projectID}/${grantID}`,
      releaseId: null,
    });
    if (replacesID) await revokeGrant(projectID, replacesID);
    return created;
  }

  const requireExternal = async (projectID: string, id: string) => {
    const [g] = await db
      .select({ id: G.id, name: G.name, scope: G.scope })
      .from(G)
      .where(and(eq(G.projectId, projectID), eq(G.id, id), ne(G.scope, "publish")))
      .limit(1);
    if (!g) throw new CommandError("not-found", "Machine access not found");
    return g;
  };

  async function cleanup(row: ReleaseRow) {
    const rows = await db
      .select({ id: G.id })
      .from(G)
      .where(and(eq(G.projectId, row.projectId), eq(G.releaseId, row.id)));
    await runBounded(rows, 6, (g) => revokeGrant(row.projectId, g.id));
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
    });
  }

  const fail = async (row: ReleaseRow, failure: string) => {
    await patch(row, { state: "failed", failure }, "not-published");
    row.state = "failed";
    await cleanup(row);
  };

  async function configuration(repo: ForgeRepository, sha: string) {
    const src = await forge.getOptionalFile(repo, ".kabiro/release.json", sha);
    if (src === null) return null;
    if (src.length > 65_536) throw new Error("Release contract is too large");
    const contract = releaseContract.parse(JSON.parse(src));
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
      .where(
        and(eq(T.projectId, projectID), eq(T.deliveryState, "delivered"), isNotNull(T.mergeSha)),
      )
      .orderBy(desc(T.deliveredAt), desc(T.updatedAt))
      .limit(1)
      .then((rows) => rows[0]?.sha ?? null);

  async function advanceRunner(repository: ForgeRepository, row: ReleaseRow) {
    const name = `kabiro-release-${row.id}`;
    if (!row.jobHandle && !["failed", "stopped"].includes(row.actorState ?? "")) {
      const jobs = await publication.jobs(repository, name);
      if (!jobs.length) return patch(row, { state: "running", failure: null }, "not-published");
      if (jobs.length !== 1 || !jobs[0])
        throw new Error("Publication job identity is missing or ambiguous");
      row.jobHandle = jobs[0].handle;
      await patch(row, { jobHandle: row.jobHandle });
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
          await patch(row, { runnerId: reg.id, runnerUuid: reg.uuid, runnerToken: reg.token });
          return true;
        },
        onRegistered: (reg) => void Object.assign(row, { runnerId: reg.id, runnerUuid: reg.uuid }),
      },
      startRuntime: async () => {
        await patch(row, { state: "running", failure: null }, "not-published");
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
    if (row.state === "published") return "none" as const;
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
          const releaseUrl = await publication.ensureRelease(
            repository,
            row.version,
            row.commitSha,
            releaseBody(row),
          );
          await patch(
            row,
            { state: "published", releaseUrl, publishedAt: new Date(), failure: null },
            "running",
          );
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
      const canManageAccess = access.develop && access.manage;
      const [ctx, sha, releases, grantRows, [last]] = await Promise.all([
        project(projectID),
        candidate(projectID),
        db
          .select(getTableColumns(R))
          .from(R)
          .where(eq(R.projectId, projectID))
          .orderBy(desc(R.createdAt))
          .limit(25),
        canManageAccess
          ? db
              .select({
                id: G.id,
                name: G.name,
                scope: G.scope,
                createdAt: G.createdAt,
                username: G.username,
              })
              .from(G)
              .where(and(eq(G.projectId, projectID), ne(G.scope, "publish")))
              .orderBy(desc(G.createdAt), desc(G.id))
          : Promise.resolve([]),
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
                  : "Release configuration is invalid. Check .kabiro/release.json and the release workflow.",
              ] as const,
          )
        : ([null, null] as const);
      const [lastVersion, origin] = [last?.version ?? null, new URL(options.publicURL).origin];
      return {
        canPublish: access.develop,
        canManageAccess,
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
        access: grantRows.map((g) => ({
          ...g,
          scope: g.scope as "git" | "packages",
          createdAt: g.createdAt.toISOString(),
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
    end: (userID: string, projectID: string, id: string) => {
      reconciler.watch.reset(id);
      return lock(id, async (exec) => {
        await authorize(exec, userID, projectID);
        const row = await record(id);
        if (!row || row.projectId !== projectID)
          throw new CommandError("not-found", "Release not found");
        if (row.state === "published")
          throw new CommandError("conflict", "A published release cannot be withdrawn");
        await fail(
          row,
          "Publication ended by a human. Previously published content has not been rolled back.",
        );
      });
    },
    createAccess: (
      userID: string,
      projectID: string,
      input: z.input<typeof externalAccessInput>,
      replacesID?: string,
    ) =>
      manage(userID, projectID, () =>
        createGrant(projectID, externalAccessInput.parse(input), replacesID),
      ),
    rotateAccess: (userID: string, projectID: string, id: string) =>
      manage(userID, projectID, async () => {
        const prev = await requireExternal(projectID, id);
        return createGrant(
          projectID,
          externalAccessInput.parse({ name: prev.name, scope: prev.scope as "git" | "packages" }),
          id,
        );
      }),
    revokeAccess: (userID: string, projectID: string, id: string) =>
      manage(userID, projectID, async () => {
        await requireExternal(projectID, id);
        await revokeGrant(projectID, id);
      }),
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
        const [{ repository }, [existing]] = await Promise.all([
          project(row.projectId),
          exec
            .select({ id: G.id, username: G.username, createdAt: G.createdAt })
            .from(G)
            .where(
              and(eq(G.projectId, row.projectId), eq(G.releaseId, row.id), eq(G.scope, "publish")),
            )
            .limit(1),
        ]);
        const grantID = existing?.id ?? crypto.randomUUID();
        const owner = releasePackageOwner(row.projectId);
        const { username, token } = await provisionGrant({
          projectID: row.projectId,
          repo: repository,
          grantID,
          name: `Release ${row.version}`,
          scope: "publish",
          username: existing?.username ?? machineUser(grantID),
          secretKey: `release-publish/${row.projectId}/${row.id}`,
          releaseId: row.id,
          persistToken: true,
          createdAt: existing?.createdAt,
        });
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
