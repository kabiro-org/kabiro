import { and, eq, exists, isNotNull, isNull, or, sql as typedSQL } from "drizzle-orm";
import { z } from "zod";
import { type createDatabase, drizzleTransaction } from "#db/client";
import {
  authUser,
  change as changeTable,
  installationSetting,
  projectMembership,
  project as projectTable,
} from "#db/schema";
import { type createForgejoAccess, forgeUsername } from "#forge/access";
import { createKeyedQueue } from "../../shared/singleflight";
import { reportFailure } from "../server/failure-log";
import { json, readBoundedJSON } from "../server/http";
import { createAccessController } from "./controller";
import type { createIdentityConfiguration } from "./identity-configuration";

type Database = ReturnType<typeof createDatabase>;

const forgeKeyQueue = createKeyedQueue();

export function createForgeAccessReconciliation(options: {
  database: Database;
  forge: ReturnType<typeof createForgejoAccess>;
  owner: string;
  origin: string;
  publicOrigin: string;
}) {
  const { database, forge, owner } = options;
  const origins = new Set([new URL(options.origin).origin, new URL(options.publicOrigin).origin]);
  async function protectMain(
    projectID: string,
    repository: string,
    branch: string,
    protectWorkflow?: boolean,
  ) {
    await forgeKeyQueue.run(`forge-branch:${projectID}:${branch}`, async () => {
      if (protectWorkflow !== undefined) {
        await forge.protectBranch({
          owner,
          repository,
          branch,
          writers: [],
          merger: owner,
          protectedFiles: protectWorkflow ? ".forgejo/workflows/kabiro-verification.yml" : "",
        });
        return;
      }
      const db = database.db;
      const [unreadyImport] = await db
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
        ...(unreadyImport ? {} : { protectedFiles: ".forgejo/workflows/kabiro-verification.yml" }),
      });
    });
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

  return {
    protectMain,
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
      await forgeKeyQueue.run(`forge-branch:${change.projectID}:${change.branch}`, async () => {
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
      await forgeKeyQueue.run(`forge-account:${userID}`, async () => {
        const db = database.db;
        const [person] = await db
          .select({
            email: authUser.email,
            name: authUser.name,
            isAdmin: typedSQL<boolean>`${authUser.administratorSince} IS NOT NULL`,
            allowed: typedSQL<boolean>`${and(
              isNull(authUser.disabledAt),
              isNull(authUser.directoryDisabledAt),
              or(
                isNotNull(authUser.administratorSince),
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
          .where(eq(authUser.id, userID));
        if (!person) throw new Error("Kabiro account access is unavailable");
        const existing = await forge.readAccount(forgeUsername(userID));
        if (!person.allowed && !existing) return;
        // Disable first, before grant removals. Enabled users remain prohibited until all grants agree.
        await forge.ensureAccount({
          userID,
          sourceID: connection.sourceID,
          email: person.email,
          name: person.name,
          enabled: false,
          suspended: person.allowed,
        });
        const everyProject = await db
          .select({
            id: projectTable.id,
            slug: projectTable.slug,
            repositoryURL: projectTable.repositoryUrl,
            branch: projectTable.defaultBranch,
            grant: typedSQL<boolean>`${person.allowed} and (${person.isAdmin} or ${exists(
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
            )})`,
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
        if (!person.allowed) return;
        await forge.ensureAccount({
          userID,
          sourceID: connection.sourceID,
          email: person.email,
          name: person.name,
          enabled: true,
        });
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
        })}::text::jsonb`,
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
    await options.reconcile().catch(reportFailure("Forge access reconciliation remains pending"));
    return new Response(null, { status: 204 });
  };
}
