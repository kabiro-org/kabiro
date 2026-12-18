import { and, asc, eq, ne, sql as query } from "drizzle-orm";
import type { z } from "zod";
import { type createDatabase, type DbExecutor, isUniqueViolation } from "#db/client";
import { notifyInvalidation } from "#db/invalidation";
import { projectReleaseGrant, project as projectTable } from "#db/schema";
import { externalAccessInput, releasePackageOwner } from "#domain/project";
import type { createForgejoClient } from "#forge/forge";
import type { createForgejoReleases } from "#forge/releases";
import { boundForgeRepositoryFromURL } from "#forge/repository";
import { createAccessController } from "../../platform/access/api";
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

export const readProjectReleaseGrants = async (db: DbExecutor, projectID: string) => {
  const rows = await db
    .select()
    .from(projectReleaseGrant)
    .where(eq(projectReleaseGrant.projectId, projectID))
    .orderBy(asc(projectReleaseGrant.createdAt), asc(projectReleaseGrant.id));
  return rows.map((row) => ({
    ...row,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  }));
};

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
  access?: Pick<
    ReturnType<typeof createAccessController>,
    "requireProject" | "requireDevelopment" | "canDevelop"
  >;
};

const releaseLocks = createKeyedQueue();

export function createReleaseAccessGrants(options: ReleaseControllerOptions) {
  const { database, publication, secrets } = options;
  const access = options.access ?? createAccessController(database);
  const repository = (url: string) =>
    boundForgeRepositoryFromURL(
      url,
      options,
      () =>
        new CommandError("conflict", "Project does not identify the configured Forgejo repository"),
    );

  async function project(projectID: string) {
    const [row] = await database.db
      .select({ repositoryURL: projectTable.repositoryUrl, branch: projectTable.defaultBranch })
      .from(projectTable)
      .where(eq(projectTable.id, projectID));
    if (!row) throw new CommandError("not-found", "Project not found");
    return { ...row, repository: repository(row.repositoryURL) };
  }

  async function authorize(db: DbExecutor, userID: string, projectID: string, manage = false) {
    const caps = await projectAccessIn(db, userID, projectID);
    if (manage && !caps.manage)
      throw new CommandError("forbidden", "Project Manager access required");
    if (!caps.develop) throw new CommandError("forbidden", "Developer access required");
  }

  async function provisionMachine(
    projectID: string,
    repositoryURL: string,
    username: string,
    secretKey: string,
    scope: "git" | "packages" | "publish",
  ) {
    if (!secrets.configured)
      throw new CommandError("unavailable", "Release credential store is unavailable");
    const intended: ReleaseCredential = {
      username,
      password: crypto.randomUUID() + crypto.randomUUID(),
    };
    const cred = await secrets
      .create(secretKey, intended)
      .then(() => intended)
      .catch(() => secrets.read(secretKey));
    if (!cred) throw new CommandError("unavailable", "Machine credential outcome is unconfirmed");
    await publication.ensureMachine(cred.username, cred.password);
    const repo = repository(repositoryURL);
    if (scope === "git") await publication.gitGrant(repo, username);
    else
      await publication.packageGrant(releasePackageOwner(projectID), username, scope === "publish");
    return { ...cred, repository: repo };
  }

  async function saveActiveGrant(
    projectID: string,
    fields: {
      id: string;
      activeKey: string | null;
      name: string;
      scope: "git" | "packages" | "publish";
      username: string;
      secretKey: string;
      createdBy: string | null;
      releaseId: string | null;
      createdAt?: string;
    },
  ) {
    try {
      await database.db.transaction(async (tx) => {
        await tx
          .insert(projectReleaseGrant)
          .values({
            id: fields.id,
            projectId: projectID,
            activeKey: fields.activeKey,
            state: "active",
            name: fields.name,
            scope: fields.scope,
            username: fields.username,
            secretKey: fields.secretKey,
            createdBy: fields.createdBy,
            releaseId: fields.releaseId,
            ...(fields.createdAt ? { createdAt: new Date(fields.createdAt) } : {}),
          })
          .onConflictDoUpdate({
            target: projectReleaseGrant.id,
            set: {
              activeKey: fields.activeKey,
              state: "active",
              name: fields.name,
              scope: fields.scope,
              username: fields.username,
              secretKey: fields.secretKey,
              releaseId: fields.releaseId,
              updatedAt: query`now()`,
            },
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
    const [ctx] = await database.db
      .select({
        repositoryURL: projectTable.repositoryUrl,
        username: projectReleaseGrant.username,
      })
      .from(projectReleaseGrant)
      .innerJoin(projectTable, eq(projectTable.id, projectReleaseGrant.projectId))
      .where(and(eq(projectReleaseGrant.id, id), eq(projectReleaseGrant.projectId, projectID)));
    if (!ctx) return false;
    await publication.revokeMachine(
      repository(ctx.repositoryURL),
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

  async function createAccessGrant(
    userID: string,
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
    const { repositoryURL, repository: repo } = await project(projectID);
    const username = `fr-${cmd.commandID.replaceAll("-", "")}`;
    const secretKey = `release-access/${projectID}/${cmd.commandID}`;
    let created: { username: string; token: string };
    try {
      const cred = await provisionMachine(projectID, repositoryURL, username, secretKey, cmd.scope);
      const token = await publication.issueToken(
        repo,
        cred.username,
        cred.password,
        cmd.scope,
        cmd.commandID,
      );
      await saveActiveGrant(projectID, {
        id: cmd.commandID,
        activeKey: null,
        name: cmd.name,
        scope: cmd.scope,
        username,
        secretKey,
        createdBy: userID,
        releaseId: null,
      });
      created = { username: cred.username, token: token.sha1 };
    } catch (cause) {
      await publication
        .revokeMachine(repo, releasePackageOwner(projectID), username)
        .catch(reportFailure("Release access revocation failed after grant error"));
      throw cause;
    }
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
    access,
    project,
    lock: <T>(id: string, fn: (db: DbExecutor) => Promise<T>) =>
      releaseLocks.run(`release:${id}`, () => fn(database.db)),
    runProjectLock,
    authorize,
    provisionMachine,
    saveActiveGrant,
    revoke,
    createAccess: (
      userID: string,
      projectID: string,
      input: z.input<typeof externalAccessInput>,
      replacesID?: string,
    ) => {
      const cmd = externalAccessInput.parse(input);
      return withManageLock(userID, projectID, () =>
        createAccessGrant(userID, projectID, cmd, replacesID),
      );
    },
    rotateAccess: (userID: string, projectID: string, id: string, commandID: string) =>
      withManageLock(userID, projectID, async () => {
        const prev = await requireExternal(projectID, id);
        return createAccessGrant(
          userID,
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
