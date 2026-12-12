import { describe, expect, test } from "bun:test";
import { createEnvironmentController } from "../../apps/kabiro/src/coding/environments/controller";
import type { StoredEnvironment } from "../../apps/kabiro/src/coding/environments/openbao";
import { createProjectService } from "../../apps/kabiro/src/planning/projects/service";
import { serverCall } from "../../apps/kabiro/src/platform/server-functions/result";
import { requireSetupReady } from "../../apps/kabiro/src/platform/setup/execution-gate";
import { createSetupReadiness } from "../../apps/kabiro/src/platform/setup/readiness";
import { createSetupService } from "../../apps/kabiro/src/platform/setup/service";
import { eventually, kabiroProcess } from "../fixtures/kabiro-process";
import { callKabiroFunction } from "../fixtures/server-functions";
import { recordUncreatedWorkspaceAttempt } from "../fixtures/substrate";
import { fixtureValue } from "../fixtures/value";

const uid = () => crypto.randomUUID();
const must = <T>(v: T | undefined, label = "fixture") => fixtureValue(v, label);
type Db = ReturnType<Awaited<ReturnType<typeof kabiroProcess>>["connect"]>;
type Coordinator = ReturnType<typeof createSetupReadiness>;

async function seedProject(
  db: Db,
  id: string,
  slug: string,
  u: string,
  repo = "https://example.invalid/owned",
  manage = true,
) {
  await db.client`INSERT INTO kabiro.project(id,slug,name,repository_url,default_branch,actor_template_path,created_by)
    VALUES(${id},${slug},'Owned setup',${repo},'main','.kabiro/actor-template.json',${u})`;
  await db.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,manage_project,updated_by) VALUES(${id},${u},'developer',${manage},${u})`;
}

async function addWikiGen(
  db: Db,
  id: string,
  projectId: string,
  u: string,
  state: "pending" | "running" | "failed" | "succeeded",
  commit = "a".repeat(40),
  failure: string | null = null,
) {
  const active = state === "pending" || state === "running";
  const now = new Date().toISOString();
  const record = {
    id,
    projectId,
    state,
    sourceCommitSha: commit,
    pageCount: null,
    conflictCount: null,
    failure,
    createdBy: u,
    modelId: null,
    attemptId: null,
    modelConnectionId: null,
    modelConnectionVersion: null,
    progress: null,
    createdAt: now,
    updatedAt: now,
    completedAt: active ? null : now,
  };
  await db.client`UPDATE kabiro.project
    SET knowledge_state = jsonb_set(
      knowledge_state,
      '{generations}',
      COALESCE(knowledge_state->'generations', '[]'::jsonb) || ${JSON.stringify([record])}::jsonb
    )
    WHERE id=${projectId}`;
}

const readinessEntry = (
  task: string,
  state: string,
  u: string,
  result: unknown = null,
  error: string | null = null,
) => {
  const now = new Date().toISOString();
  return JSON.stringify({
    id: uid(),
    state,
    payload: { task, commandId: uid() },
    result,
    error,
    createdBy: u,
    createdAt: now,
    updatedAt: now,
    completedAt: state === "ready" ? now : null,
  });
};

const taskRow = async (c: Coordinator, pid: string, u: string, task: string) =>
  (await c.status(pid, u)).find((r) => r.task === task);

test("setup service retries read the retained repository kind only within authorized Project scope", async () => {
  const host = await kabiroProcess(),
    db = host.connect();
  const u = uid(),
    outsider = uid();
  const requested: boolean[] = [];
  const unused = async () => {
    throw new Error("This service projection must not start work");
  };
  type Opts = Parameters<typeof createSetupService>[0];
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
      await db.client`INSERT INTO auth."user"(id,name,email) VALUES(${id},'Owned setup reader',${`${id}@setup.test`})`;
    for (const kind of ["starter", "import"] as const) {
      const pid = uid();
      await seedProject(db, pid, `kind-${pid}`, u);
      await db.client`UPDATE kabiro.project
        SET setup_state = setup_state || jsonb_build_object(
          'repositoryIntent',
          ${JSON.stringify({
            commandID: uid(),
            setupID: uid(),
            userID: u,
            projectID: pid,
            name: "Owned kind",
            slug: `kind-${pid}`,
            kind,
            sourceURL: "https://example.invalid/owned",
            credentialKey: null,
            fingerprint: "a".repeat(64),
            state: "committed",
            defaultBranch: "main",
            error: null,
            credentialRemovedAt: null,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            completedAt: new Date().toISOString(),
          })}::jsonb
        )
        WHERE id=${pid}`;
      expect(await svc.retryTask(u, pid, "hook")).toEqual([]);
      await expect(svc.retryTask(outsider, pid, "hook")).rejects.toThrow("Project not found");
    }
    expect(requested).toEqual([true, false]);
    expect(await db.client`SELECT id FROM kabiro.agent_turn`).toHaveLength(0);
  } finally {
    await db.client.end();
    await host.dispose();
  }
}, 30_000);

test("setup coordination leaves a one-connection pool available and joins admitted work before shutdown", async () => {
  const host = await kabiroProcess(),
    db = host.connect(1);
  const u = uid(),
    projects = [uid(), uid()] as const;
  const release = Promise.withResolvers<void>();
  const hooks: string[] = [];
  const coord = createSetupReadiness({
    database: db,
    environments: createEnvironmentController(
      db,
      { configured: true, read: async () => undefined, create: async () => {} },
      "owned-readiness-shutdown",
    ),
    signingKey: "owned-readiness-shutdown",
    protection: async () => {},
    hook: async (pid) => {
      hooks.push(pid);
      await release.promise;
    },
    wiki: async () => {
      throw new Error("Owned fixture has no model");
    },
    preview: async () => {
      throw new Error("Unconfirmed imported configuration must not start execution");
    },
  });
  let work: Promise<unknown> | undefined;
  try {
    await db.client`INSERT INTO auth."user"(id,name,email) VALUES(${u},'Owned shutdown',${`${u}@setup.test`})`;
    for (const id of projects) await seedProject(db, id, `shutdown-${id}`, u);
    const [pid, laterPid] = projects;
    work = coord.start(pid, u, false).then(
      () => undefined,
      (e: unknown) => e,
    );
    await eventually(
      async () => hooks.length,
      (n) => n === 1,
      "Setup coordinator exhausted its own task pool",
      2000,
    );
    expect(await taskRow(coord, pid, u, "hook")).toMatchObject({ state: "running" });
    let closed = false;
    const closing = coord.close().then(() => {
      closed = true;
    });
    expect(coord.close()).toBe(coord.close());
    await Bun.sleep(10);
    expect(closed).toBe(false);
    await expect(coord.start(laterPid, u, false)).rejects.toThrow("shutting down");
    expect(
      await db.client`SELECT id FROM kabiro.project WHERE id=${laterPid} AND setup_readiness <> '{}'::jsonb`,
    ).toHaveLength(0);
    release.resolve();
    expect(await work).toBeUndefined();
    await closing;
    expect(closed).toBe(true);
    expect(hooks).toEqual([pid]);
    expect(await taskRow(coord, pid, u, "hook")).toMatchObject({ state: "ready" });
  } finally {
    release.resolve();
    await work;
    await coord.close();
    await db.client.end({ timeout: 1 });
    await host.dispose();
  }
}, 10_000);

test("native setup needs no image producer, separates protected environments and isolates failure and retry", async () => {
  const proc = await kabiroProcess(),
    db = proc.connect();
  const pid = uid(),
    mgr = uid(),
    contrib = uid(),
    wikiID = uid();
  const stored = new Map<string, StoredEnvironment>();
  let hooks = 0,
    wikis = 0,
    protections = 0;
  const wikiCalls: boolean[] = [];
  const release = Promise.withResolvers<void>(),
    entered = Promise.withResolvers<void>();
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
    const input = {
      database: db,
      environments: envs,
      signingKey: "owned-readiness-secret",
      protection: async () => {
        protections++;
      },
      hook: async () => {
        if (++hooks === 1) {
          entered.resolve();
          await release.promise;
          throw new Error("private diagnostics");
        }
      },
      wiki: async (_pid: string, _u: string, auto: boolean) => {
        wikis++;
        wikiCalls.push(auto);
        const id = wikis === 1 ? wikiID : uid();
        await addWikiGen(db, id, pid, mgr, "pending");
        return id;
      },
      preview: async () => {
        throw new Error("Native Actor Work preparation failed");
      },
    };
    const coord = createSetupReadiness(input);
    const start = coord.start(pid, mgr, true);
    await entered.promise;
    await createSetupReadiness(input).start(pid, mgr, true, true);
    expect((await taskRow(coord, pid, mgr, "hook"))?.state).toBe("running");
    release.resolve();
    await start;
    const rows = await coord.status(pid, mgr);
    expect(rows.map((r) => r.task)).toEqual([
      "configuration",
      "development-secrets",
      "hook",
      "main-preview",
      "preview-secrets",
      "protection",
      "wiki",
    ]);
    expect(rows.find((r) => r.task === "configuration")?.state).toBe("ready");
    expect(rows.find((r) => r.task === "hook")?.state).toBe("failed");
    expect(rows.find((r) => r.task === "main-preview")).toMatchObject({
      state: "failed",
      operationID: null,
      failure: "This step needs attention. Other work stays available.",
    });
    expect(JSON.stringify(rows)).not.toContain("private diagnostics");
    expect([hooks, wikis, stored.size]).toEqual([1, 1, 2]);
    const [dev, prev] = [...stored.values()];
    expect(dev?.bundle.variables.map((v) => v.name)).toEqual([
      "POSTGRES_PASSWORD",
      "DATABASE_URL",
      "BETTER_AUTH_SECRET",
    ]);
    expect(dev?.bundle.variables[0]?.value).not.toBe(prev?.bundle.variables[0]?.value);
    for (const e of [dev, prev]) {
      const pw = e?.bundle.variables.find((v) => v.name === "POSTGRES_PASSWORD");
      const conn = e?.bundle.variables.find((v) => v.name === "DATABASE_URL");
      expect(pw?.value).toMatch(/^[a-f0-9]{64}$/);
      expect(conn).toMatchObject({
        value: `postgresql://app:${pw?.value}@127.0.0.1:5432/app`,
        runtime: true,
        verification: true,
      });
      expect(pw).toMatchObject({ runtime: true, verification: true });
    }
    const persisted =
      await db.client`SELECT row_to_json(settings) FROM kabiro.project_environment settings WHERE project_id=${pid}`;
    for (const e of stored.values())
      for (const v of e.bundle.variables) expect(JSON.stringify(persisted)).not.toContain(v.value);

    const savedDev = await envs.get(pid, mgr, "development");
    const retainedURL = "postgresql://app:owned-retained-password@postgres:5432/app";
    await envs.save(pid, mgr, "development", {
      commandID: uid(),
      version: savedDev.version,
      variables: [{ name: "DATABASE_URL", value: retainedURL, runtime: true, verification: true }],
    });
    const savedVer = (await envs.get(pid, mgr, "development")).version;
    const savedEntries = stored.size;
    await db.client`UPDATE kabiro.project SET setup_readiness=jsonb_set(setup_readiness,'{development-secrets,state}','"failed"'::jsonb) WHERE id=${pid}`;
    await coord.retry(pid, mgr, "development-secrets", true);
    expect((await envs.get(pid, mgr, "development")).version).toBe(savedVer);
    expect(stored.size).toBe(savedEntries);
    expect(
      [...stored.values()].some((val) => val.bundle.variables.some((v) => v.value === retainedURL)),
    ).toBe(true);

    await coord.retry(pid, mgr, "hook", true);
    expect([hooks, wikis]).toEqual([2, 1]);
    expect(wikiCalls).toEqual([true]);
    await db.client`UPDATE kabiro.project
      SET knowledge_state = jsonb_set(
        knowledge_state,
        '{generations}',
        (
          SELECT jsonb_agg(
            CASE
              WHEN gen->>'id' = ${wikiID}
              THEN gen || jsonb_build_object('state', 'failed', 'completedAt', now()::text, 'updatedAt', now()::text)
              ELSE gen
            END
          )
          FROM jsonb_array_elements(COALESCE(knowledge_state->'generations', '[]'::jsonb)) AS gen
        )
      )
      WHERE id=${pid}`;
    await coord.retry(pid, mgr, "wiki", true);
    expect(wikiCalls).toEqual([true, false]);
    const retriedWiki = await taskRow(coord, pid, mgr, "wiki");
    expect(retriedWiki?.operationID).not.toBe(wikiID);
    expect(retriedWiki?.state).toBe("running");

    const importID = uid();
    await seedProject(db, importID, `owned-${importID}`, mgr, "https://example.invalid/import");
    await db.client`UPDATE kabiro.project SET setup_readiness=jsonb_set(setup_readiness,'{configuration}',${readinessEntry("configuration", "ready", mgr)}::jsonb) WHERE id=${importID}`;
    let execs = 0;
    const imported = createSetupReadiness({
      ...input,
      hook: async () => {},
      protection: async () => {},
      requiredVariables: async () => ["API_KEY"],
      wiki: async () => {
        throw new Error("No model");
      },
      preview: async () => {
        execs++;
        throw new Error("Must not start");
      },
    });
    await imported.start(importID, mgr, false);
    expect((await taskRow(imported, importID, mgr, "development-secrets"))?.state).toBe("failed");
    expect(execs).toBe(0);
    await envs.save(importID, mgr, "development", {
      commandID: uid(),
      version: 0,
      variables: [
        { name: "API_KEY", value: "owned-import-secret", runtime: true, verification: false },
      ],
    });
    await imported.retry(importID, mgr, "development-secrets", false);
    expect((await taskRow(imported, importID, mgr, "development-secrets"))?.state).toBe("ready");
    expect((await taskRow(imported, importID, mgr, "preview-secrets"))?.state).toBe("failed");
    expect([execs, protections, stored.size]).toEqual([0, 1, 4]);

    await expect(coord.retry(pid, contrib, "hook", true)).rejects.toThrow("Manager");
    expect(await coord.status(pid, contrib)).toHaveLength(7);
    const succeedWiki = (id: string) =>
      db.client`UPDATE kabiro.project
        SET knowledge_state = jsonb_set(
          knowledge_state,
          '{generations}',
          (
            SELECT jsonb_agg(
              CASE
                WHEN gen->>'id' = ${id}
                THEN gen || jsonb_build_object('state', 'succeeded', 'pageCount', 0, 'conflictCount', 0, 'completedAt', now()::text, 'updatedAt', now()::text)
                ELSE gen
              END
            )
            FROM jsonb_array_elements(COALESCE(knowledge_state->'generations', '[]'::jsonb)) AS gen
          )
        )
        WHERE id=${pid}`;
    await succeedWiki(wikiID);
    expect((await taskRow(coord, pid, mgr, "wiki"))?.state).toBe("running");
    await succeedWiki(must(must(retriedWiki).operationID));
    expect((await taskRow(coord, pid, mgr, "wiki"))?.state).toBe("ready");

    await db.client`UPDATE kabiro.project SET setup_readiness=jsonb_set(setup_readiness,'{hook}',(setup_readiness->'hook') || '{"state":"running","result":null,"completedAt":null}'::jsonb) WHERE id=${pid}`;
    await createSetupReadiness(input).start(pid, mgr, true, true);
    expect((await taskRow(coord, pid, mgr, "hook"))?.state).toBe("failed");
    expect([hooks, wikis]).toEqual([2, 2]);
  } finally {
    release.resolve();
    await db.client.end({ timeout: 2 });
    await proc.dispose();
  }
}, 30_000);

