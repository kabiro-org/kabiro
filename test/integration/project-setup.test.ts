import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { isDesktopBackgroundKey } from "#domain/interface";
import { setupFeedbackKey } from "#domain/project";
import { createForgejoClient, ForgeAmbiguousWriteError } from "#forge/forge";
import { createEnvironmentController } from "../../apps/kabiro/src/coding/environments/controller";
import type { StoredEnvironment } from "../../apps/kabiro/src/coding/environments/openbao";
import { readableCodePath } from "../../apps/kabiro/src/planning/knowledge/code-read";
import { kabiroForgeSource } from "../../apps/kabiro/src/planning/knowledge/forge-source";
import { createProjectIn } from "../../apps/kabiro/src/planning/projects/creation";
import { createProjectService } from "../../apps/kabiro/src/planning/projects/service";
import { configurationPath } from "../../apps/kabiro/src/platform/setup/configuration";
import { createProjectSetupController } from "../../apps/kabiro/src/platform/setup/controller";
import { requireSetupReady } from "../../apps/kabiro/src/platform/setup/execution-gate";
import { createSetupInspection } from "../../apps/kabiro/src/platform/setup/inspection";
import { createSetupReadiness } from "../../apps/kabiro/src/platform/setup/readiness";
import { createSetupService } from "../../apps/kabiro/src/platform/setup/service";
import { starterFiles } from "../../apps/kabiro/src/platform/setup/starter";
import { seedProjectGraph, withOwnedResource } from "../fixtures/integration-helpers";
import { eventually, kabiroProcess } from "../fixtures/kabiro-process";
import { controlledStarterInput, installControlledStarterCatalog } from "../fixtures/starter";
import { recordUncreatedWorkspaceAttempt } from "../fixtures/substrate";

const uid = () => crypto.randomUUID();
type Host = Awaited<ReturnType<typeof kabiroProcess>>;
type Db = ReturnType<Host["connect"]>;
type SetupOpts = Parameters<typeof createProjectSetupController>[0];
type InspectionOpts = Parameters<typeof createSetupInspection>[0];
type Coordinator = ReturnType<typeof createSetupReadiness>;

async function withDb<T>(run: (db: Db, host: Host) => Promise<T>, maxConnections?: number) {
  return withOwnedResource(kabiroProcess, async (host) => {
    const db = host.connect(maxConnections);
    try {
      return await run(db, host);
    } finally {
      await db.client.end({ timeout: 2 });
    }
  });
}

async function seedUsers(
  db: Db,
  ids: readonly string[],
  domain = "setup.test",
  adminIds: readonly string[] = [],
) {
  for (const id of ids)
    await db.client`INSERT INTO auth."user"(id,name,email) VALUES(${id},'Owned user',${`${id}@${domain}`})`;
  for (const id of adminIds)
    await db.client`UPDATE kabiro.account_access SET administrator_since=COALESCE(administrator_since,now()) WHERE user_id=${id}`;
}

async function withSetupDb<T>(
  maxConnections: number,
  run: (ctx: {
    db: Db;
    mgr: string;
    contrib: string;
    makeCtrl: (over?: Partial<SetupOpts>) => ReturnType<typeof createProjectSetupController>;
  }) => Promise<T>,
) {
  return withDb(async (db) => {
    const [mgr, contrib] = [uid(), uid()];
    await seedUsers(db, [mgr, contrib], "setup.test", [mgr]);
    const makeCtrl = (over: Partial<SetupOpts> = {}) =>
      createProjectSetupController({
        database: db,
        forge: createForgejoClient({
          apiURL: "https://forge.test/api/v1/",
          token: "owned-fixture",
          fetch: async () => {
            throw new Error("Unexpected forge request");
          },
        }),
        forgeOwner: "kabiro",
        forgeOrigin: "https://forge.test",
        importOrigins: ["https://github.com"],
        createProjectIn,
        onCreated: async () => {},
        ...over,
      });
    return run({ db, mgr, contrib, makeCtrl });
  }, maxConnections);
}

const identityBaseOptions = (
  database: Db,
  forge: ReturnType<typeof createForgejoClient>,
  onCreated = async () => {},
) => ({
  database,
  forge,
  forgeOwner: "owned",
  forgeOrigin: "https://git.native.test",
  importOrigins: [],
  createProjectIn,
  onCreated,
});

