import { expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { desktopBackgroundKeys } from "#domain/interface";
import { createForgejoClient } from "#forge/forge";
import { createEnvironmentController } from "../../apps/kabiro/src/coding/environments/controller";
import type { StoredEnvironment } from "../../apps/kabiro/src/coding/environments/openbao";
import { createPlanningService } from "../../apps/kabiro/src/planning/board/service";
import { createProjectSetupController } from "../../apps/kabiro/src/platform/setup/controller";
import {
  createMemorySecrets,
  seedMember,
  seedProjectGraph,
  seedUser,
  sha,
  withTempDir,
  withTestDb,
} from "../fixtures/integration-helpers";
import { eventually } from "../fixtures/kabiro-process";
import { installControlledStarterCatalog } from "../fixtures/starter";

const requestUrl = (input: string | URL | Request) =>
  new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);

test.each(["starter", "import"] as const)(
  "setup never adopts or deletes an unmarked empty %s repository",
  (kind) =>
    withTestDb(async (db) => {
      const adminID = await seedUser(db.client, { admin: true });
      const mutations: string[] = [];
      const forge = createForgejoClient({
        apiURL: "https://forge.test/api/v1/",
        token: "owned-token",
        fetch: async (_input, init) => {
          const method = init?.method ?? "GET";
          if (method !== "GET") mutations.push(method);
          return Response.json({ default_branch: "main", empty: true, description: "" });
        },
      });
      const controller = createProjectSetupController({
        database: db,
        forge,
        forgeOwner: "kabiro",
        forgeOrigin: "https://forge.test",
        importOrigins: ["https://github.com"],
      });
      await expect(
        controller.create(adminID, {
          name: "Existing",
          slug: "existing",
          kind,
          ...(kind === "import" ? { sourceURL: "https://github.com/owner/repo.git" } : {}),
        }),
      ).rejects.toThrow("already exists");
      expect(mutations).toEqual([]);
    }),
  30_000,
);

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

        const { projectId: projectID } = await seedProjectGraph(db.client, {
          existingUserId: adminID,
          repositoryUrl: "https://forge.test/kabiro/import-app",
        });
        const stored = new Map<string, StoredEnvironment>();
        const secrets = createMemorySecrets(stored);
        const environments = createEnvironmentController(db, secrets);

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