test("setup readiness joins only its exact Project operations and fences Wiki retry replacement", async () => {
  const host = await kabiroProcess(),
    db = host.connect();
  const u = uid(),
    pid = uid(),
    foreignPid = uid(),
    origWiki = uid(),
    retriedWiki = uid(),
    foreignWiki = uid();
  const attempts: string[] = [];
  const recoveredHooks: string[] = [];
  const coord = createSetupReadiness({
    database: db,
    environments: createEnvironmentController(
      db,
      { configured: false, read: async () => undefined, create: async () => {} },
      "owned-operation-joins",
    ),
    signingKey: "owned-operation-joins",
    protection: async () => {},
    hook: async (id) => {
      recoveredHooks.push(id);
    },
    wiki: async () => {
      throw new Error("Observation must not commission inference");
    },
    preview: async () => {
      throw new Error("Observation must not start execution");
    },
  });
  try {
    await db.client`INSERT INTO auth."user"(id,name,email) VALUES(${u},'Owned operation joins',${`${u}@setup.test`})`;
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
    const ownAttempt = must(attempts[0]),
      foreignAttempt = must(attempts[1]);
    for (const [task, operationId] of [
      ["wiki", origWiki],
      ["main-preview", foreignAttempt],
    ] as const)
      await db.client`UPDATE kabiro.project SET setup_readiness=setup_readiness || jsonb_build_object(${task}::text,${readinessEntry(task, "running", u, { operationId })}::jsonb) WHERE id=${pid}`;
    const retained = () =>
      db.client`SELECT setup_readiness->'wiki'->>'state' AS state,setup_readiness->'wiki'->'result'->>'operationId' AS operation_id,setup_readiness->'wiki'->>'error' AS failure FROM kabiro.project WHERE id=${pid}`;
    const before = await retained();
    await coord.observeWikiRetry(pid, u, foreignWiki);
    expect([...(await retained())]).toEqual([...before]);
    await coord.observeWikiRetry(pid, u, retriedWiki);
    await coord.observeWikiRetry(pid, u, origWiki);
    const observed = await coord.status(pid, u);
    expect(observed.map((t) => t.task)).toEqual(["main-preview", "wiki"]);
    expect(observed.every((t) => t.state === "running")).toBe(true);
    expect(observed.find((t) => t.task === "wiki")?.operationID).toBe(retriedWiki);

    await db.client`UPDATE kabiro.project SET setup_readiness=jsonb_set(setup_readiness,'{wiki,state}','"failed"'::jsonb) WHERE id=${pid}`;
    await coord.observeWikiRetry(pid, u, origWiki);
    expect((await retained())[0]).toMatchObject({
      state: "failed",
      operation_id: origWiki,
      failure: "Wiki generation needs retry.",
    });
    await coord.observeWikiRetry(pid, u, retriedWiki);
    await db.client`UPDATE kabiro.project
      SET knowledge_state = jsonb_set(
        knowledge_state,
        '{generations}',
        (
          SELECT jsonb_agg(
            CASE
              WHEN gen->>'id' = ${retriedWiki}
              THEN gen || jsonb_build_object('state', 'succeeded', 'completedAt', now()::text, 'updatedAt', now()::text)
              ELSE gen
            END
          )
          FROM jsonb_array_elements(COALESCE(knowledge_state->'generations', '[]'::jsonb)) AS gen
        )
      )
      WHERE id=${pid}`;
    await coord.status(pid, u);
    await coord.observeWikiRetry(pid, u, origWiki);
    expect(await taskRow(coord, pid, u, "wiki")).toMatchObject({
      state: "ready",
      operationID: retriedWiki,
      failure: null,
    });

    await db.client`UPDATE kabiro.project SET setup_readiness=jsonb_set(setup_readiness,'{main-preview,result}',${JSON.stringify({ operationId: ownAttempt })}::jsonb) WHERE id=${pid}`;
    for (const state of ["ready", "failed", "cleanup-failed", "stopped", "starting"]) {
      await db.client`UPDATE kabiro.runtime_attempt SET state=${state} WHERE id=${ownAttempt}`;
      await db.client`UPDATE kabiro.project SET setup_readiness=jsonb_set(setup_readiness,'{main-preview}',(setup_readiness->'main-preview') || '{"state":"running","completedAt":null}'::jsonb) WHERE id=${pid}`;
      const failed = ["failed", "cleanup-failed", "stopped"].includes(state);
      expect(await taskRow(coord, pid, u, "main-preview")).toMatchObject({
        state: state === "ready" ? "ready" : failed ? "failed" : "running",
        operationID: ownAttempt,
        failure: failed ? "Main-Preview startup needs retry." : null,
      });
    }
    const unrelatedID = uid();
    await db.client`INSERT INTO kabiro.project(id,slug,name,repository_url,default_branch,actor_template_path,created_by) VALUES(${unrelatedID},${`unrelated-${unrelatedID}`},'Unrelated','https://example.invalid/other','main','.kabiro/actor-template.json',${u})`;
    await db.client`UPDATE kabiro.project
      SET setup_state = setup_state || jsonb_build_object(
        'repositoryIntent',
        ${JSON.stringify({
          commandID: uid(),
          setupID: uid(),
          userID: u,
          projectID: foreignPid,
          name: "Owned recovery",
          slug: `recovery-${foreignPid}`,
          kind: "import",
          sourceURL: "https://github.com/owned/import",
          credentialKey: null,
          fingerprint: "5".repeat(64),
          state: "committed",
          defaultBranch: "main",
          error: null,
          credentialRemovedAt: null,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          completedAt: new Date().toISOString(),
        })}::jsonb
      )
      WHERE id=${foreignPid}`;
    await coord.recover();
    await coord.close();
    expect(recoveredHooks.sort()).toEqual([pid, foreignPid].sort());
    expect(
      await db.client`SELECT id FROM kabiro.project WHERE id=${unrelatedID} AND setup_readiness <> '{}'::jsonb`,
    ).toHaveLength(0);
  } finally {
    await coord.close();
    await db.client.end({ timeout: 2 });
    await host.dispose();
  }
}, 20_000);

