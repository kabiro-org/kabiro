import { and, eq, isNotNull, sql as query } from "drizzle-orm";
import type { PgUpdateSetSource } from "drizzle-orm/pg-core";
import { parse } from "yaml";
import { z } from "zod";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { notifyInvalidation } from "#db/invalidation";
import { projectRelease, project as projectTable, type ReleaseAccessGrantRecord } from "#db/schema";
import {
  externalAccessInput,
  type ReleaseArtifact,
  type releaseContract,
  releasePackageOwner,
} from "#domain/project";
import type { ForgeRepository } from "#forge/contracts";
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
export function createReleaseSecrets(options?: OpenBaoOptions): ReleaseSecrets {
  return createTypedOpenBaoStore(credential, undefined, options);
}

export const publicationWorkflow = ".forgejo/workflows/kabiro-release.yml";
const publicationLabel = "kabiro-publication";
export function validatePublicationWorkflow(source: string) {
  if (source.length > 65_536) throw new Error("Release workflow is too large");
  const value = z
    .object({
      on: z.record(z.string(), z.unknown()),
      jobs: z.record(
        z.string(),
        z
          .object({
            "runs-on": z.unknown(),
            strategy: z.unknown().optional(),
            needs: z.unknown().optional(),
            uses: z.unknown().optional(),
          })
          .loose(),
      ),
    })
    .loose()
    .parse(parse(source));
  const triggers = value.on;
  if (!triggers || Object.keys(triggers).join() !== "workflow_dispatch")
    throw new Error("Release workflow must run only on workflow_dispatch");
  const dispatch = z
    .object({
      inputs: z.record(z.string(), z.object({ required: z.boolean() }).loose()),
    })
    .parse(triggers["workflow_dispatch"]);
  const inputs = dispatch.inputs;
  if (
    Object.keys(inputs).sort().join() !==
    ["kabiro_release_id", "version", "package_owner"].sort().join()
  )
    throw new Error("Release workflow may declare only the three frozen publication inputs");
  for (const name of ["kabiro_release_id", "version", "package_owner"])
    if (inputs?.[name]?.required !== true)
      throw new Error(`Release workflow must declare required ${name} input`);
  if (Object.keys(value.jobs).join() !== "publish")
    throw new Error("Release workflow must contain one publish job");
  const job = value.jobs["publish"];
  if (!job) throw new Error("Publication job is missing");
  if (job.strategy || job.needs || job.uses)
    throw new Error("Release matrix, dependent jobs and reusable jobs are not supported");
  if (
    JSON.stringify(job["runs-on"]) !==
    JSON.stringify([publicationLabel, `kabiro-release-\${{ inputs.kabiro_release_id }}`])
  )
    throw new Error("Release workflow must use the isolated Kabiro publication labels");
}

type ReleaseDatabase = ReturnType<typeof createDatabase>;
export type ReleaseSQL = ReleaseDatabase["client"];
export type ReleaseDb = ReturnType<typeof drizzleTransaction> | ReleaseDatabase["db"];

export function notifyReleaseInvalidation(
  db: ReleaseDb | DatabaseTransaction | ReleaseSQL,
  projectID: string,
) {
  return notifyInvalidation(db, [
    { projectId: projectID, scope: "system" },
    { projectId: projectID, scope: "releases" },
  ]);
}

export async function readProjectReleaseGrants(
  db: ReleaseDb,
  projectID: string,
): Promise<ReleaseAccessGrantRecord[]> {
  const [row] = await db
    .select({ releaseGrants: projectTable.releaseGrants })
    .from(projectTable)
    .where(eq(projectTable.id, projectID));
  return row?.releaseGrants ?? [];
}

type PublicationRuntime = {
  startPublication(id: string, userID: string): Promise<unknown>;
  stop(id: string): Promise<unknown>;
};

export type ReleaseControllerOptions = {
  database: ReleaseDatabase;
  secrets: ReleaseSecrets;
  signingKey: string;
  runtime: PublicationRuntime;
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

export type ReleaseRow = {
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
  runnerToken: string | null;
  jobHandle: string | null;
  runtimeAttemptID: string | null;
  attemptState: string;
  ended: boolean;
  artifacts: ReleaseArtifact[];
  dispatchIntended: boolean;
};

function nullableNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.length > 0 && Number.isFinite(Number(value)))
    return Number(value);
  return null;
}

function nullableString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

const releaseLocks = createKeyedQueue();