test(
  "admin-configurable self-hosted Git hosts, validated Factory Readiness, serialized setup tickets, and secret diffing",
  () =>
    withTestDb(async (db) => {
      const adminID = await seedUser(db.client, { admin: true });
      const storedEnv = new Map<string, StoredEnvironment>();
      const environments = createEnvironmentController(db, createMemorySecrets(storedEnv));
      const startedTickets: string[] = [];
      let failStart = true;
      let migrated = false;

      const repoFiles: Record<string, string> = {
        "package.json": '{"name":"corp-app"}',
        ".env.example":
          "KABIRO_OTEL_ENDPOINT=\nWRITE_GATES_MODE=off\nDATABASE_URL=\nSTRIPE_KEY=your_stripe_key\n",
        ".kabiro/system.json": "{not-valid-json",
      };

      const forge = createForgejoClient({
        apiURL: "https://forge.test/api/v1/",
        token: "owned-token",
        fetch: async (input, init) => {
          const { pathname } = requestUrl(input);
          const method = init?.method ?? "GET";
          if (method === "GET" && pathname.endsWith("/repos/kabiro/corp-app"))
            return migrated
              ? Response.json({ default_branch: "main", empty: false, description: "" })
              : new Response("not found", { status: 404 });
          if (method === "POST" && pathname.endsWith("/repos/migrate")) {
            migrated = true;
            return Response.json({ default_branch: "main", empty: false });
          }
          if (method === "GET" && pathname.includes("/branches/main"))
            return Response.json({ name: "main", commit: { id: sha("b") } });
          if (method === "GET" && pathname.includes("/git/trees/"))
            return Response.json({
              tree: Object.keys(repoFiles).map((path) => ({ path, type: "blob" })),
              truncated: false,
            });
          if (method === "GET" && pathname.includes("/contents/")) {
            const rel = decodeURIComponent(pathname.split("/contents/")[1] ?? "");
            const content = repoFiles[rel];
            return content !== undefined
              ? Response.json({
                  type: "file",
                  encoding: "base64",
                  content: Buffer.from(content).toString("base64"),
                })
              : new Response("not found", { status: 404 });
          }
          if (method === "POST" && pathname.includes("/branch_protections"))
            return Response.json({}, { status: 201 });
          return new Response(`unexpected ${method} ${pathname}`, { status: 500 });
        },
      });

      const controller = createProjectSetupController({
        database: db,
        forge,
        forgeOwner: "kabiro",
        forgeOrigin: "https://forge.test",
        importOrigins: ["https://github.com"],
        environments,
        startSetupTicket: async (_uid, ticketID) => {
          if (failStart) throw new Error("No AI model configured yet");
          startedTickets.push(ticketID);
        },
      });

      // Custom host initially rejected, then approved by admin.
      const before = await controller.getImportHosts(adminID);
      expect(before.allowed).toEqual(["https://github.com"]);
      const updated = await controller.saveImportHosts(adminID, {
        origins: ["https://git.corp.internal"],
      });
      expect(updated.allowed).toEqual(["https://github.com", "https://git.corp.internal"]);

      const created = await controller.create(adminID, {
        name: "Corp App",
        slug: "corp-app",
        kind: "import",
        sourceURL: "https://git.corp.internal/platform/corp-app.git",
        importToken: "corp-secret-pat",
        autoSetup: true,
      });

      // Missing .env.example secrets defer auto-start cleanly without burning tokens.
      expect(created.setupTicketID).toBeDefined();
      expect(created.setupStarted).toBe(false);

      const readiness1 = await controller.readiness(adminID, created.projectID);
      expect(readiness1.ready).toBe(false);
      expect(readiness1.stage).toBe("planning");
      expect(readiness1.configErrors.map((e) => e.path)).toEqual([".kabiro/system.json"]);
      expect(readiness1.missingSecretNames).toEqual(["DATABASE_URL", "STRIPE_KEY"]);
      expect(readiness1.setupTicket).toEqual(
        expect.objectContaining({
          id: created.setupTicketID,
          active: false,
        }),
      );

      // Explicit start when no AI model is configured records startError honestly.
      const deferred = await controller.startFactorySetup(adminID, created.projectID);
      expect(deferred.started).toBe(false);
      expect(deferred.startError).toBe("No AI model configured yet");
      expect(deferred.readiness.setupTicket?.startError).toBe("No AI model configured yet");

      // Partial secret config updates missingSecretNames accurately.
      await environments.save(created.projectID, adminID, "development", {
        version: 0,
        variables: [{ name: "DATABASE_URL", value: "pg://1", runtime: true, verification: true }],
      });
      const readiness2 = await controller.readiness(adminID, created.projectID);
      expect(readiness2.missingSecretNames).toEqual(["STRIPE_KEY"]);

      // Concurrent setup retries serialize cleanly and reuse the exact same setup Ticket.
      failStart = false;
      const [rA, rB] = await Promise.all([
        controller.startFactorySetup(adminID, created.projectID),
        controller.startFactorySetup(adminID, created.projectID),
      ]);
      expect(rA.ticketID).toBe(created.setupTicketID);
      expect(rB.ticketID).toBe(created.setupTicketID);
      expect(rA.started).toBe(true);
      expect(startedTickets.length).toBeGreaterThanOrEqual(1);
    }),
  30_000,
);

