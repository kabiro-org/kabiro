import { describe, expect, test } from "bun:test";
import { createEnvironmentController } from "../../apps/kabiro/src/coding/environments/controller";
import type { StoredEnvironment } from "../../apps/kabiro/src/coding/environments/openbao";
import { createProjectService } from "../../apps/kabiro/src/planning/projects/service";
import { requireSetupReady } from "../../apps/kabiro/src/platform/setup/execution-gate";
import { createSetupReadiness } from "../../apps/kabiro/src/platform/setup/readiness";
import { createSetupService } from "../../apps/kabiro/src/platform/setup/service";
import { eventually, kabiroProcess } from "../fixtures/kabiro-process";
import { recordUncreatedWorkspaceAttempt } from "../fixtures/substrate";

const uid = () => crypto.randomUUID();
type Db = ReturnType<Awaited<ReturnType<typeof kabiroProcess>>["connect"]>;
type Coordinator = ReturnType<typeof createSetupReadiness>;

async function seedProject(
  db: Db,
  id: string,
  slug: string,
  u: string,
  repo = "https://example.invalid/owned",
) {
  await db.client`INSERT INTO kabiro.project(id,slug,name,repository_url,default_branch,actor_template_path,created_by)
    VALUES(${id},${slug},'Owned setup',${repo},'main','.kabiro/actor-template.json',${u})`;
  await db.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,manage_project,updated_by) VALUES(${id},${u},'developer',true,${u})`;
}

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

describe("project setup readiness", () => {
  test("setup service retries pass starter/import kind and enforce Project authorization", async () => {
    const host = await kabiroProcess();
    const db = host.connect();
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
    try {
      for (const id of [u, outsider])
        await db.client`INSERT INTO auth."user"(id,name,email) VALUES(${id},'Setup reader',${`${id}@setup.test`})`;
      for (const kind of ["starter", "import"] as const) {
        const pid = uid();
        await seedProject(db, pid, `kind-${pid}`, u);
        await db.client`UPDATE kabiro.project SET setup_state=setup_state || jsonb_build_object('repositoryIntent',${JSON.stringify({ commandID: uid(), setupID: uid(), userID: u, projectID: pid, name: "Owned kind", slug: `kind-${pid}`, kind, sourceURL: "https://example.invalid/owned", credentialKey: null, fingerprint: "a".repeat(64), state: "committed", defaultBranch: "main", error: null, credentialRemovedAt: null, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), completedAt: new Date().toISOString() })}::jsonb) WHERE id=${pid}`;
        expect(await svc.retryTask(u, pid, "hook")).toEqual([]);
        await expect(svc.retryTask(outsider, pid, "hook")).rejects.toThrow("Project not found");
      }
      expect(requested).toEqual([true, false]);
    } finally {
      await db.client.end();
      await host.dispose();
    }
  }, 30_000);

  test("readiness isolates failures, enforces Manager RBAC on retry, separates environments, and validates import variables", async () => {
    const proc = await kabiroProcess();
    const db = proc.connect();
    const [pid, importID, mgr, contrib, wikiID] = [uid(), uid(), uid(), uid(), uid()];
    const stored = new Map<string, StoredEnvironment>();
    let hooks = 0;
    let wikis = 0;
    try {
      for (const id of [mgr, contrib])
        await db.client`INSERT INTO auth."user"(id,name,email) VALUES(${id},'Owned setup',${`${id}@setup.test`})`;
      await seedProject(db, pid, `owned-${pid}`, mgr);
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

      const persisted =
        await db.client`SELECT row_to_json(s) FROM kabiro.project_environment s WHERE project_id=${pid}`;
      for (const e of stored.values())
        for (const v of e.bundle.variables)
          expect(JSON.stringify(persisted)).not.toContain(v.value);

      await expect(coord.retry(pid, contrib, "hook", true)).rejects.toThrow("Manager");
      await coord.retry(pid, mgr, "hook", true);
      expect((await taskRow(coord, pid, mgr, "hook"))?.state).toBe("ready");
      expect([hooks, wikis]).toEqual([2, 1]);

      await seedProject(db, importID, `import-${importID}`, mgr, "https://example.invalid/import");
      await db.client`UPDATE kabiro.project SET setup_readiness=jsonb_set(setup_readiness,'{configuration}',${readinessEntry("configuration", "ready", mgr)}::jsonb) WHERE id=${importID}`;
      const imported = createSetupReadiness({
        ...base,
        hook: async () => {},
        requiredVariables: async () => ["API_KEY"],
        wiki: async () => {
          throw new Error("No model");
        },
      });
      await imported.start(importID, mgr, false);
      expect((await taskRow(imported, importID, mgr, "development-secrets"))?.state).toBe("failed");
      await envs.save(importID, mgr, "development", {
        commandID: uid(),
        version: 0,
        variables: [{ name: "API_KEY", value: "owned-secret", runtime: true, verification: false }],
      });
      await imported.retry(importID, mgr, "development-secrets", false);
      expect((await taskRow(imported, importID, mgr, "development-secrets"))?.state).toBe("ready");
    } finally {
      await db.client.end({ timeout: 2 });
      await proc.dispose();
    }
  }, 30_000);

  test("readiness joins exact Project operations, maps runtime states, and drains cleanly on close", async () => {
    const host = await kabiroProcess();
    const db = host.connect(2);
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
      await db.client`INSERT INTO auth."user"(id,name,email) VALUES(${u},'Joins user',${`${u}@setup.test`})`;
      const attempts: string[] = [];
      for (const id of [pid, foreignPid]) {
        await seedProject(db, id, `joins-${id}`, u);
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
      await db.client.end({ timeout: 2 });
      await host.dispose();
    }
  }, 20_000);

  test("project registration persists pending configuration readiness and gates execution until ready", async () => {
    const kabiro = await kabiroProcess();
    const database = kabiro.connect();
    const manager = uid();
    const recoveringCalls: boolean[] = [];
    try {
      await database.client`INSERT INTO auth."user"(id,name,email) VALUES(${manager},'Local owner',${`${manager}@kabiro.test`})`;
      await database.client`UPDATE kabiro.account_access SET administrator_since=COALESCE(administrator_since,now()) WHERE user_id=${manager}`;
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
    } finally {
      await database.client.end({ timeout: 2 });
      await kabiro.dispose();
    }
  }, 30_000);
});
