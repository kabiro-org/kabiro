import { and, eq, exists, isNotNull, isNull, notExists, or, sql as typedSQL } from "drizzle-orm";
import { z } from "zod";
import {
  type createDatabase,
  type DatabaseTransaction,
  drizzleTransaction,
  withAdvisoryLock,
} from "#db/client";
import {
  accountAccess,
  authUser,
  change as changeTable,
  installationSetting,
  operation,
  projectMembership,
  project as projectTable,
} from "#db/schema";
import { type createForgejoAccess, forgeUsername } from "#forge/access";
import { reportFailure } from "../server/failure-log";
import { json, readBoundedJSON } from "../server/http";
import { createAccessController } from "./controller";
import type { createIdentityConfiguration } from "./identity-configuration";

type Database = ReturnType<typeof createDatabase>;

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
    const branchScope = `${projectID}:${branch}`;
    const branchKey = `forge.branch:${branchScope}`;
    await withAdvisoryLock(
      database,
      `forge-branch:${projectID}:${branch}`,
      async (sql) => {
        const db = drizzleTransaction(sql);
        await db
          .insert(operation)
          .values({
            id: crypto.randomUUID(),
            kind: "forge.branch",
            scopeType: "project_branch",
            scopeId: branchScope,
            idempotencyKey: branchKey,
            state: "intended",
            payload: { projectId: projectID, branch, writers: [], merger: owner },
          })
          .onConflictDoNothing({ target: operation.idempotencyKey });
        const [setup] = await db
          .select({ id: operation.id })
          .from(operation)
          .where(
            and(
              eq(operation.kind, "projects.repository_intent"),
              eq(operation.scopeType, "project"),
              eq(operation.scopeId, projectID),
              eq(operation.idempotencyKey, `projects.repository_intent:${projectID}`),
              typedSQL`(${operation.payload}->>'kind') = 'import'`,
              eq(operation.state, "committed"),
              notExists(
                db
                  .select({ id: projectTable.id })
                  .from(projectTable)
                  .where(
                    and(
                      eq(projectTable.id, projectID),
                      typedSQL`${projectTable.setupReadiness}->'configuration'->>'state' = 'ready'`,
                    ),
                  ),
              ),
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
        await db
          .update(operation)
          .set({
            state: "confirmed",
            result: { confirmed: true },
            completedAt: typedSQL`now()`,
            updatedAt: typedSQL`now()`,
          })
          .where(
            and(
              eq(operation.idempotencyKey, branchKey),
              typedSQL`${operation.payload}->'writers' = '[]'::jsonb`,
              typedSQL`${operation.payload}->>'merger' = ${owner}`,
            ),
          );
      },
      { hash: "64" },
    );
  }

  async function verifyForgePermissions(
    transaction: DatabaseTransaction,
    userID: string,
    allowed: boolean,
  ) {
    await transaction`SELECT pg_advisory_xact_lock(hashtextextended('kabiro-account-policy',0))`;
    const db = drizzleTransaction(transaction);
    await db
      .select({ userId: accountAccess.userId })
      .from(accountAccess)
      .where(eq(accountAccess.userId, userID))
      .for("share");
    await db
      .select({ userId: projectMembership.userId })
      .from(projectMembership)
      .where(eq(projectMembership.userId, userID))
      .for("share");
    const [current] = await transaction<{ same: boolean; allowed: boolean }[]>`SELECT NOT EXISTS(
          SELECT 1 FROM kabiro.project project
          JOIN kabiro.operation intent
            ON intent.kind='forge.grant'
           AND intent.scope_type='project_user'
           AND intent.idempotency_key='forge.grant:' || project.id::text || ':' || ${userID}
          WHERE intent.payload->'desired' IS DISTINCT FROM to_jsonb(
            EXISTS(SELECT 1 FROM kabiro.account_access WHERE user_id=${userID} AND disabled_at IS NULL AND directory_disabled_at IS NULL)
            AND (EXISTS(SELECT 1 FROM kabiro.account_access WHERE user_id=${userID} AND administrator_since IS NOT NULL) OR EXISTS(SELECT 1 FROM kabiro.project_membership WHERE project_id=project.id AND user_id=${userID} AND role='developer')))) AS same,
          EXISTS(SELECT 1 FROM kabiro.account_access WHERE user_id=${userID} AND disabled_at IS NULL AND directory_disabled_at IS NULL)
            AND (EXISTS(SELECT 1 FROM kabiro.account_access WHERE user_id=${userID} AND administrator_since IS NOT NULL) OR EXISTS(SELECT 1 FROM kabiro.project_membership WHERE user_id=${userID} AND role='developer')) AS allowed`;
    return { db, unchanged: Boolean(current?.same && current.allowed === allowed) };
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
    db: ReturnType<typeof drizzleTransaction>,
    userID: string,
    project: { id: string; slug: string; repositoryURL: string; branch: string; grant: boolean },
  ) {
    if (project.grant) assertValidGrantRepository(project.repositoryURL, project.slug);
    const grantScope = `${project.id}:${userID}`;
    const grantKey = `forge.grant:${grantScope}`;
    await db
      .insert(operation)
      .values({
        id: crypto.randomUUID(),
        kind: "forge.grant",
        scopeType: "project_user",
        scopeId: grantScope,
        idempotencyKey: grantKey,
        state: "intended",
        payload: { projectId: project.id, userId: userID, desired: project.grant },
      })
      .onConflictDoUpdate({
        target: operation.idempotencyKey,
        set: {
          state: "intended",
          payload: { projectId: project.id, userId: userID, desired: project.grant },
          result: null,
          error: null,
          completedAt: null,
          updatedAt: typedSQL`now()`,
        },
      });
    if (project.grant) await protectMain(project.id, project.slug, project.branch);
    await forge.repositoryGrant(owner, project.slug, userID, project.grant);
    await db
      .update(operation)
      .set({
        state: "confirmed",
        result: typedSQL`jsonb_build_object('confirmed', ${operation.payload}->'desired')`,
        completedAt: typedSQL`now()`,
        updatedAt: typedSQL`now()`,
      })
      .where(
        and(
          eq(operation.idempotencyKey, grantKey),
          typedSQL`${operation.payload}->'desired' = ${JSON.stringify(project.grant)}::jsonb`,
        ),
      );
  }

  async function finalizeReconciledAccount(
    userID: string,
    sourceID: number,
    accountKey: string,
    person: { email: string; name: string; allowed: boolean },
  ) {
    // Pre-check under the policy lock, run the external Forge HTTP RPC outside any DB
    // transaction, then re-verify under the policy lock before committing the final state.
    await database.client.begin(async (transaction) => {
      const { unchanged } = await verifyForgePermissions(transaction, userID, person.allowed);
      if (!unchanged) throw new Error("Forge permissions changed during reconciliation");
    });
    const observedID = await forge.ensureAccount({
      userID,
      sourceID,
      ...person,
      enabled: person.allowed,
    });
    const committed = await database.client.begin(async (transaction) => {
      const { db, unchanged } = await verifyForgePermissions(transaction, userID, person.allowed);
      if (!unchanged) return false;
      await db
        .update(operation)
        .set({
          state: person.allowed ? "ready" : "disabled",
          result: { forgeUserId: observedID ?? null },
          completedAt: typedSQL`now()`,
          updatedAt: typedSQL`now()`,
        })
        .where(eq(operation.activeKey, accountKey));
      return true;
    });
    if (!committed) {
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
      const branchScope = `${change.projectID}:${change.branch}`;
      const branchKey = `forge.branch:${branchScope}`;
      await withAdvisoryLock(
        database,
        `forge-branch:${branchScope}`,
        async (sql) => {
          const db = drizzleTransaction(sql);
          await db
            .insert(operation)
            .values({
              id: crypto.randomUUID(),
              kind: "forge.branch",
              scopeType: "project_branch",
              scopeId: branchScope,
              idempotencyKey: branchKey,
              state: "intended",
              payload: {
                projectId: change.projectID,
                branch: change.branch,
                writers: [...writers],
                merger: owner,
              },
            })
            .onConflictDoUpdate({
              target: operation.idempotencyKey,
              set: {
                state: "intended",
                payload: typedSQL`jsonb_set(${operation.payload}, '{writers}', ${JSON.stringify([...writers])}::jsonb)`,
                result: null,
                error: null,
                completedAt: null,
                updatedAt: typedSQL`now()`,
              },
            });
          await forge.protectBranch({
            owner,
            repository: change.repository,
            branch: change.branch,
            writers,
            merger: owner,
          });
          await db
            .update(operation)
            .set({
              state: "confirmed",
              result: { confirmed: true },
              completedAt: typedSQL`now()`,
              updatedAt: typedSQL`now()`,
            })
            .where(eq(operation.idempotencyKey, branchKey));
        },
        { hash: "64" },
      );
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
      await withAdvisoryLock(
        database,
        `forge-account:${userID}`,
        async (sql) => {
          const db = drizzleTransaction(sql);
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
          const accountKey = `forge.account:${userID}`;
          const username = forgeUsername(userID);
          const [previous] = await db
            .select({ id: operation.id })
            .from(operation)
            .where(eq(operation.activeKey, accountKey));
          if (!person.allowed && !previous) return;
          await db
            .insert(operation)
            .values({
              id: crypto.randomUUID(),
              kind: "forge.account",
              scopeType: "user",
              scopeId: userID,
              idempotencyKey: `forge.account:${username}`,
              activeKey: accountKey,
              state: "create-intended",
              payload: { username, sourceId: connection.sourceID },
            })
            .onConflictDoNothing();
          const [intended] = await db
            .select({ payload: operation.payload })
            .from(operation)
            .where(eq(operation.activeKey, accountKey));
          if (
            intended?.payload["username"] !== username ||
            intended?.payload["sourceId"] !== connection.sourceID
          )
            throw new Error("Forge account intent changed identity");
          // Disable first, before grant removals. Enabled users remain prohibited until all grants agree.
          const existing = await forge.readAccount(forgeUsername(userID));
          if (existing || person.allowed)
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
            await reconcileProjectGrant(db, userID, project);
          }
          await finalizeReconciledAccount(userID, connection.sourceID, accountKey, person);
        },
        { hash: "64" },
      );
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
      INSERT INTO kabiro.operation(
        id, kind, scope_type, scope_id, idempotency_key, active_key, state, payload, updated_at
      )
      SELECT
        gen_random_uuid(),
        'access.revocation',
        'user',
        user_id::text,
        'access.revocation:' || user_id::text,
        NULL,
        'pending',
        jsonb_build_object('userId', user_id::text, 'version', 1, 'processedVersion', 0),
        now()
      FROM kabiro.account_access
      ON CONFLICT (idempotency_key) DO UPDATE SET
        state = 'pending',
        payload = jsonb_set(
          kabiro.operation.payload,
          '{version}',
          to_jsonb(((kabiro.operation.payload->>'version')::bigint + 1))
        ),
        completed_at = NULL,
        updated_at = now()`;
    // Native connection readiness is separate from retained per-account reconciliation.
    // Failed accounts remain prohibited and the durable worker retries their intent.
    await options.reconcile().catch(reportFailure("Forge access reconciliation remains pending"));
    return new Response(null, { status: 204 });
  };
}
