import { and, asc, eq, ne, sql as query } from "drizzle-orm";
import type { z } from "zod";
import { type createDatabase, type DbExecutor, isUniqueViolation } from "#db/client";
import { notifyInvalidation } from "#db/invalidation";
import { projectReleaseGrant, project as projectTable } from "#db/schema";
import { externalAccessInput, releasePackageOwner } from "#domain/project";
import type { ForgeRepository } from "#forge/contracts";
import type { createForgejoClient } from "#forge/forge";
import type { createForgejoReleases } from "#forge/releases";
import { forgeRepositoryFromURL } from "#forge/repository";
import { projectAccessIn } from "../../platform/access/authority";
import { createTypedOpenBaoStore, type OpenBaoOptions } from "../../platform/secrets/openbao";
import { reportFailure } from "../../platform/server/failure-log";
import { CommandError } from "../../shared/command-error";
import { createKeyedQueue } from "../../shared/singleflight";

export type ReleaseCredential = {
  username: string;
  password: string;
  token?: string | undefined;
};
export type ReleaseSecrets = {
  configured: boolean;
  read(key: string): Promise<ReleaseCredential | undefined>;
  create(key: string, value: ReleaseCredential): Promise<void>;
};
export const createReleaseSecrets = (options?: OpenBaoOptions): ReleaseSecrets =>
  createTypedOpenBaoStore<ReleaseCredential>(undefined, options);
export const publicationWorkflow = ".forgejo/workflows/kabiro-release.yml";
export const notifyReleaseInvalidation = (db: DbExecutor, projectID: string) =>
  notifyInvalidation(db, [
    { projectId: projectID, scope: "system" },
    { projectId: projectID, scope: "releases" },
  ]);

export const readProjectReleaseGrants = async (db: DbExecutor, projectID: string) =>
  (
    await db
      .select({
        id: projectReleaseGrant.id,
        projectId: projectReleaseGrant.projectId,
        name: projectReleaseGrant.name,
        scope: projectReleaseGrant.scope,
        username: projectReleaseGrant.username,
        secretKey: projectReleaseGrant.secretKey,
        releaseId: projectReleaseGrant.releaseId,
        createdAt: projectReleaseGrant.createdAt,
        updatedAt: projectReleaseGrant.updatedAt,
      })
      .from(projectReleaseGrant)
      .where(eq(projectReleaseGrant.projectId, projectID))
      .orderBy(asc(projectReleaseGrant.createdAt), asc(projectReleaseGrant.id))
  ).map((row) => ({
    ...row,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  }));

export type ReleaseControllerOptions = {
  database: ReturnType<typeof createDatabase>;
  secrets: ReleaseSecrets;
  signingKey: string;
  runtime: {
    startPublication(id: string, userID: string): Promise<unknown>;
    stop(id: string): Promise<unknown>;
  };
  forge: ReturnType<typeof createForgejoClient>;
  publication: ReturnType<typeof createForgejoReleases>;
  apiURL: string;
  publicURL: string;
  owner: string;
};

const releaseLocks = createKeyedQueue();

