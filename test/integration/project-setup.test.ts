import { expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { desktopBackgroundKeys } from "#domain/interface";
import { createForgejoClient } from "#forge/forge";
import { createEnvironmentController } from "../../apps/kabiro/src/coding/environments/controller";
import type { StoredEnvironment } from "../../apps/kabiro/src/coding/environments/openbao";
import { createPlanningService } from "../../apps/kabiro/src/planning/board/service";
import { kabiroForgeSource } from "../../apps/kabiro/src/planning/knowledge/forge-source";
import { createProjectIn } from "../../apps/kabiro/src/planning/projects/creation";
import { requireSetupReady } from "../../apps/kabiro/src/platform/access/authority";
import { createProjectSetupController } from "../../apps/kabiro/src/platform/setup/controller";
import { createSetupReadiness } from "../../apps/kabiro/src/platform/setup/readiness";
import { starterFiles } from "../../apps/kabiro/src/platform/setup/starter";
import {
  createMemorySecrets,
  seedMember,
  seedProjectGraph,
  seedUser,
  sha,
  uid,
  withTempDir,
  withTestDb,
} from "../fixtures/integration-helpers";
import { controlledStarterInput, installControlledStarterCatalog } from "../fixtures/starter";

const requestUrl = (input: string | URL | Request) =>
  new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);