test(
  "personal starter sandbox lazy provisioning, admin ExecutionPolicy enforcement, idempotency, and disable gate",
  () =>
    withTestDb(async (db) => {
      const adminID = await seedUser(db.client, { admin: true });
      const employeeID = await seedUser(db.client, { name: "Employee", admin: false });

      await withTempDir("kabiro-sandbox-test-", async (dir) => {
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
          let repoCreated = false;
          let filesCreated = false;
          const forge = createForgejoClient({
            apiURL: "https://forge.test/api/v1/",
            token: "owned-token",
            fetch: async (input, init) => {
              const { pathname } = requestUrl(input);
              const method = init?.method ?? "GET";
              if (method === "GET" && pathname.includes("/branches/main"))
                return filesCreated
                  ? Response.json({ name: "main", commit: { id: sha("c") } })
                  : new Response("not found", { status: 404 });
              if (method === "GET" && pathname.includes("/repos/kabiro/sandbox-"))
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
              if (method === "POST" && pathname.includes("/contents")) {
                filesCreated = true;
                return Response.json({ commit: { sha: sha("c") } }, { status: 201 });
              }
              if (method === "POST" && pathname.includes("/branch_protections"))
                return Response.json({}, { status: 201 });
              return new Response(`unexpected ${method} ${pathname}`, { status: 500 });
            },
          });

          const sandboxEnvMem = new Map<string, StoredEnvironment>();
          const environments = createEnvironmentController(db, createMemorySecrets(sandboxEnvMem));
          const controller = createProjectSetupController({
            database: db,
            forge,
            forgeOwner: "kabiro",
            forgeOrigin: "https://forge.test",
            importOrigins: ["https://github.com"],
            environments,
            signingKey: "sandbox-signing-key",
          });

          // Admin configures tighter sandbox limits.
          const savedPolicy = await controller.savePersonalSandboxPolicy(adminID, {
            enabled: true,
            policy: {
              sandboxes: 1,
              monthlyTokens: 1_500_000,
              computeTier: "small",
              egressHosts: [],
            },
          });
          expect(savedPolicy.policy.monthlyTokens).toBe(1_500_000);
          await expect(controller.getPersonalSandboxPolicy(employeeID)).rejects.toThrow(
            "System Manager",
          );

          // Non-admin lazily provisions their own isolated Starter sandbox (idempotent on double-call).
          const [first, second] = await Promise.all([
            controller.openPersonalSandbox(employeeID, "de"),
            controller.openPersonalSandbox(employeeID, "de"),
          ]);
          expect(first.projectID).toBe(second.projectID);
          expect(first.name).toBe("My Sandbox");
          expect([first.created, second.created].sort()).toEqual([false, true]);

          // Verify 3 localized Linear-style Starter Tickets (1 inbox + 2 ready, zero "OpenCode" mentions).
          await eventually(
            () =>
              db.client<{ state: string; title: string; current_content: string | null }[]>`
                SELECT state, title, current_content FROM kabiro.ticket
                WHERE project_id = ${first.projectID}
                ORDER BY created_at ASC
              `,
            (rows) => rows.length === 3,
            "3 sandbox starter tickets seeded",
          );
          const seeded = await db.client<
            { state: string; title: string; current_content: string | null }[]
          >`
            SELECT state, title, current_content FROM kabiro.ticket
            WHERE project_id = ${first.projectID}
            ORDER BY created_at ASC
          `;
          expect(seeded.map((r) => r.state).sort()).toEqual(["inbox", "ready", "ready"]);
          expect(seeded.some((r) => r.title.includes("Cmd+K"))).toBe(true);
          expect(
            seeded.every(
              (r) => !/opencode/i.test(r.title) && !/opencode/i.test(r.current_content ?? ""),
            ),
          ).toBe(true);

          // Verify strict RBAC (manageProject: false) and stamped ExecutionPolicy.
          const [membership] = await db.client<{ role: string; manage_project: boolean }[]>`
            SELECT role, manage_project FROM kabiro.project_membership
            WHERE project_id = ${first.projectID} AND user_id = ${employeeID}
          `;
          expect(membership).toEqual({ role: "developer", manage_project: false });

          const [projRow] = await db.client<
            { execution_policy: { policy: { monthlyTokens: number } } }[]
          >`
            SELECT execution_policy FROM kabiro.project WHERE id = ${first.projectID}
          `;
          expect(projRow?.execution_policy.policy.monthlyTokens).toBe(1_500_000);

          // Admin disables personal sandboxes -> blocked cleanly.
          await controller.savePersonalSandboxPolicy(adminID, {
            enabled: false,
            policy: savedPolicy.policy,
          });
          await expect(controller.openPersonalSandbox(employeeID)).rejects.toThrow("disabled");

          // deleteProject enforces Project Manager auth, destroys workspaces/secrets/repo, and cascades DB cleanly.
          await expect(controller.deleteProject(employeeID, first.projectID)).rejects.toThrow(
            "Project Manager",
          );
          const destroyedWorkspaces: string[] = [];
          const removedSecrets: string[] = [];
          const deletedRepos: string[] = [];
          const stagingRefreshes: string[] = [];
          const envSecrets = {
            ...createMemorySecrets(sandboxEnvMem),
            delete: async (key: string) => {
              removedSecrets.push(key);
              sandboxEnvMem.delete(key);
            },
          };
          const envCtrl = createEnvironmentController(db, envSecrets, {
            onMainPreviewUpdated: (pid) => {
              stagingRefreshes.push(pid);
            },
          });
          const curPreviewEnv = await envCtrl.get(first.projectID, adminID, "main-preview");
          await envCtrl.save(first.projectID, adminID, "main-preview", {
            version: curPreviewEnv.version,
            variables: [{ name: "API_SECRET", value: "s1", runtime: true, verification: false }],
          });
          expect(stagingRefreshes).toEqual([first.projectID]);

          const deleteForge = createForgejoClient({
            apiURL: "https://forge.test/api/v1/",
            token: "owned-token",
            fetch: async (input, init) => {
              const { pathname } = requestUrl(input);
              if ((init?.method ?? "GET") === "DELETE" && pathname.includes("/repos/")) {
                deletedRepos.push(pathname);
                return new Response(null, { status: 204 });
              }
              return new Response("not found", { status: 404 });
            },
          });
          const deleteCtrl = createProjectSetupController({
            database: db,
            forge: deleteForge,
            forgeOwner: "kabiro",
            forgeOrigin: "https://forge.test",
            importOrigins: [],
            environmentSecrets: envSecrets,
            destroyProjectWorkspaces: async (pid, afterDestroy) => {
              destroyedWorkspaces.push(pid);
              await afterDestroy?.();
            },
          });
          await expect(deleteCtrl.deleteProject(adminID, first.projectID)).resolves.toEqual({
            deleted: true,
          });
          expect(destroyedWorkspaces).toEqual([first.projectID]);
          expect(removedSecrets.length).toBe(2);
          expect(deletedRepos.length).toBe(1);
          const remaining = await db.client`
            SELECT id FROM kabiro.project WHERE id = ${first.projectID}
          `;
          expect(remaining).toHaveLength(0);
          const remainingTickets = await db.client`
            SELECT id FROM kabiro.ticket WHERE project_id = ${first.projectID}
          `;
          expect(remainingTickets).toHaveLength(0);
        } finally {
          cleanupCatalog();
        }
      });
    }),
  30_000,
);