export function createReleaseAccessGrants(options: ReleaseControllerOptions) {
  const { database, publication, secrets } = options;
  const repoOf = (url: string) =>
    forgeRepositoryFromURL(
      url,
      () =>
        new CommandError("conflict", "Project does not identify the configured Forgejo repository"),
    );

  async function project(projectID: string) {
    const [row] = await database.db
      .select({ repositoryURL: projectTable.repositoryUrl, branch: projectTable.defaultBranch })
      .from(projectTable)
      .where(eq(projectTable.id, projectID));
    if (!row) throw new CommandError("not-found", "Project not found");
    return { ...row, repository: repoOf(row.repositoryURL) };
  }

  async function authorize(db: DbExecutor, userID: string, projectID: string, manage = false) {
    const caps = await projectAccessIn(db, userID, projectID);
    if (manage && !caps.manage)
      throw new CommandError("forbidden", "Project Manager access required");
    if (!caps.develop) throw new CommandError("forbidden", "Developer access required");
  }

  async function saveActiveGrant(
    projectID: string,
    fields: {
      id: string;
      name: string;
      scope: "git" | "packages" | "publish";
      username: string;
      secretKey: string;
      releaseId: string | null;
      createdAt?: string;
    },
  ) {
    const { createdAt, ...base } = fields;
    try {
      await database.db.transaction(async (tx) => {
        await tx
          .insert(projectReleaseGrant)
          .values({
            ...base,
            projectId: projectID,
            ...(createdAt ? { createdAt: new Date(createdAt) } : {}),
          })
          .onConflictDoUpdate({
            target: projectReleaseGrant.id,
            set: { ...base, updatedAt: query`now()` },
          });
        await notifyInvalidation(tx, { projectId: projectID, scope: "releases" });
      });
    } catch (cause) {
      if (isUniqueViolation(cause))
        throw new CommandError("conflict", "Active release access grant already exists");
      throw cause;
    }
  }

  async function revoke(projectID: string, id: string) {
    const [ctx] = await database.client<{ repositoryURL: string; username: string }[]>`
      SELECT p.repository_url AS "repositoryURL", g.username
      FROM kabiro.project_release_grant g JOIN kabiro.project p ON p.id=g.project_id
      WHERE g.id=${id} AND g.project_id=${projectID}`;
    if (!ctx) return false;
    await publication.revokeMachine(
      repoOf(ctx.repositoryURL),
      releasePackageOwner(projectID),
      ctx.username,
    );
    await database.db.transaction(async (tx) => {
      await tx
        .delete(projectReleaseGrant)
        .where(and(eq(projectReleaseGrant.id, id), eq(projectReleaseGrant.projectId, projectID)));
      await notifyInvalidation(tx, { projectId: projectID, scope: "releases" });
    });
    return true;
  }

  async function resolveBaseCred(
    secretKey: string,
    username: string,
    persistToken: boolean,
    existing: ReleaseCredential | undefined,
  ): Promise<ReleaseCredential> {
    if (!secrets.configured)
      throw new CommandError("unavailable", "Release credential store is unavailable");
    const password = existing?.password ?? crypto.randomUUID() + crypto.randomUUID();
    if (persistToken) return { username: existing?.username ?? username, password };
    const intended: ReleaseCredential = { username, password };
    const saved = await secrets
      .create(secretKey, intended)
      .then(() => intended)
      .catch(() => secrets.read(secretKey));
    if (!saved) throw new CommandError("unavailable", "Machine credential outcome is unconfirmed");
    return saved;
  }

  async function provisionMachineGrant(p: {
    projectID: string;
    repo: ForgeRepository;
    grantID: string;
    name: string;
    scope: "git" | "packages" | "publish";
    username: string;
    secretKey: string;
    releaseId: string | null;
    createdAt?: string | undefined;
    persistToken?: boolean;
    rollbackOnError?: boolean;
  }): Promise<{ username: string; token: string }> {
    const owner = releasePackageOwner(p.projectID);
    const existing = p.persistToken ? await secrets.read(p.secretKey) : undefined;
    try {
      let username = existing?.username ?? p.username;
      let token = existing?.token;
      if (!token) {
        const base = await resolveBaseCred(
          p.secretKey,
          p.username,
          Boolean(p.persistToken),
          existing,
        );
        username = base.username;
        await publication.ensureMachine(base.username, base.password);
        if (p.scope === "git") await publication.gitGrant(p.repo, base.username);
        else await publication.packageGrant(owner, base.username, p.scope === "publish");
        token = (
          await publication.issueToken(p.repo, base.username, base.password, p.scope, p.grantID)
        ).sha1;
        if (p.persistToken) await secrets.create(p.secretKey, { ...base, token });
      }
      await saveActiveGrant(p.projectID, {
        id: p.grantID,
        name: p.name,
        scope: p.scope,
        username,
        secretKey: p.secretKey,
        releaseId: p.releaseId,
        ...(p.createdAt ? { createdAt: p.createdAt } : {}),
      });
      return { username, token };
    } catch (cause) {
      if (p.rollbackOnError !== false)
        await publication
          .revokeMachine(p.repo, owner, p.username)
          .catch(reportFailure("Release credential rollback failed"));
      throw cause;
    }
  }

  async function createAccessGrant(
    projectID: string,
    cmd: z.output<typeof externalAccessInput>,
    replacesID?: string,
  ) {
    if (!secrets.configured || !publication.configuredAccess)
      throw new CommandError("unavailable", "Machine access is unavailable");
    const [existing] = await database.db
      .select({ username: projectReleaseGrant.username })
      .from(projectReleaseGrant)
      .where(
        and(
          eq(projectReleaseGrant.projectId, projectID),
          eq(projectReleaseGrant.id, cmd.commandID),
        ),
      )
      .limit(1);
    if (existing) {
      if (replacesID) await revoke(projectID, replacesID);
      return { id: cmd.commandID, username: existing.username, token: null };
    }
    const { repository: repo } = await project(projectID);
    const created = await provisionMachineGrant({
      projectID,
      repo,
      grantID: cmd.commandID,
      name: cmd.name,
      scope: cmd.scope,
      username: `fr-${cmd.commandID.replaceAll("-", "")}`,
      secretKey: `release-access/${projectID}/${cmd.commandID}`,
      releaseId: null,
    });
    if (replacesID) await revoke(projectID, replacesID);
    return { id: cmd.commandID, ...created };
  }

  const requireExternal = async (projectID: string, id: string) => {
    const [grant] = await database.db
      .select({
        id: projectReleaseGrant.id,
        name: projectReleaseGrant.name,
        scope: projectReleaseGrant.scope,
      })
      .from(projectReleaseGrant)
      .where(
        and(
          eq(projectReleaseGrant.projectId, projectID),
          eq(projectReleaseGrant.id, id),
          ne(projectReleaseGrant.scope, "publish"),
        ),
      )
      .limit(1);
    if (!grant) throw new CommandError("not-found", "Machine access not found");
    return grant;
  };
  const runProjectLock = <T>(projectID: string, fn: () => Promise<T>) =>
    releaseLocks.run(projectID, fn);
  const withManageLock = <T>(userID: string, projectID: string, fn: () => Promise<T>) =>
    runProjectLock(projectID, async () => {
      await authorize(database.db, userID, projectID, true);
      return fn();
    });

  return {
    project,
    lock: <T>(id: string, fn: (db: DbExecutor) => Promise<T>) =>
      releaseLocks.run(`release:${id}`, () => fn(database.db)),
    runProjectLock,
    authorize,
    provisionMachineGrant,
    revoke,
    createAccess: (
      userID: string,
      projectID: string,
      input: z.input<typeof externalAccessInput>,
      replacesID?: string,
    ) =>
      withManageLock(userID, projectID, () =>
        createAccessGrant(projectID, externalAccessInput.parse(input), replacesID),
      ),
    rotateAccess: (userID: string, projectID: string, id: string, commandID: string) =>
      withManageLock(userID, projectID, async () => {
        const prev = await requireExternal(projectID, id);
        return createAccessGrant(
          projectID,
          externalAccessInput.parse({
            commandID,
            name: prev.name,
            scope: prev.scope as "git" | "packages",
          }),
          id,
        );
      }),
    revokeAccess: (userID: string, projectID: string, id: string) =>
      withManageLock(userID, projectID, async () => {
        await requireExternal(projectID, id);
        await revoke(projectID, id);
      }),
  };
}
