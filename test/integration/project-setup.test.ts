import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createForgejoClient } from "#forge/forge";
import { createEnvironmentController } from "../../apps/kabiro/src/coding/environments/controller";
import type {
  EnvironmentSecrets,
  StoredEnvironment,
} from "../../apps/kabiro/src/coding/environments/openbao";
import { kabiroForgeSource } from "../../apps/kabiro/src/planning/knowledge/forge-source";
import { createProjectIn } from "../../apps/kabiro/src/planning/projects/creation";
import { createProjectSetupController } from "../../apps/kabiro/src/platform/setup/controller";
import { requireSetupReady } from "../../apps/kabiro/src/platform/setup/execution-gate";
import { createSetupInspection } from "../../apps/kabiro/src/platform/setup/inspection";
import { createSetupReadiness } from "../../apps/kabiro/src/platform/setup/readiness";
import { starterFiles } from "../../apps/kabiro/src/platform/setup/starter";
import {
  seedProjectGraph,
  seedUser,
  type TestDb,
  uid,
  withTestDb,
} from "../fixtures/integration-helpers";
import { controlledStarterInput, installControlledStarterCatalog } from "../fixtures/starter";

const withDb = <T>(run: (db: TestDb) => Promise<T>) => withTestDb(run, { endTimeout: 2 });

const requestUrl = (input: string | URL | Request) =>
  new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);

function fakeEnvStore(): EnvironmentSecrets {
  const store = new Map<string, StoredEnvironment>();
  return {
    configured: true,
    read: async (key: string) => store.get(key),
    create: async (key: string, value: StoredEnvironment) => {
      store.set(key, value);
    },
  };
}

describe("project setup integration", () => {
  test(
    "creates starter project synchronously with idempotent commandID replay",
    () =>
      withDb(async (db) => {
        const dir = await mkdtemp(join(tmpdir(), "kabiro-setup-test-"));
        const configPath = join(dir, "native.json");
        await writeFile(
          configPath,
          JSON.stringify({
            deployment: "owned-test",
            runtime: {
              version: { attributes: [{ key: "architecture", value: "arm64" }] },
            },
          }),
        );
        const cleanupCatalog = await installControlledStarterCatalog(configPath);
        try {
          const adminID = uid();
          await seedUser(db.client, {
            id: adminID,
            name: "Admin",
            email: "admin@setup.test",
            admin: true,
          });
          let createdProjectID = "";
          let repoCreated = false;
          let filesCreated = false;

          const forge = createForgejoClient({
            apiURL: "https://forge.test/api/v1/",
            token: "owned-token",
            fetch: async (input, init) => {
              const url = requestUrl(input);
              const method = init?.method ?? "GET";
              if (method === "GET" && url.pathname.endsWith("/repos/kabiro/demo-app")) {
                return repoCreated
                  ? Response.json({ default_branch: "main", empty: !filesCreated, description: "" })
                  : new Response("not found", { status: 404 });
              }
              if (method === "POST" && url.pathname.endsWith("/user/repos")) {
                repoCreated = true;
                return Response.json({ default_branch: "main", empty: true });
              }
              if (method === "GET" && url.pathname.includes("/branches/main")) {
                return filesCreated
                  ? Response.json({ name: "main", commit: { id: "a".repeat(40) } })
                  : new Response("not found", { status: 404 });
              }
              if (method === "POST" && url.pathname.includes("/contents")) {
                filesCreated = true;
                return Response.json({ commit: { sha: "a".repeat(40) } }, { status: 201 });
              }
              return new Response(`unexpected ${method} ${url.pathname}`, { status: 500 });
            },
          });

          const controller = createProjectSetupController({
            database: db,
            forge,
            forgeOwner: "kabiro",
            forgeOrigin: "https://forge.test",
            importOrigins: ["https://github.com"],
            createProjectIn,
            onCreated: async (projectID) => {
              createdProjectID = projectID;
            },
          });

          const commandID = uid();
          const created = await controller.create(adminID, {
            commandID,
            name: "Demo App",
            slug: "demo-app",
            kind: "starter",
          });
          expect(created.projectID).toBe(createdProjectID);
          expect(created.slug).toBe("demo-app");

          const replayed = await controller.create(adminID, {
            commandID,
            name: "Demo App",
            slug: "demo-app",
            kind: "starter",
          });
          expect(replayed.projectID).toBe(created.projectID);
        } finally {
          cleanupCatalog();
          await rm(dir, { recursive: true, force: true });
        }
      }),
    60_000,
  );

  test(
    "deterministic inspection reports missing files with Orchestrator handover and gates execution until ready",
    () =>
      withDb(async (db) => {
        const adminID = uid();
        await seedUser(db.client, {
          id: adminID,
          name: "Admin",
          email: "inspect@setup.test",
          admin: true,
        });
        const { projectId: projectID } = await seedProjectGraph(db.client, {
          existingUserId: adminID,
          repositoryUrl: "https://forge.test/kabiro/import-app",
        });
        const files = new Map<string, string>([["package.json", '{"name":"app"}']]);
        let sha = "b".repeat(40);
        const forge = createForgejoClient({
          apiURL: "https://forge.test/api/v1/",
          token: "owned-token",
          fetch: async (input) => {
            const url = requestUrl(input);
            if (url.pathname.includes("/branches/main"))
              return Response.json({ name: "main", commit: { id: sha } });
            if (url.pathname.includes("/git/trees/")) {
              return Response.json({
                tree: [...files.keys()].map((path) => ({ path, type: "blob", sha, size: 16 })),
                truncated: false,
              });
            }
            if (url.pathname.includes("/contents/")) {
              const rel = decodeURIComponent(url.pathname.split("/contents/")[1] ?? "");
              const content = files.get(rel);
              return content !== undefined
                ? Response.json({
                    content: Buffer.from(content).toString("base64"),
                    encoding: "base64",
                    sha,
                  })
                : new Response("missing", { status: 404 });
            }
            return new Response("unexpected", { status: 500 });
          },
        });

        const envs = createEnvironmentController(db, fakeEnvStore(), "test-signing-secret");
        const readiness = createSetupReadiness({
          database: db,
          environments: envs,
          signingKey: "test-signing-secret",
          protection: async () => {},
          hook: async () => {},
          wiki: async () => uid(),
          preview: async () => uid(),
        });
        await readiness.ensureProjectReady(projectID, adminID, false);
        await expect(requireSetupReady(db.client, projectID)).rejects.toThrow(
          "Confirm this Project",
        );

        const inspection = createSetupInspection({
          database: db,
          forge,
          forgeURL: "https://forge.test/api/v1/",
          forgeOwner: "kabiro",
          resolveForgeSource: kabiroForgeSource,
          ready: (pid, uidVal) => readiness.markConfigurationReady(pid, uidVal),
        });

        const missing = await inspection.start(projectID, adminID, uid());
        expect(missing.state).toBe("failed");
        expect(missing.failure).toContain("Orchestrator");

        for (const f of await starterFiles(controlledStarterInput)) files.set(f.path, f.content);
        sha = "c".repeat(40);

        const complete = await inspection.start(projectID, adminID, uid());
        expect(complete.state).toBe("complete");
        expect(complete.failure).toBeNull();
        await expect(requireSetupReady(db.client, projectID)).resolves.toBeUndefined();

        const tasks = await readiness.status(projectID, adminID);
        expect(tasks.find((t) => t.task === "configuration")?.state).toBe("ready");
        expect(tasks.find((t) => t.task === "protection")?.state).toBe("ready");
      }),
    60_000,
  );
});