const makeInspection = (
  db: Db,
  forge: InspectionOpts["forge"],
  over: Partial<InspectionOpts> = {},
) =>
  createSetupInspection({
    database: db,
    forge,
    forgeURL: "https://forge.test",
    forgeOwner: "owned",
    isReadableCodePath: readableCodePath,
    resolveForgeSource: kabiroForgeSource,
    model: async () => ({ modelID: "owned-model", connectionID: null, connectionVersion: null }),
    connection: async () => ({ apiKey: "owned-key" }),
    generate: async () => {
      throw new Error("Generator not configured");
    },
    ready: async () => {},
    ...over,
  });

const proposalOut = (
  files: { path: string; content: string }[] = [],
  questions: { id: string; question: string }[] = [],
) => ({
  purpose: "Owned setup application",
  services: [],
  uncertainty: [],
  questions,
  files,
});

async function addWikiGen(
  db: Db,
  id: string,
  projectId: string,
  u: string,
  state: "pending" | "running" | "failed" | "succeeded",
) {
  const now = new Date().toISOString();
  const record = {
    id,
    projectId,
    state,
    sourceCommitSha: "a".repeat(40),
    pageCount: null,
    conflictCount: null,
    failure: null,
    createdBy: u,
    modelId: null,
    attemptId: null,
    modelConnectionId: null,
    modelConnectionVersion: null,
    progress: null,
    createdAt: now,
    updatedAt: now,
    completedAt: state === "pending" || state === "running" ? null : now,
  };
  await db.client`UPDATE kabiro.project SET knowledge_state=jsonb_set(knowledge_state,'{generations}',COALESCE(knowledge_state->'generations','[]'::jsonb) || ${JSON.stringify([record])}::jsonb) WHERE id=${projectId}`;
}

const makeRepositoryIntent = (
  userID: string,
  projectID: string,
  name: string,
  slug: string,
  kind: "starter" | "import",
  sourceURL: string,
) => {
  const now = new Date().toISOString();
  return JSON.stringify({
    commandID: uid(),
    setupID: uid(),
    userID,
    projectID,
    name,
    slug,
    kind,
    sourceURL,
    credentialKey: null,
    fingerprint: "a".repeat(64),
    state: "committed",
    defaultBranch: "main",
    error: null,
    credentialRemovedAt: null,
    createdAt: now,
    updatedAt: now,
    completedAt: now,
  });
};

const readinessEntry = (task: string, state: string, u: string, result: unknown = null) => {
  const now = new Date().toISOString();
  return JSON.stringify({
    id: uid(),
    state,
    payload: { task, commandId: uid() },
    result,
    error: null,
    createdBy: u,
    createdAt: now,
    updatedAt: now,
    completedAt: state === "ready" ? now : null,
  });
};

const taskRow = async (c: Coordinator, pid: string, u: string, task: string) =>
  (await c.status(pid, u)).find((r) => r.task === task);

