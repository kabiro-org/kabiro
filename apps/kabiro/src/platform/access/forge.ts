import { and, asc, eq, exists, isNotNull, isNull, or, sql as typedSQL } from "drizzle-orm";
import { z } from "zod";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import {
  accountAccess,
  authUser,
  change as changeTable,
  installationSetting,
  projectMembership,
  project as projectTable,
} from "#db/schema";
import { type createForgejoAccess, forgeUsername } from "#forge/access";
import { reportFailure } from "../server/failure-log";
import { json, readBoundedJSON } from "../server/http";
import { createAccessController } from "./controller";
import type { createIdentityConfiguration } from "./identity-configuration";

type Database = ReturnType<typeof createDatabase>;

const forgeKeyLocks = new Map<string, Promise<void>>();

async function withForgeKeyLock<T>(key: string, run: () => Promise<T>): Promise<T> {
  const previous = forgeKeyLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => gate);
  forgeKeyLocks.set(key, tail);
  await previous;
  try {
    return await run();
  } finally {
    release();
    if (forgeKeyLocks.get(key) === tail) forgeKeyLocks.delete(key);
  }
}

export function createForgeAccessReconciliation(options: {
  database: Database;
  forge: ReturnType<typeof createForgejoAccess>;
  owner: string;
  origin: string;
  publicOrigin: string;
}) {
  const { database, forge, owner } = options;
  const origins = new Set([new URL(options.origin).origin, new URL(options.publicOrigin).origin]);
  async function protectMain(projectID: string, repository: string, branch: string) {
    await withForgeKeyLock(`forge-branch:${projectID}:${branch}`, async () => {
      const db = database.db;
      const [setup] = await db
        .select({ id: projectTable.id })
        .from(projectTable)
        .where(
          and(
            eq(projectTable.id, projectID),
            typedSQL`${projectTable.setupState}->'repositoryIntent'->>'kind' = 'import'`,
            typedSQL`${projectTable.setupState}->'repositoryIntent'->>'state' = 'committed'`,
            typedSQL`(${projectTable.setupReadiness}->'configuration'->>'state') IS DISTINCT FROM 'ready'`,
          ),
        )
        .limit(1);
      await forge.protectBranch({
        owner,
        repository,
        branch,
        writers: [],
        merger: owner,
        // Initial setup owns the missing workflow's exact confirmed creation.
        // Do not race that merge by adding its file rule before setup is ready.
        // Omitting the field preserves existing rules; it never clears protection.
        ...(setup ? {} : { protectedFiles: ".forgejo/workflows/kabiro-verification.yml" }),
      });
    });
  }

  async function verifyForgePermissions(
    transaction: DatabaseTransaction,
    userID: string,
    allowed: boolean,
    expectedGrants: ReadonlyArray<{ id: string; grant: boolean }>,
  ) {
    const db = drizzleTransaction(transaction);
    const [access] = await db
      .select({
        disabledAt: accountAccess.disabledAt,
        directoryDisabledAt: accountAccess.directoryDisabledAt,
        administratorSince: accountAccess.administratorSince,
      })
      .from(accountAccess)
      .where(eq(accountAccess.userId, userID))
      .for("share");
    const memberships = await db
      .select({ projectId: projectMembership.projectId, role: projectMembership.role })
      .from(projectMembership)
      .where(eq(projectMembership.userId, userID))
      .orderBy(asc(projectMembership.projectId), asc(projectMembership.userId))
      .for("share");
    const active = Boolean(access && !access.disabledAt && !access.directoryDisabledAt);
    const isAdmin = Boolean(access?.administratorSince);
    const developerProjects = new Set(
      memberships.filter((row) => row.role === "developer").map((row) => row.projectId),
    );
    const currentAllowed = active && (isAdmin || developerProjects.size > 0);
    const grantsMatch = expectedGrants.every(
      (project) =>
        (currentAllowed && (isAdmin || developerProjects.has(project.id))) === project.grant,
    );
    return currentAllowed === allowed && grantsMatch;
  }

  function assertValidGrantRepository(repositoryURL: string, slug: string) {
    const repository = new URL(repositoryURL);
    if (
      repository.username ||
      repository.password ||
      repository.search ||
      repository.hash ||
      !origins.has(repository.origin) ||
      repository.pathname.replace(/\.git$/, "") !== `/${owner}/${slug}`
    )
      throw new Error("Kabiro Project repository differs from its recorded forge identity");
  }

  async function reconcileProjectGrant(
    userID: string,
    project: { id: string; slug: string; repositoryURL: string; branch: string; grant: boolean },
  ) {
    if (project.grant) assertValidGrantRepository(project.repositoryURL, project.slug);
    if (project.grant) await protectMain(project.id, project.slug, project.branch);
    await forge.repositoryGrant(owner, project.slug, userID, project.grant);
  }

  async function finalizeReconciledAccount(
    userID: string,
    sourceID: number,
    person: { email: string; name: string; allowed: boolean },
    expectedGrants: ReadonlyArray<{ id: string; grant: boolean }>,
  ) {
    // Pre-check under the policy lock, run the external Forge HTTP RPC outside any DB
    // transaction, then re-verify under the policy lock before accepting the final state.
    await database.client.begin(async (transaction) => {
      const unchanged = await verifyForgePermissions(
        transaction,
        userID,
        person.allowed,
        expectedGrants,
      );
      if (!unchanged) throw new Error("Forge permissions changed during reconciliation");
    });
    await forge.ensureAccount({
      userID,
      sourceID,
      ...person,
      enabled: person.allowed,
    });
    const unchanged = await database.client.begin((transaction) =>
      verifyForgePermissions(transaction, userID, person.allowed, expectedGrants),
    );
    if (!unchanged) {
      if (person.allowed) {
        await forge
          .ensureAccount({
            userID,
            sourceID,
            ...person,
            enabled: false,
          })
          .catch((cause) => console.error("[kabiro] Forge account rollback failed:", cause));
      }
      throw new Error("Forge permissions changed during reconciliation");
    }
  }

  return {
    async protectChange(changeID: string, writers: readonly string[]) {
      const [change] = await database.db
        .select({
          projectID: changeTable.projectId,
          repository: projectTable.slug,
          branch: changeTable.branchName,
        })
        .from(changeTable)
        .innerJoin(projectTable, eq(projectTable.id, changeTable.projectId))
        .where(eq(changeTable.id, changeID));
      if (!change) throw new Error("Forge Change branch is unavailable");
      await withForgeKeyLock(`forge-branch:${change.projectID}:${change.branch}`, async () => {
        await forge.protectBranch({
          owner,
          repository: change.repository,
          branch: change.branch,
          writers,
          merger: owner,
        });
      });
    },
    async reconcile(userID: string) {
      const [connection] = await database.db
        .select({
          sourceID: typedSQL<number>`(${installationSetting.payload}->>'sourceId')::integer`,
        })
        .from(installationSetting)
        .where(
          and(
            eq(installationSetting.key, "forge_connection"),
            eq(installationSetting.state, "ready"),
          ),
        );
      if (!connection) return;
      await withForgeKeyLock(`forge-account:${userID}`, async () => {
        const db = database.db;
        const systemManager = exists(
          db
            .select({ userId: accountAccess.userId })
            .from(accountAccess)
            .where(
              and(eq(accountAccess.userId, userID), isNotNull(accountAccess.administratorSince)),
            ),
        );
        const [person] = await db
          .select({
            email: authUser.email,
            name: authUser.name,
            allowed: typedSQL<boolean>`${and(
              isNull(accountAccess.disabledAt),
              isNull(accountAccess.directoryDisabledAt),
              or(
                systemManager,
                exists(
                  db
                    .select({ userId: projectMembership.userId })
                    .from(projectMembership)
                    .where(
                      and(
                        eq(projectMembership.userId, userID),
                        eq(projectMembership.role, "developer"),
                      ),
                    ),
                ),
              ),
            )}`,
          })
          .from(authUser)
          .innerJoin(accountAccess, eq(accountAccess.userId, authUser.id))
          .where(eq(authUser.id, userID));
        if (!person) throw new Error("Kabiro account access is unavailable");
        const existing = await forge.readAccount(forgeUsername(userID));
        if (!person.allowed && !existing) return;
        // Disable first, before grant removals. Enabled users remain prohibited until all grants agree.
        await forge.ensureAccount({
          userID,
          sourceID: connection.sourceID,
          ...person,
          enabled: false,
          suspended: person.allowed,
        });
        const everyProject = await db
          .select({
            id: projectTable.id,
            slug: projectTable.slug,
            repositoryURL: projectTable.repositoryUrl,
            branch: projectTable.defaultBranch,
            grant: typedSQL<boolean>`${person.allowed} and ${or(
              systemManager,
              exists(
                db
                  .select({ userId: projectMembership.userId })
                  .from(projectMembership)
                  .where(
                    and(
                      eq(projectMembership.projectId, projectTable.id),
                      eq(projectMembership.userId, userID),
                      eq(projectMembership.role, "developer"),
                    ),
                  ),
              ),
            )}`,
          })
          .from(projectTable)
          .orderBy(projectTable.id);
        // A Project hosted elsewhere has no repository here to grant on. It must not stop the
        // grants of the Projects that are.
        const projects = everyProject.filter((project) =>
          origins.has(new URL(project.repositoryURL).origin),
        );
        await forge.removeAlternativeGrants(
          userID,
          projects
            .filter((project) => project.grant)
            .map((project) => ({ owner, name: project.slug })),
        );
        for (const project of projects) {
          await reconcileProjectGrant(userID, project);
        }
        await finalizeReconciledAccount(userID, connection.sourceID, person, projects);
      });
    },
  };
}

