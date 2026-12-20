import { expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createForgejoClient } from "#forge/forge";
import { createEnvironmentController } from "../../apps/kabiro/src/coding/environments/controller";
import type { StoredEnvironment } from "../../apps/kabiro/src/coding/environments/openbao";
import { kabiroForgeSource } from "../../apps/kabiro/src/planning/knowledge/forge-source";
import { createProjectIn } from "../../apps/kabiro/src/planning/projects/creation";
import { requireSetupReady } from "../../apps/kabiro/src/platform/access/authority";
import { createProjectSetupController } from "../../apps/kabiro/src/platform/setup/controller";
import { createSetupInspection } from "../../apps/kabiro/src/platform/setup/inspection";
import { createSetupReadiness } from "../../apps/kabiro/src/platform/setup/readiness";
import { starterFiles } from "../../apps/kabiro/src/platform/setup/starter";
import {
  createMemorySecrets,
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
  "project setup creates starter idempotently and deterministic inspection gates execution until ready",
  () =>
    withTestDb(
      async (db) => {
        const adminID = await seedUser(db.client, {
          name: "Admin",
          email: "admin@setup.test",
          admin: true,
        });

        // 1. Starter project creation & commandID replay.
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
              commandID: uid(),
              name: "Demo App",
              slug: "demo-app",
              kind: "starter" as const,
            };
            const created = await controller.create(adminID, req);
            expect([
              created.projectID,
              created.slug,
              (await controller.create(adminID, req)).projectID,
            ]).toEqual([createdProjectID, "demo-app", created.projectID]);
          } finally {
            cleanupCatalog();
          }
        });

        // 2. Deterministic inspection reports missing files with Orchestrator handover and gates execution until ready.
        const { projectId: projectID } = await seedProjectGraph(db.client, {
          existingUserId: adminID,
          repositoryUrl: "https://forge.test/kabiro/import-app",
        });
        const files = new Map<string, string>([["package.json", '{"name":"app"}']]);
        let head = sha("b");
        const forge = createForgejoClient({
          apiURL: "https://forge.test/api/v1/",
          token: "owned-token",
          fetch: async (input) => {
            const { pathname } = requestUrl(input);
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
        const readiness = createSetupReadiness({
          database: db,
          environments: createEnvironmentController(
            db,
            createMemorySecrets(new Map<string, StoredEnvironment>()),
          ),
          signingKey: "test-signing-secret",
          protection: async () => {},
          hook: async () => {},
          wiki: async () => uid(),
          preview: async () => uid(),
        });
        await readiness.ensureProjectReady(projectID, adminID, false);
        await expect(requireSetupReady(db.db, projectID)).rejects.toThrow("Confirm this Project");

        const inspection = createSetupInspection({
          database: db,
          forge,
          forgeURL: "https://forge.test/api/v1/",
          forgeOwner: "kabiro",
          resolveForgeSource: kabiroForgeSource,
          ready: (pid, uidVal) => readiness.markConfigurationReady(pid, uidVal),
        });
        const missing = await inspection.start(projectID, adminID, uid());
        expect([missing.state, missing.failure?.includes("Orchestrator")]).toEqual([
          "failed",
          true,
        ]);

        for (const f of await starterFiles(controlledStarterInput)) files.set(f.path, f.content);
        head = sha("c");
        const complete = await inspection.start(projectID, adminID, uid());
        expect([complete.state, complete.failure]).toEqual(["complete", null]);
        await expect(requireSetupReady(db.db, projectID)).resolves.toBeUndefined();
        const tasks = await readiness.status(projectID, adminID);
        expect([
          tasks.find((t) => t.task === "configuration")?.state,
          tasks.find((t) => t.task === "protection")?.state,
        ]).toEqual(["ready", "ready"]);
      },
      { endTimeout: 2 },
    ),
  60_000,
);