describe("project setup", () => {
  test(
    "private import enforces System Manager RBAC and recovers without duplicates",
    () =>
      withSetupDb(1, async ({ db, mgr, contrib, makeCtrl }) => {
        let repo: unknown;
        let creates = 0;
        let ready = 0;
        let loseRes = true;
        const forge = createForgejoClient({
          apiURL: "https://forge.test/api/v1/",
          token: "kabiro-fixture",
          fetch: async (url, init) => {
            if (init?.method === "POST") {
              const body = JSON.parse(String(init.body));
              creates++;
              repo = {
                name: body.repo_name,
                owner: { login: body.repo_owner },
                default_branch: "trunk",
                private: true,
                mirror: false,
                empty: false,
                description: body.description,
              };
              if (loseRes) {
                loseRes = false;
                throw new DOMException("owned response loss", "AbortError");
              }
              return Response.json(repo);
            }
            if (String(url).includes("/branches/"))
              return Response.json({ name: "trunk", commit: { id: "a".repeat(40) } });
            return repo ? Response.json(repo) : new Response(null, { status: 404 });
          },
        });
        const ctrl = makeCtrl({
          forge,
          onCreated: async () => {
            ready++;
          },
        });

        const cmd = {
          commandID: uid(),
          name: "Private product",
          slug: "private-product",
          kind: "import" as const,
          sourceURL: "https://github.com/team/private.git",
          importToken: "private-source-token",
        };
        await expect(ctrl.create(contrib, cmd)).rejects.toThrow("System Manager");
        await expect(ctrl.reset(contrib, uid())).rejects.toThrow("System Manager");

        expect((await ctrl.create(mgr, cmd))?.state).toBe("creating");
        await ctrl.settle();
        const checking = await ctrl.view(mgr);
        expect(checking?.state).toBe("checking");
        expect(await db.client`SELECT id FROM kabiro.project`).toHaveLength(0);

        expect(await ctrl.recover()).toBe(true);
        const finished = await ctrl.view(mgr);
        expect(finished?.state).toBe("created");
        const [createdProj] = await db.client<
          { id: string; key: string }[]
        >`SELECT id,desktop_background_key AS key FROM kabiro.project`;
        expect(createdProj?.id ?? null).toBe(finished?.projectID ?? null);
        expect(isDesktopBackgroundKey(createdProj?.key ?? "")).toBe(true);
        expect([creates, ready]).toEqual([1, 1]);
        expect(
          (
            await db.client`SELECT role,manage_project FROM kabiro.project_membership WHERE user_id=${mgr}`
          )[0],
        ).toMatchObject({
          role: "developer",
          manage_project: true,
        });

        await ctrl.create(mgr, { ...cmd, importToken: undefined });
        await ctrl.settle();
        expect([creates, (await db.client`SELECT id FROM kabiro.project`).length]).toEqual([1, 1]);
        expect(await ctrl.reset(mgr, finished?.id ?? "")).toBeNull();
        expect(await ctrl.view(mgr)).toBeNull();
      }),
    30_000,
  );

  test(
    "concurrent setup submissions with different slugs serialize cleanly under account lock",
    () =>
      withSetupDb(4, async ({ mgr, makeCtrl }) => {
        const ctrl = makeCtrl({ importOrigins: [] });
        const results = await Promise.allSettled(
          ["first-app", "second-app"].map((slug) =>
            ctrl.create(mgr, {
              commandID: uid(),
              name: slug,
              slug,
              kind: "starter",
              sourceURL: "",
            }),
          ),
        );
        await ctrl.settle();
        expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
        expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
      }),
    15_000,
  );

  test.each(["https://127.0.0.1/team/none.git", "https://evil.example/team/none.git"] as const)(
    "unapproved import URL is refused without creating a draft or project: %s",
    (sourceURL) =>
      withSetupDb(1, async ({ db, mgr, makeCtrl }) => {
        const ctrl = makeCtrl();
        await expect(
          ctrl.create(mgr, {
            commandID: uid(),
            name: "Refused",
            slug: "refused",
            kind: "import",
            sourceURL,
          }),
        ).rejects.toThrow(
          "Use a Git URL from an approved HTTPS repository host, without credentials.",
        );
        expect(await ctrl.view(mgr)).toBeNull();
        expect(await db.client`SELECT id FROM kabiro.project`).toHaveLength(0);
      }),
    30_000,
  );
});