test.each(["failed", "running"] as const)(
  "an explicit Wiki retry hands failed setup readiness to that exact generation without commissioning another, observed=%s",
  async (setupState) => {
    const forge = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const p = new URL(req.url).pathname;
        if (p === "/api/v1/repos/owned-process-fixture/fixture")
          return Response.json({
            name: "fixture",
            owner: { login: "owned-process-fixture" },
            default_branch: "main",
          });
        if (p.endsWith("/branches/main"))
          return Response.json({ name: "main", commit: { id: "a".repeat(40) } });
        if (p.includes("/git/trees/"))
          return Response.json({ tree: [], truncated: false, total_count: 0 });
        return new Response(null, { status: 404 });
      },
    });
    const forgeBase = `http://127.0.0.1:${forge.port}`;
    const f = await kabiroProcess(undefined, { KABIRO_FORGEJO_API_URL: `${forgeBase}/api/v1/` });
    const db = f.connect();
    const pid = uid(),
      orig = uid(),
      retried = uid();
    const email = `wiki-retry-${pid}@kabiro.invalid`,
      password = "owned-readiness-password-not-a-secret";
    try {
      await f.start();
      const admin = await f.signIn();
      const { id: u } = await serverCall(
        callKabiroFunction(
          f.base,
          "createAccount",
          [{ name: "Wiki retry Developer", email, password }],
          { cookie: admin },
        ),
      );
      const signIn = await fetch(`${f.base}/api/auth/sign-in/email`, {
        method: "POST",
        headers: { origin: f.base, "content-type": "application/json" },
        body: JSON.stringify({ email, password }),
      });
      expect(signIn.ok).toBe(true);
      const cookie = signIn.headers
        .getSetCookie()
        .map((p) => p.split(";")[0])
        .join("; ");
      await seedProject(
        db,
        pid,
        `wiki-retry-${pid}`,
        u,
        `${forgeBase}/owned-process-fixture/fixture`,
        false,
      );
      await addWikiGen(db, orig, pid, u, "failed", "a".repeat(40), "Original retained failure");
      await db.client`UPDATE kabiro.project SET setup_readiness=jsonb_set(setup_readiness,'{wiki}',${readinessEntry("wiki", setupState, u, { operationId: orig }, "Wiki generation needs retry.")}::jsonb) WHERE id=${pid}`;
      await addWikiGen(db, retried, pid, u, "running");

      const status = async () => {
        const row = (
          await serverCall(callKabiroFunction(f.base, "getSetupReadiness", [pid], { cookie }))
        ).find((t) => t.task === "wiki");
        if (!row) throw new Error("Owned Wiki preparation status missing");
        return row;
      };
      if (setupState === "failed") expect((await status()).operationID).toBe(orig);
      else
        expect(
          (
            await db.client<
              Array<{ state: string }>
            >`SELECT setup_readiness->'wiki'->>'state' AS state FROM kabiro.project WHERE id=${pid}`
          )[0]?.state,
        ).toBe("running");
      expect(
        (await serverCall(callKabiroFunction(f.base, "generateKnowledge", [pid], { cookie })))?.id,
      ).toBe(retried);
      expect(await status()).toMatchObject({ operationID: retried, state: "running" });
      await db.client`UPDATE kabiro.project
        SET knowledge_state = jsonb_set(
          knowledge_state,
          '{generations}',
          (
            SELECT jsonb_agg(
              CASE
                WHEN gen->>'id' = ${retried}
                THEN gen || jsonb_build_object('state', 'succeeded', 'pageCount', 0, 'conflictCount', 0, 'completedAt', now()::text, 'updatedAt', now()::text)
                ELSE gen
              END
            )
            FROM jsonb_array_elements(COALESCE(knowledge_state->'generations', '[]'::jsonb)) AS gen
          )
        )
        WHERE id=${pid}`;
      expect(await status()).toMatchObject({ state: "ready", failure: null });
      expect(
        (
          await db.client<Array<{ state: string; failure: string }>>`
            SELECT gen->>'state' AS state, gen->>'failure' AS failure
            FROM kabiro.project p,
              jsonb_array_elements(COALESCE(p.knowledge_state->'generations', '[]'::jsonb)) AS gen
            WHERE p.id=${pid} AND gen->>'id'=${orig}`
        )[0],
      ).toEqual({ state: "failed", failure: "Original retained failure" });
      expect(
        await db.client`
          SELECT gen->>'id' AS id
          FROM kabiro.project p,
            jsonb_array_elements(COALESCE(p.knowledge_state->'generations', '[]'::jsonb)) AS gen
          WHERE p.id=${pid}`,
      ).toHaveLength(2);
      await addWikiGen(db, uid(), pid, u, "failed", "b".repeat(40));
      expect(await status()).toMatchObject({ operationID: retried, state: "ready" });
    } finally {
      await db.client.end({ timeout: 2 });
      await f.dispose();
      await forge.stop(true);
    }
  },
  30_000,
);

