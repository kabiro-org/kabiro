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
const FORGE_CONNECTION_KEY = "forge_connection";
const VERIFICATION_WORKFLOW_PATH = ".forgejo/workflows/kabiro-verification.yml";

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
      let protectedFiles: string | undefined;
      if (protectWorkflow !== undefined) {
        protectedFiles = protectWorkflow ? VERIFICATION_WORKFLOW_PATH : "";
      } else {
        const [unreadyImport] = await database.db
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
        if (!unreadyImport) protectedFiles = VERIFICATION_WORKFLOW_PATH;
      }
      await forge.protectBranch({
        owner,
        repository,
        branch,
        writers: [],
        merger: owner,
        ...(protectedFiles !== undefined ? { protectedFiles } : {}),
      });
    });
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
      await forgeKeyQueue.run(`forge-branch:${change.projectID}:${change.branch}`, () =>
        forge.protectBranch({
          owner,
          repository: change.repository,
          branch: change.branch,
          writers,
          merger: owner,
        }),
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
            eq(installationSetting.key, FORGE_CONNECTION_KEY),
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
        const accountBase = {
          userID,
          sourceID: connection.sourceID,
          email: person.email,
          name: person.name,
        };
        // Disable first, before grant removals. Enabled users remain prohibited until all grants agree.
        await forge.ensureAccount({ ...accountBase, enabled: false, suspended: person.allowed });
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
        const projects = everyProject.filter((p) => origins.has(new URL(p.repositoryURL).origin));
        await forge.removeAlternativeGrants(
          userID,
          projects.filter((p) => p.grant).map((p) => ({ owner, name: p.slug })),
        );
        for (const p of projects) {
          if (p.grant) {
            const repo = new URL(p.repositoryURL);
            if (
              repo.username ||
              repo.password ||
              repo.search ||
              repo.hash ||
              !origins.has(repo.origin) ||
              repo.pathname.replace(/\.git$/, "") !== `/${owner}/${p.slug}`
            )
              throw new Error("Kabiro Project repository differs from its recorded forge identity");
            await protectMain(p.id, p.slug, p.branch);
          }
          await forge.repositoryGrant(owner, p.slug, userID, p.grant);
        }
        if (person.allowed) await forge.ensureAccount({ ...accountBase, enabled: true });
      });
    },
  };
}

export function createForgeIdentityRoutes(options: {
  database: Database;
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
    if (path !== "/api/admin/forge/client" && path !== "/api/admin/forge/connection")
      return undefined;
    if (request.method !== "POST") return new Response(null, { status: 405 });
    await access.requireSystemManager(userID);
    await options.identity.requireFresh(request);
    const parsed = await readBoundedJSON(request, { maxBytes: 16 * 1024, timeoutMs: 10_000 });
    if (!parsed.ok) return json({ error: parsed.error }, parsed.status);
    const db = drizzleTransaction(options.database.client);

    if (path.endsWith("/client")) {
      const input = z
        .object({ redirectURI: z.url(), discoveryURL: z.url() })
        .strict()
        .parse(parsed.value);
      const cb = new URL(input.redirectURI);
      if (
        cb.origin !== options.forgeOrigin ||
        cb.pathname !== "/user/oauth2/Kabiro/callback" ||
        cb.username ||
        cb.password ||
        cb.search ||
        cb.hash
      )
        return json({ error: "Forge callback differs from this installation" }, 400);
      if (input.discoveryURL !== options.discoveryURL)
        return json({ error: "Forge discovery differs from this installation" }, 400);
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
      return json({
        clientID: await options.identity.ensureForgeClient(request.headers, input.redirectURI),
      });
    }

    const { sourceID } = z
      .object({ sourceID: z.number().int().positive() })
      .strict()
      .parse(parsed.value);
    const [intent] = await db
      .update(installationSetting)
      .set({
        state: "ready",
        payload: typedSQL`${installationSetting.payload} || ${JSON.stringify({
          sourceId: sourceID,
          observedAt: new Date().toISOString(),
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