describe("project setup identity", () => {
  test("Starter setup enforces System Manager RBAC, persists Project identity, and recovers exact files", async () => {
    await withDb(async (database, proc) => {
      const [manager, outsider] = [uid(), uid()];
      let restoreStarterCatalog = () => {};
      let creates = 0;
      let initializes = 0;
      let ready = 0;
      let repository: { defaultBranch: string; empty: boolean } | null = null;
      let initialized: readonly { path: string; content: string }[] = [];
      const forge = createForgejoClient({
        apiURL: "http://127.0.0.1:9/api/v1",
        token: "unused",
        fetch: async () => {
          throw new Error("Uncontrolled Forge request");
        },
      });
      forge.setupRepository = async () => repository;
      forge.createSetupRepository = async () => {
        creates++;
        repository = { defaultBranch: "main", empty: true };
        return repository;
      };
      forge.getBranch = async () =>
        initialized.length ? { name: "main", headSha: "a".repeat(40) } : null;
      forge.createSetupFiles = async (input) => {
        initializes++;
        initialized = input.files;
        repository = { defaultBranch: "main", empty: false };
        throw new ForgeAmbiguousWriteError("Owned lost Starter response");
      };
      forge.listFiles = async () =>
        initialized.map((f) => {
          const buf = Buffer.from(f.content, "utf8");
          return {
            path: f.path,
            sha: createHash("sha1").update(`blob ${buf.byteLength}\0`).update(buf).digest("hex"),
            size: buf.byteLength,
          };
        });
      forge.getFile = async (_repo, path) => {
        const file = initialized.find((f) => f.path === path);
        if (!file) throw new Error("Missing owned Starter file");
        return file.content;
      };
      try {
        restoreStarterCatalog = await installControlledStarterCatalog(proc.nativeConfiguration);
        await seedUsers(database, [manager, outsider], "native-setup.test", [manager]);
        const opts = identityBaseOptions(database, forge, async () => {
          ready++;
        });
        const controller = createProjectSetupController(opts);
        const command = {
          commandID: uid(),
          name: "Native Starter",
          slug: "native-starter",
          kind: "starter" as const,
          sourceURL: "",
        };
        await expect(controller.create(outsider, command)).rejects.toThrow("System Manager");
        expect((await controller.create(manager, command))?.state).toBe("creating");
        await controller.settle();
        expect((await controller.view(manager))?.state).toBe("checking");
        expect([creates, initializes]).toEqual([1, 1]);
        expect(initialized).toEqual(await starterFiles());

        const restarted = createProjectSetupController(opts);
        await restarted.recover();
        const projectID = (await restarted.view(manager))?.projectID;
        const [project] = await database.client`SELECT id,repository_url FROM kabiro.project`;
        expect(project).toEqual({
          id: projectID,
          repository_url: "https://git.native.test/owned/native-starter",
        });
        expect(ready).toBe(1);
        await restarted.create(manager, command);
        await restarted.settle();
        expect([creates, initializes]).toEqual([1, 1]);
      } finally {
        restoreStarterCatalog();
      }
    });
  }, 30_000);

  test("independent setup drafts allocate distinct Project identities without adopting existing Projects", async () => {
    await withDb(async (database) => {
      const [manager, otherManager, existingID] = [uid(), uid(), uid()];
      const forge = createForgejoClient({
        apiURL: "http://127.0.0.1:9/api/v1",
        token: "unused",
        fetch: async () => {
          throw new Error("No Forge effect allowed");
        },
      });
      await seedUsers(database, [manager, otherManager], "native-setup.test", [
        manager,
        otherManager,
      ]);
      await seedProjectGraph(database.client, {
        existingUserId: manager,
        projectId: existingID,
        projectName: "Retained",
        projectSlug: "retained",
        repositoryUrl: "https://git.native.test/owned/retained",
        membership: false,
      });
      const controller = createProjectSetupController(identityBaseOptions(database, forge));
      for (const id of [manager, otherManager]) {
        await controller.create(id, {
          commandID: uid(),
          name: "New Starter",
          slug: `new-starter-${id}`,
          kind: "starter",
          sourceURL: "",
        });
      }
      await controller.settle();
      const drafts = await database.client<{ projectID: string }[]>`
        SELECT setup_draft->>'projectID' AS "projectID"
        FROM kabiro.account_access
        WHERE setup_draft IS NOT NULL AND setup_draft->>'projectID' IS NOT NULL`;
      expect(drafts).toHaveLength(2);
      expect(new Set(drafts.map((d) => d.projectID)).size).toBe(2);
      expect(drafts.every((d) => d.projectID !== existingID)).toBe(true);
    });
  }, 30_000);
});