test(
  "Kaniko work-image build pushes to Forgejo OCI registry, pins @sha256 digest on branch PR, and revokes machine user",
  () =>
    withTestDb(async (db) => {
      const adminID = await seedUser(db.client, { admin: true });
      const contributorID = await seedUser(db.client, { name: "Contrib", admin: false });
      const { projectId } = await seedProjectGraph(db.client, {
        existingUserId: adminID,
        repositoryUrl: "https://forge.test/kabiro/polyglot-app",
      });
      await seedMember(db.client, projectId, contributorID, {
        role: "product-contributor",
        updatedBy: adminID,
      });

      const baseSha = sha("d");
      const builtDigest = `sha256:${"e".repeat(64)}`;
      const events: string[] = [];
      let committedSystemJson = "";
      let buildBranchExists = false;
      const buildStarted = Promise.withResolvers<void>();
      const finishBuild = Promise.withResolvers<void>();

      const forge = createForgejoClient({
        apiURL: "https://forge.test/api/v1/",
        token: "owned-token",
        fetch: async (input, init) => {
          const { pathname } = requestUrl(input);
          const method = init?.method ?? "GET";
          if (method === "GET" && pathname.endsWith("/repos/kabiro/polyglot-app"))
            return Response.json({ default_branch: "main", empty: false, description: "" });
          if (method === "GET" && pathname.includes("/branches/main"))
            return Response.json({ name: "main", commit: { id: baseSha } });
          if (method === "GET" && pathname.includes("/contents/.kabiro/images/work/Dockerfile"))
            return Response.json({
              type: "file",
              encoding: "base64",
              content: Buffer.from("FROM golang:1.24-alpine\n").toString("base64"),
            });
          if (method === "GET" && pathname.includes("/contents/.kabiro/system.json"))
            return new Response("not found", { status: 404 });
          if (method === "GET" && pathname.includes("/branches/kabiro"))
            return buildBranchExists
              ? Response.json({
                  name: `kabiro/work-image-${baseSha.slice(0, 7)}`,
                  commit: { id: baseSha },
                })
              : new Response("not found", { status: 404 });
          if (method === "POST" && pathname.endsWith("/branches")) {
            buildBranchExists = true;
            return Response.json(
              { name: `kabiro/work-image-${baseSha.slice(0, 7)}`, commit: { id: baseSha } },
              { status: 201 },
            );
          }
          if (method === "POST" && pathname.endsWith("/contents")) {
            const body = JSON.parse(String(init?.body ?? "{}")) as {
              files?: Array<{ path: string; content: string }>;
            };
            const sysFile = body.files?.find((f) => f.path === ".kabiro/system.json");
            if (sysFile)
              committedSystemJson = Buffer.from(sysFile.content, "base64").toString("utf8");
            return Response.json({ commit: { sha: sha("f") } }, { status: 201 });
          }
          if (method === "POST" && pathname.endsWith("/pulls"))
            return Response.json(
              {
                number: 7,
                state: "open",
                html_url: "https://git.factory.test/kabiro/polyglot-app/pulls/7",
                base: { ref: "main" },
                head: { ref: `kabiro/work-image-${baseSha.slice(0, 7)}`, sha: sha("f") },
              },
              { status: 201 },
            );
          return new Response(`unexpected ${method} ${pathname}`, { status: 500 });
        },
      });

      const publication = {
        configuredAccess: true,
        ensureMachine: async (u: string) => {
          events.push(`ensure:${u}`);
          return 1;
        },
        packageGrant: async (owner: string, u: string) => {
          events.push(`grant:${owner}:${u}`);
        },
        grantRepoRead: async (_repo: unknown, u: string) => {
          events.push(`repo-read:${u}`);
        },
        revokeRepoRead: async (_repo: unknown, u: string) => {
          events.push(`repo-revoke:${u}`);
        },
        revokeMachine: async (owner: string, u: string) => {
          events.push(`revoke:${owner}:${u}`);
        },
      };

      const controller = createProjectSetupController({
        database: db,
        forge,
        forgeOwner: "kabiro",
        forgeOrigin: "https://forge.test",
        forgePublicURL: "https://git.factory.test",
        importOrigins: ["https://github.com"],
        publication: publication as never,
        kanikoImage: `gcr.io/kaniko-project/executor@sha256:${"a".repeat(64)}`,
        executeWorkImageBuild: async (ctx) => {
          events.push(`build:${ctx.destination.taggedRef}`);
          buildStarted.resolve();
          await finishBuild.promise;
        },
        probeFetch: (async (input: string | URL | Request) => {
          const u = String(input);
          if (u.includes("/v2/token")) return Response.json({ token: "oci-token" });
          return new Response(null, {
            status: 200,
            headers: { "docker-content-digest": builtDigest },
          });
        }) as unknown as typeof fetch,
      });

      await expect(controller.buildWorkImage(contributorID, projectId)).rejects.toThrow(
        "Developer access required",
      );

      const pendingBuild = controller.buildWorkImage(adminID, projectId);
      await buildStarted.promise;
      const reconciliations = [
        controller.reconcileWorkImage(projectId),
        controller.reconcileWorkImage(projectId),
      ];
      finishBuild.resolve();
      const [result] = await Promise.all([pendingBuild, ...reconciliations]);
      expect(result.digest).toBe(builtDigest);
      expect(result.image).toContain(`@${builtDigest}`);
      expect(result.pullRequestUrl).toContain("/pulls/7");
      expect(committedSystemJson).toContain(builtDigest);
      expect(events.some((e) => e.startsWith("ensure:wi-"))).toBe(true);
      expect(events.some((e) => e.startsWith("grant:"))).toBe(true);
      expect(events.some((e) => e.startsWith("build:"))).toBe(true);
      expect(events.filter((e) => e.startsWith("build:"))).toHaveLength(1);
      expect(events.at(-1)?.startsWith("revoke:")).toBe(true);

      // Failure during packageGrant still revokes the newly created machine account.
      buildBranchExists = false;
      const failEvents: string[] = [];
      const failingController = createProjectSetupController({
        database: db,
        forge,
        forgeOwner: "kabiro",
        forgeOrigin: "https://forge.test",
        forgePublicURL: "https://git.factory.test",
        importOrigins: ["https://github.com"],
        publication: {
          configuredAccess: true,
          ensureMachine: async (u: string) => {
            failEvents.push(`ensure:${u}`);
            return 1;
          },
          packageGrant: async () => {
            throw new Error("grant failed");
          },
          grantRepoRead: async () => {},
          revokeRepoRead: async () => {},
          revokeMachine: async (_o: string, u: string) => {
            failEvents.push(`revoke:${u}`);
          },
        } as never,
        kanikoImage: `gcr.io/kaniko-project/executor@sha256:${"a".repeat(64)}`,
        executeWorkImageBuild: async () => {},
      });
      await expect(failingController.buildWorkImage(adminID, projectId)).rejects.toThrow(
        "grant failed",
      );
      expect(failEvents.some((e) => e.startsWith("ensure:"))).toBe(true);
      expect(failEvents.some((e) => e.startsWith("revoke:"))).toBe(true);
    }),
  30_000,
);
