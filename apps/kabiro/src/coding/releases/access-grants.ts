import { eq, sql as query } from "drizzle-orm";
import { z } from "zod";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { notifyInvalidation } from "#db/invalidation";
import { project as projectTable, type ReleaseAccessGrantRecord } from "#db/schema";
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

const credential = z
  .object({ username: z.string(), password: z.string(), token: z.string().optional() })
  .strict();
export type ReleaseCredential = z.output<typeof credential>;
export type ReleaseSecrets = {
  configured: boolean;
  read(key: string): Promise<ReleaseCredential | undefined>;
  create(key: string, value: ReleaseCredential): Promise<void>;
};
export const createReleaseSecrets = (options?: OpenBaoOptions): ReleaseSecrets =>
  createTypedOpenBaoStore(credential, undefined, options);
export const publicationWorkflow = ".forgejo/workflows/kabiro-release.yml";
export type ReleaseDb =
  | ReturnType<typeof drizzleTransaction>
  | ReturnType<typeof createDatabase>["db"];

export const notifyReleaseInvalidation = (
  db: ReleaseDb | DatabaseTransaction | ReturnType<typeof createDatabase>["client"],
  projectID: string,
) =>
  notifyInvalidation(db, [
    { projectId: projectID, scope: "system" },
    { projectId: projectID, scope: "releases" },
  ]);

export const readProjectReleaseGrants = async (db: ReleaseDb, projectID: string) =>
  (
    await db
      .select({ releaseGrants: projectTable.releaseGrants })
      .from(projectTable)
      .where(eq(projectTable.id, projectID))
  )[0]?.releaseGrants ?? [];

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

  async function authorize(
    sql: ReturnType<typeof createDatabase>["client"] | DatabaseTransaction,
    userID: string,
    projectID: string,
    manage = false,
  ) {
    const caps = await projectAccessIn(sql, userID, projectID, false);
    if (manage && !caps.manage)
      throw new CommandError("forbidden", "Project Manager access required");
    if (!caps.develop) throw new CommandError("forbidden", "Developer access required");
  }

  async function mutateGrants(
    projectID: string,
    fn: (grants: ReleaseAccessGrantRecord[]) => ReleaseAccessGrantRecord[],
  ) {
    await database.client.begin(async (tx) => {
      const db = drizzleTransaction(tx);
      const [row] = await db
        .select({ releaseGrants: projectTable.releaseGrants })
        .from(projectTable)
        .where(eq(projectTable.id, projectID))
        .for("no key update");
      if (!row) return;
      const grants = fn(row.releaseGrants ?? []);
      await db
        .update(projectTable)
        .set({ releaseGrants: grants, updatedAt: query`now()` })
        .where(eq(projectTable.id, projectID));
      await notifyInvalidation(tx, { projectId: projectID, scope: "releases" });
    });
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
    fields: Omit<
      ReleaseAccessGrantRecord,
      "state" | "createdAt" | "updatedAt" | "completedAt" | "revokedAt"
    > & { createdAt?: string },
  ) {
    const now = new Date().toISOString();
    const rec: ReleaseAccessGrantRecord = {
      ...fields,
      state: "active",
      createdAt: fields.createdAt ?? now,
      updatedAt: now,
      completedAt: null,
      revokedAt: null,
    };
    await mutateGrants(projectID, (grants) => {
      if (rec.activeKey && grants.some((g) => g.id !== rec.id && g.activeKey === rec.activeKey))
        throw new CommandError("conflict", "Active release access grant already exists");
      return grants.some((g) => g.id === rec.id)
        ? grants.map((g) => (g.id === rec.id ? rec : g))
        : [...grants, rec];
    });
  }

  async function revoke(projectID: string, id: string) {
    const [ctx] = await database.db
      .select({
        repositoryURL: projectTable.repositoryUrl,
        releaseGrants: projectTable.releaseGrants,
      })
      .from(projectTable)
      .where(eq(projectTable.id, projectID));
    const g = ctx?.releaseGrants.find((item) => item.id === id);
    if (!ctx || !g) return false;
    await publication.revokeMachine(
      repository(ctx.repositoryURL),
      releasePackageOwner(projectID),
      g.username,
    );
    await mutateGrants(projectID, (grants) => grants.filter((item) => item.id !== id));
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
    const existing = (await readProjectReleaseGrants(database.db, projectID)).find(
      (g) => g.id === cmd.commandID,
    );
    if (existing) {
      if (replacesID) await revoke(projectID, replacesID);
      return { id: cmd.commandID, username: existing.username, token: null };
    }
    const { repositoryURL, repository: repo } = await project(projectID);
    const username = `fr-${cmd.commandID.replaceAll("-", "")}`;
    const secretKey = `release-access/${projectID}/${cmd.commandID}`;
    let createdUsername: string;
    let createdToken: string;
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
        replacesId: null, // Stage 2 schema cleanup: drop dead replacesId from ReleaseAccessGrantRecord
        tokenId: token.id,
      });
      createdUsername = cred.username;
      createdToken = token.sha1;
    } catch (cause) {
      await publication
        .revokeMachine(repo, releasePackageOwner(projectID), username)
        .catch(reportFailure("Release access revocation failed after grant error"));
      throw cause;
    }
    if (replacesID) await revoke(projectID, replacesID);
    return { id: cmd.commandID, username: createdUsername, token: createdToken };
  }

  const requireExternal = async (projectID: string, id: string) => {
    const grant = (await readProjectReleaseGrants(database.db, projectID)).find(
      (g) => g.id === id && g.scope !== "publish",
    );
    if (!grant) throw new CommandError("not-found", "Machine access not found");
    return grant;
  };
  const runProjectLock = <T>(projectID: string, fn: () => Promise<T>) =>
    releaseLocks.run(projectID, fn);

  return {
    access,
    project,
    lock: <T>(id: string, fn: (sql: ReturnType<typeof createDatabase>["client"]) => Promise<T>) =>
      releaseLocks.run(`release:${id}`, () => fn(database.client)),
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
      return runProjectLock(projectID, async () => {
        await authorize(database.client, userID, projectID, true);
        return createAccessGrant(userID, projectID, cmd, replacesID);
      });
    },
    rotateAccess: (userID: string, projectID: string, id: string, commandID: string) =>
      runProjectLock(projectID, async () => {
        await authorize(database.client, userID, projectID, true);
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
      runProjectLock(projectID, async () => {
        await authorize(database.client, userID, projectID, true);
        await requireExternal(projectID, id);
        await revoke(projectID, id);
      }),
  };
}