describe("project setup inspection", () => {
  test("setup inspection enforces RBAC, filters sensitive files, retains answers on retry/feedback, and recovers interrupted runs", async () => {
    await withDb(async (db) => {
      const [mgr, contrib, pid] = [uid(), uid(), uid()];
      let head = "a".repeat(40);
      let calls = 0;
      const contexts: (readonly { question: string; answer: string }[] | undefined)[] = [];
      const prevProps: unknown[] = [];
      const cfg = (await starterFiles(controlledStarterInput)).filter((f) =>
        configurationPath(f.path),
      );
      const deniedPaths = [
        "infra/private-key.Dockerfile",
        "node_modules/vendor.Dockerfile",
        ".env.local",
      ];
      const inventory = [
        { path: "package.json", size: 40 },
        { path: "infra/coder/workspace.Dockerfile", size: 40 },
        ...deniedPaths.map((path) => ({ path, size: 40 })),
        { path: "src/oversized.ts", size: 64001 },
      ].map((f) => ({ ...f, type: "blob", sha: "b".repeat(40) }));

      const forge = createForgejoClient({
        apiURL: "https://forge.test/api/v1/",
        token: "owned-fixture",
        fetch: async (url) => {
          const p = String(url);
          if (p.endsWith("/branches/main"))
            return Response.json({ name: "main", commit: { id: head } });
          if (p.includes("/git/trees/"))
            return Response.json({
              sha: head,
              truncated: false,
              total_count: inventory.length,
              tree: inventory,
            });
          if (p.includes("/contents/infra/coder/workspace.Dockerfile"))
            return Response.json({
              type: "file",
              encoding: "base64",
              content: Buffer.from("FROM node:22").toString("base64"),
              sha: "b".repeat(40),
            });
          if (p.endsWith("/repos/owned/inspect"))
            return Response.json({
              name: "inspect",
              owner: { login: "owned" },
              default_branch: "main",
            });
          throw new Error(`Unexpected Forge path: ${p}`);
        },
      });

      const ctrl = makeInspection(db, forge, {
        generate: async (input) => {
          calls++;
          contexts.push(input.context);
          prevProps.push(Reflect.get(input, "previousProposal"));
          if (calls === 1) {
            expect(await input.read("infra/coder/workspace.Dockerfile")).toBe("FROM node:22");
            for (const denied of [...deniedPaths, "src/oversized.ts"]) {
              expect(input.availablePaths).not.toContain(denied);
              await expect(input.read(denied)).rejects.toThrow("Source is not available");
            }
            return proposalOut([], [{ id: "port", question: "Which port should Kabiro use?" }]);
          }
          if (calls === 2) throw new DOMException("must-not-leak-secret", "TimeoutError");
          return proposalOut(cfg);
        },
      });
      const go = async (id: string, opts?: Parameters<typeof ctrl.start>[3]) => {
        await ctrl.start(pid, mgr, id, opts);
        await ctrl.settle();
        return ctrl.view(pid, mgr);
      };

      try {
        await seedProjectGraph(db.client, {
          userId: mgr,
          userName: "Setup manager",
          email: `${mgr}@setup.test`,
          projectId: pid,
          projectSlug: `inspect-${pid.slice(0, 8)}`,
          projectName: "Setup proof",
          repositoryUrl: "https://forge.test/owned/inspect",
        });
        await seedUsers(db, [contrib], "setup.test");
        await db.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,manage_project,updated_by) VALUES(${pid},${contrib},'product-contributor',false,${mgr})`;

        await expect(ctrl.start(pid, contrib, uid())).rejects.toThrow("Manager");
        const initialID = uid();
        expect((await go(initialID))?.state).toBe("proposal");
        await expect(ctrl.confirm(pid, mgr, initialID)).rejects.toThrow("Answer");

        const failedID = uid();
        const failed = await go(failedID, { parentID: initialID, answers: { port: "4321" } });
        expect(failed?.state).toBe("failed");
        expect(failed?.failure).not.toContain("must-not-leak-secret");
        await expect(
          ctrl.start(pid, mgr, uid(), { parentID: failedID, answers: { port: "9999" } }),
        ).rejects.toThrow("Retry keeps the confirmed answers");

        const retryID = uid();
        expect((await go(retryID, { parentID: failedID }))?.state).toBe("proposal");
        expect(contexts.at(-1)).toContainEqual({
          question: "Which port should Kabiro use?",
          answer: "4321",
        });

        const revID = uid();
        const feedback = "Use pinned Node 22 image.";
        const prev = (await ctrl.view(pid, mgr))?.output;
        expect(
          (await go(revID, { parentID: retryID, answers: { [setupFeedbackKey]: feedback } }))
            ?.state,
        ).toBe("proposal");
        expect(prevProps.at(-1)).toEqual(prev);

        head = "c".repeat(40);
        await expect(
          ctrl.start(pid, mgr, uid(), {
            parentID: revID,
            answers: { [setupFeedbackKey]: feedback },
          }),
        ).rejects.toThrow("Source changed");
        head = "a".repeat(40);
        await expect(ctrl.stop(pid, contrib, revID)).rejects.toThrow("Manager");
        await ctrl.stop(pid, mgr, revID);

        const now = new Date().toISOString();
        await db.client`UPDATE kabiro.project SET setup_state=jsonb_set(setup_state,'{inspections}',COALESCE(setup_state->'inspections','[]'::jsonb) || ${JSON.stringify([{ id: uid(), projectId: pid, sourceCommit: head, state: "inspecting", output: null, failure: null, modelId: null, connectionId: null, connectionVersion: null, parentId: null, answers: { port: "4321" }, createdBy: mgr, createdAt: now, updatedAt: now, completedAt: null }])}::jsonb) WHERE id=${pid}`;
        await ctrl.recover();
        expect((await ctrl.view(pid, mgr))?.state).toBe("failed");
      } finally {
        await ctrl.settle();
      }
    });
  }, 30_000);

  test("setup confirmation applies files, recovers from ambiguous write, and satisfies setup gate", async () => {
    await withDb(async (db) => {
      const [mgr, pid] = [uid(), uid()];
      const cfg = (await starterFiles(controlledStarterInput)).filter((f) =>
        configurationPath(f.path),
      );
      let head = "a".repeat(40);
      const confirmedCommit = "d".repeat(40);
      let applies = 0;
      let merges = 0;
      let readyCalls = 0;

      const forge = createForgejoClient({
        apiURL: "https://forge.test/api/v1/",
        token: "owned-fixture",
        fetch: async (url) => {
          const p = String(url);
          if (p.endsWith("/branches/main"))
            return Response.json({ name: "main", commit: { id: head } });
          if (p.includes("/git/trees/"))
            return Response.json({
              sha: head,
              truncated: false,
              tree: [{ path: "package.json", type: "blob", sha: "b".repeat(40), size: 40 }],
            });
          if (p.endsWith("/repos/owned/confirm"))
            return Response.json({
              name: "confirm",
              owner: { login: "owned" },
              default_branch: "main",
            });
          throw new Error(`Unexpected Forge path: ${p}`);
        },
      });
      forge.ensureDefaultBranchProtection = async () => {};
      forge.protectSetupWorkflow = async () => {};
      forge.applySetupFiles = async (input) => {
        expect(input.files).toEqual(cfg);
        if (++applies === 1) throw new ForgeAmbiguousWriteError("Unconfirmed setup write");
        return confirmedCommit;
      };
      forge.ensurePullRequest = async (i) => ({
        number: 1,
        url: "https://forge.test/owned/confirm/pulls/1",
        state: "open",
        merged: false,
        baseBranch: i.baseBranch,
        baseSha: head,
        headBranch: i.headBranch,
        headSha: confirmedCommit,
      });
      forge.mergeInitialSetupWorkflow = async (_r, _p, commit, branch) => {
        merges++;
        head = commit;
        return { name: branch, headSha: commit };
      };

      const ctrl = makeInspection(db, forge, {
        generate: async () => proposalOut(cfg),
        ready: async () => {
          readyCalls++;
          await db.client`UPDATE kabiro.project SET setup_readiness=jsonb_set(setup_readiness,'{configuration}',${readinessEntry("configuration", "ready", mgr)}::jsonb) WHERE id=${pid}`;
        },
      });

      try {
        await seedProjectGraph(db.client, {
          userId: mgr,
          userName: "Setup manager",
          email: `${mgr}@setup.test`,
          projectId: pid,
          projectSlug: `confirm-${pid.slice(0, 8)}`,
          projectName: "Setup proof",
          repositoryUrl: "https://forge.test/owned/confirm",
        });
        await db.client`UPDATE kabiro.project SET setup_state=setup_state || jsonb_build_object('repositoryIntent',${makeRepositoryIntent(mgr, pid, "Owned import", "confirm", "import", "https://github.com/owned/import")}::jsonb) WHERE id=${pid}`;
        await expect(requireSetupReady(db.client, pid)).rejects.toThrow("Confirm");

        const cmdID = uid();
        await ctrl.start(pid, mgr, cmdID);
        await ctrl.settle();
        await expect(ctrl.confirm(pid, mgr, cmdID)).rejects.toThrow("Unconfirmed");
        expect((await ctrl.view(pid, mgr))?.state).toBe("confirming");
        expect((await ctrl.confirm(pid, mgr, cmdID))?.state).toBe("confirmed");
        await ctrl.confirm(pid, mgr, cmdID);
        expect([applies, merges, readyCalls]).toEqual([2, 1, 1]);
        await requireSetupReady(db.client, pid);
      } finally {
        await ctrl.settle();
      }
    });
  }, 30_000);
});

describe("project setup readiness", () => {
  test("setup service retries pass starter/import kind and enforce Project authorization", async () => {
    await withDb(async (db) => {
      const [u, outsider] = [uid(), uid()];
      const requested: boolean[] = [];
      type Opts = Parameters<typeof createSetupService>[0];
      const unused = async () => {
        throw new Error("Must not start work");
      };
      const svc = createSetupService({
        database: db,
        drafts: {} as Opts["drafts"],
        inspection: {} as Opts["inspection"],
        readiness: {
          retry: async (_p, _u, _t, starter) => {
            requested.push(starter);
          },
          status: async () => [],
          start: unused,
          recover: unused,
          observeWikiRetry: unused,
          close: async () => {},
        },
      });
      await seedUsers(db, [u, outsider], "setup.test");
      for (const kind of ["starter", "import"] as const) {
        const pid = uid();
        await seedProjectGraph(db.client, {
          existingUserId: u,
          projectId: pid,
          projectSlug: `kind-${pid}`,
          projectName: "Owned setup",
          repositoryUrl: "https://example.invalid/owned",
        });
        await db.client`UPDATE kabiro.project SET setup_state=setup_state || jsonb_build_object('repositoryIntent',${makeRepositoryIntent(u, pid, "Owned kind", `kind-${pid}`, kind, "https://example.invalid/owned")}::jsonb) WHERE id=${pid}`;
        expect(await svc.retryTask(u, pid, "hook")).toEqual([]);
        await expect(svc.retryTask(outsider, pid, "hook")).rejects.toThrow("Project not found");
      }
      expect(requested).toEqual([true, false]);
    });
  }, 30_000);

  test("readiness isolates failures, enforces Manager RBAC on retry, separates environments, and validates import variables", async () => {
    await withDb(async (db) => {
      const [pid, importID, mgr, contrib, wikiID] = [uid(), uid(), uid(), uid(), uid()];
      const stored = new Map<string, StoredEnvironment>();
      let hooks = 0;
      let wikis = 0;
      await seedUsers(db, [mgr, contrib], "setup.test");
      await seedProjectGraph(db.client, {
        existingUserId: mgr,
        projectId: pid,
        projectSlug: `owned-${pid}`,
        projectName: "Owned setup",
        repositoryUrl: "https://example.invalid/owned",
      });
      await db.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,manage_project,updated_by) VALUES(${pid},${contrib},'product-contributor',false,${mgr})`;

      const envs = createEnvironmentController(
        db,
        {
          configured: true,
          read: async (k) => stored.get(k),
          create: async (k, v) => {
            stored.set(k, v);
          },
        },
        "owned-readiness-secret",
      );
      const base = {
        database: db,
        environments: envs,
        signingKey: "owned-readiness-secret",
        protection: async () => {},
        hook: async () => {
          if (++hooks === 1) throw new Error("private diagnostics");
        },
        wiki: async () => {
          wikis++;
          await addWikiGen(db, wikiID, pid, mgr, "pending");
          return wikiID;
        },
        preview: async () => {
          throw new Error("Preview unavailable");
        },
      };
      const coord = createSetupReadiness(base);
      await coord.start(pid, mgr, true);
      const rows = await coord.status(pid, mgr);
      expect(rows.find((r) => r.task === "configuration")?.state).toBe("ready");
      expect(rows.find((r) => r.task === "hook")?.state).toBe("failed");
      expect(JSON.stringify(rows)).not.toContain("private diagnostics");
      expect(stored.size).toBe(2);

      const persisted = await db.client`SELECT environments FROM kabiro.project WHERE id=${pid}`;
      for (const e of stored.values())
        for (const v of e.bundle.variables)
          expect(JSON.stringify(persisted)).not.toContain(v.value);

      await expect(coord.retry(pid, contrib, "hook", true)).rejects.toThrow("Manager");
      await coord.retry(pid, mgr, "hook", true);
      expect((await taskRow(coord, pid, mgr, "hook"))?.state).toBe("ready");
      expect([hooks, wikis]).toEqual([2, 1]);

      await seedProjectGraph(db.client, {
        existingUserId: mgr,
        projectId: importID,
        projectSlug: `import-${importID}`,
        projectName: "Owned setup",
        repositoryUrl: "https://example.invalid/import",
      });
      await db.client`UPDATE kabiro.project SET setup_readiness=jsonb_set(setup_readiness,'{configuration}',${readinessEntry("configuration", "ready", mgr)}::jsonb) WHERE id=${importID}`;
      let templateValid = false;
      const imported = createSetupReadiness({
        ...base,
        hook: async () => {},
        validateActorTemplate: async () => {
          if (!templateValid) throw new Error("Invalid ActorTemplate");
        },
        wiki: async () => {
          throw new Error("No model");
        },
      });
      await imported.start(importID, mgr, false);
      expect((await taskRow(imported, importID, mgr, "development-secrets"))?.state).toBe("failed");
      templateValid = true;
      await imported.retry(importID, mgr, "development-secrets", false);
      expect((await taskRow(imported, importID, mgr, "development-secrets"))?.state).toBe("ready");
    });
  }, 30_000);

  test("readiness joins exact Project operations, maps runtime states, and drains cleanly on close", async () => {
    await withDb(async (db) => {
      const [u, pid, foreignPid, origWiki, retriedWiki, foreignWiki] = [
        uid(),
        uid(),
        uid(),
        uid(),
        uid(),
        uid(),
      ];
      const [entered, release] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
      const coord = createSetupReadiness({
        database: db,
        environments: createEnvironmentController(
          db,
          { configured: false, read: async () => undefined, create: async () => {} },
          "owned-joins",
        ),
        signingKey: "owned-joins",
        protection: async () => {},
        hook: async () => {
          entered.resolve();
          await release.promise;
        },
        wiki: async () => {
          throw new Error("No inference");
        },
        preview: async () => {
          throw new Error("No execution");
        },
      });
      try {
        await seedUsers(db, [u], "setup.test");
        const attempts: string[] = [];
        for (const id of [pid, foreignPid]) {
          await seedProjectGraph(db.client, {
            existingUserId: u,
            projectId: id,
            projectSlug: `joins-${id}`,
            projectName: "Owned setup",
            repositoryUrl: "https://example.invalid/owned",
          });
          const wsId = uid();
          await db.client`INSERT INTO kabiro.development_workspace(id,project_id,kind,owner_user_id,source_branch,source_revision,created_by) VALUES(${wsId},${id},'personal',${u},'main',${"a".repeat(40)},${u})`;
          attempts.push(
            await recordUncreatedWorkspaceAttempt(db, {
              workspaceID: wsId,
              generation: 1,
              createdBy: u,
              parentHash: "1".repeat(64),
              childHash: "2".repeat(64),
              connectorURL: "wss://kabiro.invalid/internal/runtime-connect",
            }),
          );
        }
        await addWikiGen(db, origWiki, pid, u, "failed");
        await addWikiGen(db, foreignWiki, foreignPid, u, "succeeded");
        await addWikiGen(db, retriedWiki, pid, u, "running");
        await db.client`UPDATE kabiro.project SET setup_readiness=setup_readiness || jsonb_build_object('wiki',${readinessEntry("wiki", "running", u, { operationId: origWiki })}::jsonb,'main-preview',${readinessEntry("main-preview", "running", u, { operationId: attempts[0] })}::jsonb) WHERE id=${pid}`;

        await coord.observeWikiRetry(pid, u, foreignWiki);
        expect((await taskRow(coord, pid, u, "wiki"))?.operationID).toBe(origWiki);
        await coord.observeWikiRetry(pid, u, retriedWiki);
        expect((await taskRow(coord, pid, u, "wiki"))?.operationID).toBe(retriedWiki);

        for (const [runtimeState, expected] of [
          ["ready", "ready"],
          ["failed", "failed"],
          ["stopped", "failed"],
          ["starting", "running"],
        ] as const) {
          await db.client`UPDATE kabiro.runtime_attempt SET state=${runtimeState} WHERE id=${attempts[0] ?? ""}`;
          await db.client`UPDATE kabiro.project SET setup_readiness=jsonb_set(setup_readiness,'{main-preview}',(setup_readiness->'main-preview') || '{"state":"running","completedAt":null}'::jsonb) WHERE id=${pid}`;
          expect((await taskRow(coord, pid, u, "main-preview"))?.state).toBe(expected);
        }

        const work = coord.start(foreignPid, u, false);
        await entered.promise;
        const closing = coord.close();
        await expect(coord.start(pid, u, false)).rejects.toThrow("shutting down");
        release.resolve();
        await work;
        await closing;
        expect((await taskRow(coord, foreignPid, u, "hook"))?.state).toBe("ready");
      } finally {
        release.resolve();
        await coord.close();
      }
    }, 2);
  }, 20_000);

  test("project registration persists pending configuration readiness and gates execution until ready", async () => {
    await withDb(async (database) => {
      const manager = uid();
      const recoveringCalls: boolean[] = [];
      await seedUsers(database, [manager], "kabiro.test", [manager]);
      const service = createProjectService({
        database,
        localRepositoryOrigin: "https://forge.test",
        forgeOwner: "kabiro",
        readDefaultBranch: async () => "main",
        onRegistered: async (_pid, _uid, recovering) => {
          recoveringCalls.push(recovering);
        },
      });
      const slug = `local-acme-${uid()}`;
      const project = await service.register(manager, {
        name: "Local ACME",
        slug,
        repositoryUrl: `https://forge.test/kabiro/${slug}.git`,
        defaultBranch: "main",
        actorTemplatePath: ".kabiro/actor-template.json",
      });
      await eventually(
        async () => recoveringCalls.length,
        (n) => n === 1,
        "Registration did not prepare setup",
      );
      await expect(requireSetupReady(database.client, project.id)).rejects.toThrow("Confirm");
      await service.recover();
      expect(recoveringCalls).toEqual([false, true]);
      await database.client`UPDATE kabiro.project SET setup_readiness=jsonb_set(setup_readiness,'{configuration}',(setup_readiness->'configuration') || jsonb_build_object('state','ready','completedAt',now()::text)) WHERE id=${project.id}`;
      await requireSetupReady(database.client, project.id);
      await service.recover();
      expect(recoveringCalls).toEqual([false, true]);
    });
  }, 30_000);
});