export function createReleaseAccessGrants(options: ReleaseControllerOptions) {
  const { database, forge, publication, secrets, runtime } = options;
  const access = options.access ?? createAccessController(database);

  function repository(url: string): ForgeRepository {
    return boundForgeRepositoryFromURL(
      url,
      options,
      () =>
        new CommandError("conflict", "Project does not identify the configured Forgejo repository"),
    );
  }

  async function project(projectID: string) {
    const [row] = await database.db
      .select({ repositoryURL: projectTable.repositoryUrl, branch: projectTable.defaultBranch })
      .from(projectTable)
      .where(eq(projectTable.id, projectID));
    if (!row) throw new CommandError("not-found", "Project not found");
    return { ...row, repository: repository(row.repositoryURL) };
  }

  function lock<T>(key: string, execute: (sql: ReleaseSQL) => Promise<T>): Promise<T> {
    return releaseLocks.run(`release:${key}`, () => execute(database.client));
  }

  async function authorizeIn(
    tx: DatabaseTransaction,
    userID: string,
    projectID: string,
    manage = false,
  ) {
    const caps = await projectAccessIn(tx, userID, projectID, true);
    if (manage && !caps.manage)
      throw new CommandError("forbidden", "Project Manager access required");
    if (!caps.develop) throw new CommandError("forbidden", "Developer access required");
  }

  async function authorize(sql: ReleaseSQL, userID: string, projectID: string, manage = false) {
    const caps = await projectAccessIn(sql, userID, projectID, false);
    if (manage && !caps.manage)
      throw new CommandError("forbidden", "Project Manager access required");
    if (!caps.develop) throw new CommandError("forbidden", "Developer access required");
  }

  async function record(id: string): Promise<ReleaseRow | undefined> {
    const [row] = await database.db
      .select({
        id: projectRelease.id,
        projectID: projectRelease.projectId,
        version: projectRelease.version,
        commitSHA: projectRelease.commitSha,
        notes: projectRelease.notes,
        state: projectRelease.state,
        contract: query<ReleaseRow["contract"]>`${projectRelease.contract}`,
        artifacts: query<ReleaseArtifact[]>`${projectRelease.artifacts}`,
        createdBy: projectRelease.createdBy,
        ended: query<boolean>`${projectRelease.endedAt} IS NOT NULL`,
        attempt: projectRelease.attempt,
      })
      .from(projectRelease)
      .where(and(eq(projectRelease.id, id), isNotNull(projectRelease.attempt)));
    if (!row?.attempt) return undefined;
    const payload = row.attempt;
    return {
      id: row.id,
      projectID: row.projectID,
      version: row.version,
      commitSHA: row.commitSHA,
      notes: row.notes,
      state: row.state,
      contract: row.contract,
      artifacts: row.artifacts,
      createdBy: row.createdBy,
      ended: row.ended,
      attemptID: nullableString(payload["id"]) ?? row.id,
      attemptState: nullableString(payload["state"]) ?? row.state,
      runID: nullableNumber(payload["runId"]),
      dispatchIntended: payload["dispatchIntendedAt"] != null,
      runnerID: nullableNumber(payload["runnerId"]),
      runnerUUID: nullableString(payload["runnerUuid"]),
      runnerToken: nullableString(payload["runnerToken"]),
      jobHandle: nullableString(payload["jobHandle"]),
      runtimeAttemptID: nullableString(payload["runtimeAttemptId"]),
    };
  }

  type ReleaseState = (typeof projectRelease.$inferSelect)["state"];

  async function updateRelease(
    releaseID: string,
    attemptID: string,
    mutate: (locked: {
      projectId: string;
      state: ReleaseState;
      attempt: Record<string, unknown> | null;
      matchingAttempt: Record<string, unknown> | null;
      now: string;
    }) => {
      attemptPatch?: Record<string, unknown>;
      release?: PgUpdateSetSource<typeof projectRelease>;
    } | null,
    before?: (tx: DatabaseTransaction) => Promise<void>,
  ) {
    await database.client.begin(async (tx) => {
      if (before) await before(tx);
      const db = drizzleTransaction(tx);
      const [locked] = await db
        .select({
          projectId: projectRelease.projectId,
          state: projectRelease.state,
          attempt: projectRelease.attempt,
        })
        .from(projectRelease)
        .where(eq(projectRelease.id, releaseID))
        .for("no key update");
      if (!locked) return;
      const now = new Date().toISOString();
      const matchingAttempt =
        locked.attempt && locked.attempt["id"] === attemptID ? locked.attempt : null;
      const outcome = mutate({
        projectId: locked.projectId,
        state: locked.state,
        attempt: locked.attempt,
        matchingAttempt,
        now,
      });
      if (!outcome) return;
      const nextAttempt =
        outcome.attemptPatch && matchingAttempt
          ? { ...matchingAttempt, ...outcome.attemptPatch, updatedAt: now }
          : locked.attempt;
      await db
        .update(projectRelease)
        .set({ ...outcome.release, attempt: nextAttempt })
        .where(eq(projectRelease.id, releaseID));
      await notifyReleaseInvalidation(tx, locked.projectId);
    });
  }

  function patchAttempt(
    releaseID: string,
    attemptID: string,
    patch:
      | Record<string, unknown>
      | ((attempt: Record<string, unknown>, now: string) => Record<string, unknown> | null),
    before?: (tx: DatabaseTransaction) => Promise<void>,
  ) {
    return updateRelease(
      releaseID,
      attemptID,
      ({ matchingAttempt, now }) => {
        if (!matchingAttempt) return null;
        const attemptPatch = typeof patch === "function" ? patch(matchingAttempt, now) : patch;
        return attemptPatch ? { attemptPatch } : null;
      },
      before,
    );
  }

  async function state(row: ReleaseRow, next: ReleaseState, failure: string | null = null) {
    await updateRelease(row.id, row.attemptID, ({ state: currentState }) => ({
      attemptPatch: { state: next },
      ...(currentState !== "published" ? { release: { state: next, failure } } : {}),
    }));
    row.state = next;
    row.attemptState = next;
  }

  function pruneReleaseGrants(grants: ReleaseAccessGrantRecord[]): ReleaseAccessGrantRecord[] {
    const active = grants.filter((g) => g.state !== "revoked");
    const revokedExternal = grants.filter((g) => g.state === "revoked" && g.scope !== "publish");
    const revokedPublish = grants.filter((g) => g.state === "revoked" && g.scope === "publish");
    return [...active, ...revokedExternal.slice(-50), ...revokedPublish.slice(-20)];
  }

  async function mutateProjectGrants<T>(
    projectID: string,
    tx: ReleaseDb | undefined,
    mutate: (
      grants: ReleaseAccessGrantRecord[],
    ) => { grants: ReleaseAccessGrantRecord[]; result: T } | { skip: true; result: T },
  ): Promise<T> {
    const run = async (db: ReleaseDb): Promise<T> => {
      const [row] = await db
        .select({ releaseGrants: projectTable.releaseGrants })
        .from(projectTable)
        .where(eq(projectTable.id, projectID))
        .for("no key update");
      if (!row) throw new CommandError("not-found", "Project not found");
      const outcome = mutate(row.releaseGrants);
      if ("skip" in outcome) return outcome.result;
      await db
        .update(projectTable)
        .set({ releaseGrants: pruneReleaseGrants(outcome.grants), updatedAt: query`now()` })
        .where(eq(projectTable.id, projectID));
      await notifyInvalidation(db, { projectId: projectID, scope: "releases" });
      return outcome.result;
    };
    return tx ? run(tx) : database.client.begin((t) => run(drizzleTransaction(t)));
  }

  function updateGrant(
    projectID: string,
    grantID: string,
    patch: Partial<ReleaseAccessGrantRecord>,
    tx?: ReleaseDb,
  ): Promise<ReleaseAccessGrantRecord | undefined> {
    return mutateProjectGrants(projectID, tx, (grants) => {
      let updated: ReleaseAccessGrantRecord | undefined;
      const stampedPatch = { updatedAt: new Date().toISOString(), ...patch };
      const next = grants.map((grant) => {
        if (grant.id !== grantID) return grant;
        updated = { ...grant, ...stampedPatch };
        return updated;
      });
      if (!updated) return { skip: true, result: undefined };
      if (
        updated.activeKey !== null &&
        next.some((g) => g.id !== grantID && g.activeKey === updated?.activeKey)
      ) {
        throw new CommandError("conflict", "Active release access grant already exists");
      }
      return { grants: next, result: updated };
    });
  }

  async function provisionGrant(projectID: string, id: string) {
    const [projectRow] = await database.db
      .select({
        repositoryURL: projectTable.repositoryUrl,
        releaseGrants: projectTable.releaseGrants,
      })
      .from(projectTable)
      .where(eq(projectTable.id, projectID));
    const grantRow = projectRow?.releaseGrants.find((g) => g.id === id);
    const grant = grantRow
      ? {
          projectID,
          username: grantRow.username,
          secretKey: grantRow.secretKey,
          scope: grantRow.scope,
        }
      : undefined;
    if (!projectRow || !grant || !secrets.configured)
      throw new CommandError("unavailable", "Release credential store is unavailable");
    const intended: ReleaseCredential = {
      username: grant.username,
      password: crypto.randomUUID() + crypto.randomUUID(),
    };
    let credential: ReleaseCredential | undefined;
    try {
      await secrets.create(grant.secretKey, intended);
      credential = intended;
    } catch {
      /* Already created or lost acknowledgement is recovered by reading the same secret identity. */
      credential = await secrets.read(grant.secretKey);
      if (!credential)
        throw new CommandError("unavailable", "Machine credential outcome is unconfirmed");
    }
    await publication.ensureMachine(credential.username, credential.password);
    const repo = repository(projectRow.repositoryURL);
    if (grant.scope === "git") await publication.gitGrant(repo, grant.username);
    else
      await publication.packageGrant(
        releasePackageOwner(grant.projectID),
        grant.username,
        grant.scope === "publish",
      );
    return { ...grant, ...credential, repository: repo };
  }

  async function grantIntent(
    projectID: string,
    userID: string,
    id: string,
    name: string,
    scope: "git" | "packages" | "publish",
    releaseID?: string,
    replacesID?: string,
  ) {
    const activeKey =
      scope === "publish" && releaseID ? `releases.access.publish:${releaseID}` : null;
    const now = new Date().toISOString();
    await mutateProjectGrants(projectID, undefined, (grants) => {
      if (grants.some((g) => g.id === id || (activeKey !== null && g.activeKey === activeKey))) {
        throw new CommandError("conflict", "Machine access command identity was already used");
      }
      const next: ReleaseAccessGrantRecord = {
        id,
        activeKey,
        state: "pending",
        name,
        scope,
        username: `fr-${id.replaceAll("-", "")}`,
        secretKey: `release-access/${projectID}/${id}`,
        createdBy: userID,
        releaseId: releaseID ?? null,
        replacesId: replacesID ?? null,
        tokenId: null,
        createdAt: now,
        updatedAt: now,
        completedAt: null,
        revokedAt: null,
      };
      return { grants: [...grants, next], result: undefined };
    });
  }

  async function revoke(projectID: string, id: string) {
    const target = await database.client.begin(async (tx) => {
      const db = drizzleTransaction(tx);
      const [row] = await db
        .select({
          repositoryURL: projectTable.repositoryUrl,
          releaseGrants: projectTable.releaseGrants,
        })
        .from(projectTable)
        .where(eq(projectTable.id, projectID))
        .for("no key update");
      const grantRow = row?.releaseGrants.find((g) => g.id === id);
      if (!row || !grantRow || grantRow.state === "revoked") return null;
      if (grantRow.state !== "revoking" || grantRow.activeKey !== null) {
        const now = new Date().toISOString();
        const next = row.releaseGrants.map((grant) =>
          grant.id === id
            ? { ...grant, state: "revoking" as const, activeKey: null, updatedAt: now }
            : grant,
        );
        await db
          .update(projectTable)
          .set({ releaseGrants: pruneReleaseGrants(next), updatedAt: query`now()` })
          .where(eq(projectTable.id, projectID));
        await notifyInvalidation(tx, { projectId: projectID, scope: "releases" });
      }
      return { username: grantRow.username, repo: repository(row.repositoryURL) };
    });
    if (!target) return;
    await publication.revokeMachine(target.repo, releasePackageOwner(projectID), target.username);
    const now = new Date().toISOString();
    await updateGrant(projectID, id, {
      state: "revoked",
      activeKey: null,
      completedAt: now,
      updatedAt: now,
      revokedAt: now,
    });
  }

  async function cleanup(row: ReleaseRow) {
    const grants = (await readProjectReleaseGrants(database.db, row.projectID)).filter(
      (g) => g.releaseId === row.id && g.state !== "revoked",
    );
    for (const grant of grants) await revoke(row.projectID, grant.id);
    if (row.runtimeAttemptID) await runtime.stop(row.runtimeAttemptID);
    if (row.runnerID) {
      const context = await project(row.projectID);
      await forge.deleteRunner(context.repository, row.runnerID);
    }
    await patchAttempt(row.id, row.attemptID, (_attempt, now) => ({
      cleanedAt: now,
      completedAt: now,
      runnerToken: null,
    }));
  }

  async function createAccessLocked(
    sql: ReleaseSQL,
    userID: string,
    projectID: string,
    command: z.output<typeof externalAccessInput>,
    replacesID?: string,
  ) {
    if (!secrets.configured || !publication.configuredAccess)
      throw new CommandError("unavailable", "Machine access is unavailable");
    const [existingRow] = await sql<{ projectID: string; grant: ReleaseAccessGrantRecord }[]>`
      SELECT p.id AS "projectID", g AS grant
      FROM kabiro.project p, jsonb_array_elements(p.release_grants) AS g
      WHERE g->>'id' = ${command.commandID}
      LIMIT 1
    `;
    if (existingRow) {
      if (
        existingRow.projectID !== projectID ||
        existingRow.grant.createdBy !== userID ||
        existingRow.grant.name !== command.name ||
        existingRow.grant.scope !== command.scope ||
        existingRow.grant.replacesId !== (replacesID ?? null)
      )
        throw new CommandError("conflict", "Machine access command identity was already used");
      return {
        id: command.commandID,
        username: existingRow.grant.username,
        token: null,
      };
    }
    await grantIntent(
      projectID,
      userID,
      command.commandID,
      command.name,
      command.scope,
      undefined,
      replacesID,
    );
    try {
      const credential = await provisionGrant(projectID, command.commandID);
      const token = await publication.issueToken(
        credential.repository,
        credential.username,
        credential.password,
        command.scope,
        command.commandID,
      );
      await sql.begin(async (tx) => {
        await authorizeIn(tx, userID, projectID, true);
        await updateGrant(
          projectID,
          command.commandID,
          { state: "active", tokenId: token.id },
          drizzleTransaction(tx),
        );
      });
      if (replacesID) await revoke(projectID, replacesID);
      return { id: command.commandID, username: credential.username, token: token.sha1 };
    } catch (cause) {
      await revoke(projectID, command.commandID).catch(
        reportFailure("Release access revocation failed after grant error"),
      );
      throw cause;
    }
  }

  async function createAccess(
    userID: string,
    projectID: string,
    input: z.input<typeof externalAccessInput>,
    replacesID?: string,
  ) {
    const command = externalAccessInput.parse(input);
    return lock(projectID, async (sql) => {
      await authorize(sql, userID, projectID, true);
      return createAccessLocked(sql, userID, projectID, command, replacesID);
    });
  }

  async function requireExternalGrant(db: ReleaseDb, projectID: string, id: string) {
    const grant = (await readProjectReleaseGrants(db, projectID)).find(
      (g) => g.id === id && g.scope !== "publish",
    );
    if (!grant) throw new CommandError("not-found", "Machine access not found");
    return grant;
  }

  async function rotateAccess(userID: string, projectID: string, id: string, commandID: string) {
    return lock(projectID, async (sql) => {
      await authorize(sql, userID, projectID, true);
      const previousRow = await requireExternalGrant(drizzleTransaction(sql), projectID, id);
      const command = externalAccessInput.parse({
        commandID,
        name: previousRow.name,
        scope: previousRow.scope as "git" | "packages",
      });
      return createAccessLocked(sql, userID, projectID, command, id);
    });
  }

  async function revokeAccess(userID: string, projectID: string, id: string) {
    return lock(projectID, async (sql) => {
      await authorize(sql, userID, projectID, true);
      await requireExternalGrant(drizzleTransaction(sql), projectID, id);
      await revoke(projectID, id);
    });
  }

  async function resolvePackagePullCredential(
    projectID: string,
    userID: string,
  ): Promise<{ username: string; password: string } | null> {
    if (!secrets.configured) return null;
    const rows = (await readProjectReleaseGrants(database.db, projectID))
      .filter((g) => g.state === "active")
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
      .slice(0, 10);

    for (const row of rows) {
      if (row.scope !== "packages") continue;
      if (!row.secretKey) continue;
      const cred = await secrets.read(row.secretKey).catch(() => undefined);
      if (cred?.username && (cred.token || cred.password)) {
        return { username: cred.username, password: cred.token || cred.password };
      }
    }

    if (!publication.configuredAccess) return null;
    try {
      const created = await createAccess(userID, projectID, {
        commandID: crypto.randomUUID(),
        name: "Kabiro Deploy Targets (auto)",
        scope: "packages",
      });
      if (created.username && created.token) {
        return { username: created.username, password: created.token };
      }
    } catch {
      /* Auto-provisioning requires PM authority or configured Forgejo; never block planning */
    }
    return null;
  }

  return {
    access,
    project,
    lock,
    authorize,
    record,
    state,
    updateRelease,
    patchAttempt,
    updateGrant,
    provisionGrant,
    grantIntent,
    revoke,
    cleanup,
    createAccess,
    rotateAccess,
    revokeAccess,
    resolvePackagePullCredential,
  };
}

export type ReleaseAccessGrants = ReturnType<typeof createReleaseAccessGrants>;