test(
  "project setup, deterministic inspection, environment secrets CAS/RBAC, and project background allowlist",
  () =>
    withTestDb(
      async (db) => {
        const adminID = await seedUser(db.client, {
          name: "Admin",
          email: "admin@setup.test",
          admin: true,
        });

        // 1. Starter project creation & duplicate slug rejection.
        await withTempDir("kabiro-setup-test-", async (dir) => {
          const configPath = join(dir, "native.json");
          await writeFile(
            configPath,
            JSON.stringify({
              deployment: "owned-test",
              runtime: { version: { attributes: [{ key: "architecture", value: "arm64" }] } },
            }),
          );
          const cleanupCatalog = await installControlledStarterCatalog(configPath);
          try {
            let [createdProjectID, repoCreated, filesCreated] = ["", false, false];
            const forge = createForgejoClient({
              apiURL: "https://forge.test/api/v1/",
              token: "owned-token",
              fetch: async (input, init) => {
                const { pathname } = requestUrl(input);
                const method = init?.method ?? "GET";
                if (method === "GET" && pathname.endsWith("/repos/kabiro/demo-app"))
                  return repoCreated
                    ? Response.json({
                        default_branch: "main",
                        empty: !filesCreated,
                        description: "",
                      })
                    : new Response("not found", { status: 404 });
                if (method === "POST" && pathname.endsWith("/user/repos")) {
                  repoCreated = true;
                  return Response.json({ default_branch: "main", empty: true });
                }
                if (method === "GET" && pathname.includes("/branches/main"))
                  return filesCreated
                    ? Response.json({ name: "main", commit: { id: sha("a") } })
                    : new Response("not found", { status: 404 });
                if (method === "POST" && pathname.includes("/contents")) {
                  filesCreated = true;
                  return Response.json({ commit: { sha: sha("a") } }, { status: 201 });
                }
                return new Response(`unexpected ${method} ${pathname}`, { status: 500 });
              },
            });
            const controller = createProjectSetupController({
              database: db,
              forge,
              forgeOwner: "kabiro",
              forgeOrigin: "https://forge.test",
              importOrigins: ["https://github.com"],
              createProjectIn,
              onCreated: async (id) => {
                createdProjectID = id;
              },
            });
            const req = {
              name: "Demo App",
              slug: "demo-app",
              kind: "starter" as const,
            };
            const created = await controller.create(adminID, req);
            expect(created.projectID).toBe(createdProjectID);
            await expect(controller.create(adminID, req)).rejects.toThrow("slug already exists");
          } finally {
            cleanupCatalog();
          }
        });

        // 2. Deterministic inspection gates execution until ready.
        const { projectId: projectID } = await seedProjectGraph(db.client, {
          existingUserId: adminID,
          repositoryUrl: "https://forge.test/kabiro/import-app",
        });
        const files = new Map<string, string>([["package.json", '{"name":"app"}']]);
        let head = sha("b");
        const forge = createForgejoClient({
          apiURL: "https://forge.test/api/v1/",
          token: "owned-token",
          fetch: async (input, init) => {
            const { pathname } = requestUrl(input);
            if (pathname.includes("/branch_protections"))
              return init?.method === "GET" ? Response.json([]) : Response.json({});
            if (/\/repos\/kabiro\/[^/]+$/.test(pathname))
              return Response.json({ default_branch: "main", empty: false });
            if (pathname.includes("/branches/main"))
              return Response.json({ name: "main", commit: { id: head } });
            if (pathname.includes("/git/trees/"))
              return Response.json({
                tree: [...files.keys()].map((path) => ({
                  path,
                  type: "blob",
                  sha: head,
                  size: 16,
                })),
                truncated: false,
              });
            if (pathname.includes("/contents/")) {
              const content = files.get(decodeURIComponent(pathname.split("/contents/")[1] ?? ""));
              return content !== undefined
                ? Response.json({
                    content: Buffer.from(content).toString("base64"),
                    encoding: "base64",
                    sha: head,
                  })
                : new Response("missing", { status: 404 });
            }
            return new Response("unexpected", { status: 500 });
          },
        });
        const stored = new Map<string, StoredEnvironment>();
        const secrets = createMemorySecrets(stored);
        const environments = createEnvironmentController(db, secrets);
        const readiness = createSetupReadiness({
          database: db,
          environments,
          signingKey: "test-signing-secret",
          forge,
          forgeURL: "https://forge.test/api/v1/",
          forgeOwner: "kabiro",
          resolveForgeSource: kabiroForgeSource,
          ensureHook: async (pid) => {
            await db.client`UPDATE kabiro.project SET wiki_hook_state = 'ready' WHERE id = ${pid}`;
          },
          generateWiki: async () => ({ id: uid() }),
          ensurePreview: async () => ({ id: uid() }),
        });
        await readiness.ensureProjectReady(projectID, adminID, false);
        await expect(requireSetupReady(db.db, projectID)).rejects.toThrow("Confirm this Project");
        expect((await readiness.inspection.start(projectID, adminID)).state).toBe("failed");
        for (const f of await starterFiles(controlledStarterInput)) files.set(f.path, f.content);
        head = sha("c");
        expect((await readiness.inspection.start(projectID, adminID)).state).toBe("complete");
        await expect(requireSetupReady(db.db, projectID)).resolves.toBeUndefined();

        // 3. Environment secrets masking/CAS/RBAC and Project background allowlist.
        const [developer, contributor, outsider] = [
          await seedUser(db.client, { name: "Dev" }),
          await seedUser(db.client, { name: "Contrib" }),
          await seedUser(db.client, { name: "Outsider" }),
        ];
        await seedMember(db.client, projectID, developer, {
          role: "developer",
          updatedBy: adminID,
        });
        await seedMember(db.client, projectID, contributor, {
          role: "product-contributor",
          updatedBy: adminID,
        });
        const envInput = {
          version: 0,
          variables: [
            { name: "API_KEY", value: "secret-runtime-value", runtime: true, verification: false },
          ],
        };
        await expect(
          environments.save(projectID, developer, "development", envInput),
        ).rejects.toThrow("Manager");
        await expect(environments.get(projectID, outsider, "development")).rejects.toThrow(
          "not found",
        );
        await expect(environments.get(projectID, contributor, "development")).rejects.toThrow(
          "Developer",
        );
        const saved = await environments.save(projectID, adminID, "development", envInput);
        expect([saved.version, JSON.stringify(saved).includes("secret-runtime-value")]).toEqual([
          1,
          false,
        ]);
        const race = await Promise.allSettled([
          environments.save(projectID, adminID, "development", {
            ...envInput,
            version: 1,
          }),
          environments.save(projectID, adminID, "development", {
            ...envInput,
            version: 1,
          }),
        ]);
        expect(race.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);

        const planning = createPlanningService(db);
        const setBg = async (u: string, key: (typeof desktopBackgroundKeys)[number]) =>
          planning.setProjectBackground(u, { projectId: projectID, desktopBackgroundKey: key });
        await setBg(adminID, "gulf-of-marseille");
        expect((await planning.listProjects(developer)).projects[0]?.desktopBackgroundKey).toBe(
          "gulf-of-marseille",
        );
        await expect(setBg(adminID, "https://example.invalid/art.jpg" as never)).rejects.toThrow(
          "artwork",
        );
        await expect(setBg(developer, "grand-canal-venice")).rejects.toThrow("Project Manager");
      },
      { endTimeout: 2 },
    ),
  60_000,
);