const FORGE_CONNECTION_KEY = "forge_connection";

export function createForgeIdentityRoutes(options: {
  database: ReturnType<typeof createDatabase>;
  identity: Pick<ReturnType<typeof createIdentityConfiguration>, "ensureForgeClient"> & {
    requireFresh: (request: Request) => Promise<unknown>;
  };
  forgeOrigin: string;
  discoveryURL: string;
  reconcile: () => Promise<void>;
}) {
  const access = createAccessController(options.database);
  return async (request: Request, userID: string): Promise<Response | undefined> => {
    const path = new URL(request.url).pathname;
    if (!["/api/admin/forge/client", "/api/admin/forge/connection"].includes(path))
      return undefined;
    if (request.method !== "POST") return new Response(null, { status: 405 });
    await access.requireSystemManager(userID);
    await options.identity.requireFresh(request);
    if (path.endsWith("/client")) {
      const parsed = await readBoundedJSON(request, { maxBytes: 16 * 1024, timeoutMs: 10_000 });
      if (!parsed.ok) return json({ error: parsed.error }, parsed.status);
      const input = z
        .object({ redirectURI: z.url(), discoveryURL: z.url() })
        .strict()
        .parse(parsed.value);
      const callback = new URL(input.redirectURI);
      if (
        callback.origin !== options.forgeOrigin ||
        callback.pathname !== "/user/oauth2/Kabiro/callback" ||
        callback.username ||
        callback.password ||
        callback.search ||
        callback.hash
      )
        return json({ error: "Forge callback differs from this installation" }, 400);
      if (input.discoveryURL !== options.discoveryURL)
        return json({ error: "Forge discovery differs from this installation" }, 400);
      // Record the native source identity before creating its OAuth client.
      const db = drizzleTransaction(options.database.client);
      await db
        .insert(installationSetting)
        .values({
          key: FORGE_CONNECTION_KEY,
          state: "create-intended",
          updatedBy: userID,
          payload: {
            sourceName: "Kabiro",
            discoveryUrl: input.discoveryURL,
            redirectUri: input.redirectURI,
            sourceId: null,
            intendedBy: userID,
            observedAt: null,
          },
        })
        .onConflictDoNothing({ target: installationSetting.key });
      const [intent] = await db
        .select({
          discoveryURL: typedSQL<string>`${installationSetting.payload}->>'discoveryUrl'`,
          redirectURI: typedSQL<string>`${installationSetting.payload}->>'redirectUri'`,
        })
        .from(installationSetting)
        .where(eq(installationSetting.key, FORGE_CONNECTION_KEY));
      if (
        !intent ||
        intent.discoveryURL !== input.discoveryURL ||
        intent.redirectURI !== input.redirectURI
      )
        return json({ error: "Forge connection identity differs from its intent" }, 409);
      const clientID = await options.identity.ensureForgeClient(request.headers, input.redirectURI);
      return json({ clientID });
    }
    const parsed = await readBoundedJSON(request, { maxBytes: 16 * 1024, timeoutMs: 10_000 });
    if (!parsed.ok) return json({ error: parsed.error }, parsed.status);
    const { sourceID } = z
      .object({ sourceID: z.number().int().positive() })
      .strict()
      .parse(parsed.value);
    const db = drizzleTransaction(options.database.client);
    const observedAt = new Date().toISOString();
    const [intent] = await db
      .update(installationSetting)
      .set({
        state: "ready",
        payload: typedSQL`${installationSetting.payload} || ${JSON.stringify({
          sourceId: sourceID,
          observedAt,
        })}::jsonb`,
        updatedBy: userID,
        updatedAt: typedSQL`now()`,
      })
      .where(
        and(
          eq(installationSetting.key, FORGE_CONNECTION_KEY),
          or(
            typedSQL`(${installationSetting.payload}->>'sourceId') IS NULL`,
            typedSQL`(${installationSetting.payload}->>'sourceId') = ${String(sourceID)}`,
          ),
        ),
      )
      .returning({ key: installationSetting.key });
    if (!intent) return json({ error: "Forge source differs from its intended identity" }, 409);
    await options.database.client`
      UPDATE kabiro.account_access
      SET revocation = jsonb_build_object(
        'state', 'pending',
        'version', COALESCE((revocation->>'version')::bigint, 0) + 1,
        'processedVersion', COALESCE((revocation->>'processedVersion')::bigint, 0),
        'updatedAt', now()::text,
        'completedAt', NULL
      )`;
    // Native connection readiness is separate from retained per-account reconciliation.
    // Failed accounts remain prohibited and the durable worker retries their intent.
    await options.reconcile().catch(reportFailure("Forge access reconciliation remains pending"));
    return new Response(null, { status: 204 });
  };
}