describe("project registration readiness and setup observation", () => {
  test("local repository registration persists configuration intent before preparing a Project", async () => {
    const kabiro = await kabiroProcess();
    const database = kabiro.connect();
    const manager = uid();
    const calls: string[] = [];
    const recoveringCalls: boolean[] = [];
    try {
      await database.client`INSERT INTO auth."user"(id,name,email) VALUES(${manager},'Local repository owner',${`${manager}@kabiro.test`})`;
      await database.client`UPDATE kabiro.account_access SET administrator_since=COALESCE(administrator_since,now()) WHERE user_id=${manager}`;
      const service = createProjectService({
        database,
        localRepositoryOrigin: "https://forge.test",
        forgeOwner: "kabiro",
        readDefaultBranch: async () => "main",
        onRegistered: async (projectID, userID, recovering) => {
          expect(userID).toBe(manager);
          const [cfg] = await database.client<{ state: string }[]>`
            SELECT setup_readiness->'configuration'->>'state' AS state FROM kabiro.project WHERE id=${projectID}`;
          expect(cfg?.state).toBe("pending");
          await expect(requireSetupReady(database.client, projectID)).rejects.toThrow("Confirm");
          calls.push("inspect-configuration");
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
        async () => calls.length,
        (n) => n === 1,
        "Registration did not prepare setup",
      );
      expect(calls).toEqual(["inspect-configuration"]);
      expect(recoveringCalls).toEqual([false]);
      await expect(requireSetupReady(database.client, project.id)).rejects.toThrow("Confirm");
      expect(
        await database.client`SELECT id FROM kabiro.runtime_attempt WHERE project_id=${project.id}`,
      ).toHaveLength(0);
      await service.recover();
      expect(recoveringCalls).toEqual([false, true]);
      await database.client`UPDATE kabiro.project
        SET setup_readiness=jsonb_set(setup_readiness,'{configuration}',(setup_readiness->'configuration') || jsonb_build_object('state','ready','completedAt',now()::text))
        WHERE id=${project.id}`;
      await requireSetupReady(database.client, project.id);
      await service.recover();
      expect(recoveringCalls).toEqual([false, true]);
    } finally {
      await database.client.end({ timeout: 2 });
      await kabiro.dispose();
    }
  }, 60_000);

  test("the running Kabiro observes an ambiguous repository create without a manual check or another create", async () => {
    let repository: unknown;
    let creates = 0;
    const forge = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const path = new URL(request.url).pathname;
        if (request.method === "POST" && path === "/api/v1/repos/migrate") {
          const input = await request.json();
          creates++;
          repository = {
            name: input.repo_name,
            owner: { login: input.repo_owner },
            default_branch: "main",
            private: true,
            mirror: false,
            empty: false,
            description: input.description,
          };
          return new Response(null, { status: 503 });
        }
        if (request.method === "GET" && path.endsWith("/branches/main"))
          return Response.json({ name: "main", commit: { id: "a".repeat(40) } });
        if (request.method === "GET" && /^\/api\/v1\/repos\/kabiro\/[^/]+$/.test(path))
          return repository ? Response.json(repository) : new Response(null, { status: 404 });
        return new Response(null, { status: 404 });
      },
    });
    const host = await kabiroProcess(undefined, {
      KABIRO_FORGEJO_API_URL: `http://127.0.0.1:${forge.port}/api/v1/`,
      KABIRO_FORGEJO_OWNER: "kabiro",
      KABIRO_GIT_IMPORT_ORIGINS: "https://github.com",
    });
    try {
      await host.start();
      const cookie = await host.signIn();
      const call = async <T>(
        name: Parameters<typeof callKabiroFunction>[1],
        args: unknown[] = [],
      ) =>
        serverCall(
          callKabiroFunction(host.base, name, args as never, { cookie }) as never,
        ) as Promise<T>;
      const draft = await call<{ id: string; version: number } | null>("beginSetupDraft");
      if (!draft) throw new Error("Owned setup draft missing");
      const saved = await call<{ id: string; version: number }>("saveSetupDraft", [
        {
          id: draft.id,
          version: draft.version,
          name: "Observed repository",
          slug: `observe-${host.id.slice(0, 8)}`,
          kind: "import",
          sourceURL: "https://github.com/owned/fixture.git",
        },
      ]);
      const submitted = await call<{ state: string }>("createSetupProject", [
        { id: saved.id, version: saved.version, commandID: uid() },
      ]);
      expect(submitted.state).toBe("checking");
      const finished = await eventually(
        () => call<{ id: string; state: string; projectID: string } | null>("getSetupDraft"),
        (v) => v?.state === "created",
        "Repository setup required a manual status check",
        20_000,
      );
      expect(finished?.id).toBe(saved.id);
      expect(finished?.projectID).toBeString();
      expect(creates).toBe(1);
      await host.shutdown();
      expect(host.processes.at(-1)?.exitCode).toBe(0);
    } finally {
      await host.dispose();
      await forge.stop(true);
    }
  }, 40_000);
});
