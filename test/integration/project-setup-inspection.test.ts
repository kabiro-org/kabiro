import { expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { setupFeedbackKey } from "#domain/project";
import { createForgejoClient, ForgeAmbiguousWriteError } from "#forge/forge";
import { readableCodePath } from "../../apps/kabiro/src/planning/knowledge/code-read";
import { kabiroForgeSource } from "../../apps/kabiro/src/planning/knowledge/forge-source";
import { configurationPath } from "../../apps/kabiro/src/platform/setup/configuration";
import { requireSetupReady } from "../../apps/kabiro/src/platform/setup/execution-gate";
import { createSetupInspection } from "../../apps/kabiro/src/platform/setup/inspection";
import { starterFiles } from "../../apps/kabiro/src/platform/setup/starter";
import { kabiroProcess } from "../fixtures/kabiro-process";
import { ownedMonitoringForge } from "../fixtures/monitoring";
import { nativeProjectTemplate } from "../fixtures/native-project";
import { controlledStarterInput } from "../fixtures/starter";

const uid = () => crypto.randomUUID();
type Opts = Parameters<typeof createSetupInspection>[0];
type Db = ReturnType<Awaited<ReturnType<typeof kabiroProcess>>["connect"]>;

async function seedProject(db: Db, slug: string, repoUrl: string, u: string, pid: string) {
  await db.client`INSERT INTO auth."user"(id,name,email) VALUES(${u},'Owned setup proof',${`${u}@setup.test`})`;
  await db.client`INSERT INTO kabiro.project(id,slug,name,repository_url,default_branch,actor_template_path,created_by)
    VALUES(${pid},${slug},'Setup proof',${repoUrl},'main','.kabiro/actor-template.json',${u})`;
  await db.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,manage_project,updated_by) VALUES(${pid},${u},'developer',true,${u})`;
}

const makeInspection = (db: Db, forge: Opts["forge"], over: Partial<Opts> = {}) =>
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
      throw new Error("Setup inspection generator not configured in fixture");
    },
    ready: async () => {},
    ...over,
  });

const out = (
  purpose: string,
  files: { path: string; content: string }[] = [],
  questions: { id: string; question: string }[] = [],
) => ({
  purpose,
  services: [],
  uncertainty: [],
  questions,
  files,
});

test("an explicit retry retains confirmed setup answers after a failed continuation", async () => {
  const iso = await kabiroProcess();
  const db = iso.connect();
  const u = uid(),
    pid = uid(),
    initialID = uid(),
    failedID = uid(),
    retryID = uid();
  let head = "a".repeat(40),
    calls = 0,
    sourceReads = 0,
    invalidRecipe = false;
  const feedbacks: (string | undefined)[] = [];
  const contexts: (readonly { question: string; answer: string }[] | undefined)[] = [];
  const prevProps: unknown[] = [];
  const recipeReads: { available: readonly string[]; body: string | null; denied: string[] }[] = [];
  const files = (await starterFiles(controlledStarterInput)).filter((f) =>
    configurationPath(f.path),
  );
  const deniedPaths = [
    "infra/private-key.Dockerfile",
    "node_modules/vendor.Dockerfile",
    ".env/Dockerfile",
    ".env.runtime.json",
  ];
  const inventory = [
    { path: "package.json", size: 40 },
    ...Array.from({ length: 2000 }, (_, i) => ({ path: `src/part-${i}.ts`, size: 40 })),
    { path: "tools/forms-dev.mjs", size: 40 },
    { path: "infra/coder/workspace.Dockerfile", size: 40 },
    { path: "infra/Dockerfile.development", size: 40 },
    ...deniedPaths.map((path) => ({ path, size: 40 })),
    { path: ".env.local", size: 40 },
    { path: "src/oversized.ts", size: 64001 },
  ].map((f) => ({ ...f, type: "blob", sha: "b".repeat(40) }));

  const forge = createForgejoClient({
    apiURL: "https://forge.test/api/v1/",
    token: "owned-fixture",
    fetch: async (url) => {
      const p = String(url);
      if (p.endsWith("/branches/main"))
        return Response.json({ name: "main", commit: { id: head } });
      if (p.includes("/git/trees/")) {
        const page = Number(new URL(p).searchParams.get("page") ?? 1);
        return Response.json({
          sha: head,
          truncated: false,
          total_count: inventory.length,
          tree: inventory.slice((page - 1) * 1000, page * 1000),
        });
      }
      if (
        ["/contents/tools/forms-dev.mjs", "/contents/infra/coder/workspace.Dockerfile"].some((s) =>
          new URL(p).pathname.endsWith(s),
        )
      ) {
        sourceReads++;
        return Response.json({
          type: "file",
          encoding: "base64",
          content: Buffer.from("Actual existing development harness").toString("base64"),
          sha: "b".repeat(40),
        });
      }
      if (p.endsWith("/repos/owned/retry"))
        return Response.json({ name: "retry", owner: { login: "owned" }, default_branch: "main" });
      throw new Error("Unsupported owned retry fixture request");
    },
  });

  const ctrl = makeInspection(db, forge, {
    generate: async (input) => {
      contexts.push(input.context);
      feedbacks.push(input.configurationFeedback);
      prevProps.push(Reflect.get(input, "previousProposal"));
      calls++;
      expect(input.paths).toHaveLength(2000);
      expect(input.paths).not.toContain("tools/forms-dev.mjs");
      expect(input.availablePaths).toContain("tools/forms-dev.mjs");
      recipeReads.push({
        available: input.availablePaths ?? [],
        body: await input.read("infra/coder/workspace.Dockerfile").catch(() => null),
        denied: await Promise.all(
          deniedPaths.map((p) => input.read(p).then(() => "Source was disclosed", String)),
        ),
      });
      expect(input.availablePaths).not.toContain(".env.local");
      expect(input.availablePaths).not.toContain("src/oversized.ts");
      await expect(input.read(".env.local")).rejects.toThrow("Source is not available");
      expect(await input.read("tools/forms-dev.mjs")).toBe("Actual existing development harness");
      if (calls === 2)
        throw new DOMException("must-not-retain-provider-credentials", "TimeoutError");
      return out(
        "Owned retry application",
        calls === 1
          ? []
          : invalidRecipe
            ? files.filter((f) => f.path !== ".kabiro/actor-template.json")
            : files,
        calls === 1 ? [{ id: "port", question: "Which port should Kabiro use?" }] : [],
      );
    },
  });

  const go = async (id: string, opts?: Parameters<typeof ctrl.start>[3]) => {
    await ctrl.start(pid, u, id, opts);
    await ctrl.settle();
    return ctrl.view(pid, u);
  };
  const addRow = (
    id: string,
    state: "inspecting" | "proposal" | "failed" | "superseded",
    parentId: string | null = null,
    answers: Record<string, string> = {},
    output: unknown = null,
    failure: string | null = null,
  ) => {
    const active = ["inspecting", "proposal", "confirming"].includes(state);
    const now = new Date().toISOString();
    const record = {
      id,
      projectId: pid,
      sourceCommit: head,
      state,
      output,
      failure,
      modelId: null,
      connectionId: null,
      connectionVersion: null,
      parentId,
      answers,
      createdBy: u,
      createdAt: now,
      updatedAt: now,
      completedAt: active ? null : now,
    };
    return db.client`UPDATE kabiro.project
      SET setup_state = jsonb_set(
        setup_state,
        '{inspections}',
        COALESCE(setup_state->'inspections', '[]'::jsonb) || ${JSON.stringify([record])}::jsonb
      )
      WHERE id=${pid}`;
  };

  try {
    await seedProject(db, `retry-${pid.slice(0, 8)}`, "https://forge.test/owned/retry", u, pid);
    await go(initialID);
    const recipe = recipeReads[0];
    expect(recipe?.available).toContain("infra/coder/workspace.Dockerfile");
    expect(recipe?.available).toContain("infra/Dockerfile.development");
    expect(recipe?.body).toBe("Actual existing development harness");
    for (const ex of deniedPaths) expect(recipe?.available).not.toContain(ex);
    expect(recipe?.denied.every((m) => m.includes("Source is not available"))).toBe(true);

    expect((await go(failedID, { parentID: initialID, answers: { port: "4321" } }))?.state).toBe(
      "failed",
    );
    expect((await go(retryID, { parentID: failedID }))?.state).toBe("proposal");
    expect(contexts.at(-1)).toContainEqual({
      question: "Which port should Kabiro use?",
      answer: "4321",
    });
    await ctrl.start(pid, u, retryID, { parentID: failedID });
    expect(calls).toBe(3);
    expect(sourceReads).toBe(6);

    const [failed] = await db.client<{ state: string; failure: string }[]>`
      SELECT item->>'state' AS state, item->>'failure' AS failure
      FROM kabiro.project p,
        jsonb_array_elements(COALESCE(p.setup_state->'inspections', '[]'::jsonb)) AS item
      WHERE p.id=${pid} AND item->>'id'=${failedID}`;
    expect(failed?.state).toBe("failed");
    expect(failed?.failure).toContain("timed out");
    expect(failed?.failure).not.toContain("must-not-retain-provider-credentials");
    await expect(
      ctrl.start(pid, u, uid(), { parentID: failedID, answers: { port: "9999" } }),
    ).rejects.toThrow("Retry keeps the confirmed answers");
    head = "c".repeat(40);
    await expect(ctrl.start(pid, u, uid(), { parentID: failedID })).rejects.toThrow(
      "Continue the retained setup inspection",
    );
    expect(calls).toBe(3);

    head = "a".repeat(40);
    await ctrl.stop(pid, u, retryID);
    let failedParent = failedID;
    for (let i = 0; i < 9; i++) {
      const id = uid();
      await addRow(id, "failed", failedParent, {}, null, "Earlier inspection failed");
      failedParent = id;
    }
    const recoveredID = uid();
    expect((await go(recoveredID, { parentID: failedParent }))?.state).toBe("proposal");
    expect(contexts.at(-1)).toEqual([
      { question: "Which port should Kabiro use?", answer: "4321" },
    ]);
    expect(calls).toBe(4);
    await ctrl.stop(pid, u, recoveredID);

    const qOut = out(
      "Owned bounded question history",
      [],
      [{ id: "port", question: "Which port should Kabiro use?" }],
    );
    let qParent = initialID;
    for (let i = 0; i < 7; i++) {
      const id = uid();
      await addRow(id, "superseded", qParent, { port: "4321" }, qOut);
      qParent = id;
    }
    const eighthFailedID = uid();
    await addRow(eighthFailedID, "failed", qParent, { port: "4321" });
    const eighthRetryID = uid();
    expect((await go(eighthRetryID, { parentID: eighthFailedID }))?.state).toBe("proposal");
    expect(contexts.at(-1)).toHaveLength(8);
    expect(calls).toBe(5);
    await ctrl.stop(pid, u, eighthRetryID);

    const ninthQ = uid(),
      ninthF = uid();
    await addRow(ninthQ, "superseded", qParent, { port: "4321" }, qOut);
    await addRow(ninthF, "failed", ninthQ, { port: "4321" });
    expect((await go(uid(), { parentID: ninthF }))?.state).toBe("failed");
    expect(calls).toBe(5);

    const cyclicID = uid();
    await addRow(cyclicID, "failed", cyclicID);
    expect((await go(uid(), { parentID: cyclicID }))?.state).toBe("failed");
    expect(calls).toBe(5);

    invalidRecipe = true;
    const invalidID = uid();
    const invalid = await go(invalidID);
    expect(invalid).toMatchObject({ state: "failed", output: null });
    expect(invalid?.failure).toContain("omitted required configuration");
    invalidRecipe = false;
    const correctedID = uid();
    expect((await go(correctedID, { parentID: invalidID }))?.state).toBe("proposal");
    expect(feedbacks.at(-1)).toBe(invalid?.failure ?? undefined);
    await ctrl.start(pid, u, correctedID, { parentID: invalidID });
    expect(calls).toBe(7);
    expect(sourceReads).toBe(14);
    expect(
      (
        await db.client`
          SELECT item->>'state' AS state, item->>'failure' AS failure
          FROM kabiro.project p,
            jsonb_array_elements(COALESCE(p.setup_state->'inspections', '[]'::jsonb)) AS item
          WHERE p.id=${pid} AND item->>'id'=${invalidID}`
      )[0],
    ).toMatchObject({
      state: "failed",
      failure: invalid?.failure,
    });

    let revID = correctedID;
    for (let i = 0; i < 9; i++) {
      const retained = (await ctrl.view(pid, u))?.output;
      const nextID = uid();
      const correction = `Preserve the current recipe; review correction ${i + 1}.`;
      expect(
        (await go(nextID, { parentID: revID, answers: { [setupFeedbackKey]: correction } }))?.state,
      ).toBe("proposal");
      expect(prevProps.at(-1)).toEqual(retained);
      expect(contexts.at(-1)).toContainEqual({
        question: "Requested configuration changes",
        answer: correction,
      });
      revID = nextID;
    }
    await ctrl.stop(pid, u, revID);
    const eighthBase = uid();
    const reviewedOut = out("Owned retry application", files);
    await addRow(eighthBase, "proposal", eighthFailedID, {}, reviewedOut);
    const eighthRevID = uid();
    expect(
      (
        await go(eighthRevID, {
          parentID: eighthBase,
          answers: { [setupFeedbackKey]: "Correct only the native installer asset name." },
        })
      )?.state,
    ).toBe("proposal");
    expect(prevProps.at(-1)).toEqual(reviewedOut);
    expect(contexts.at(-1)).toHaveLength(9);

    invalidRecipe = true;
    const failedRevID = uid();
    expect(
      (
        await go(failedRevID, {
          parentID: eighthRevID,
          answers: { [setupFeedbackKey]: "Preserve the recipe and correct only its installer." },
        })
      )?.state,
    ).toBe("failed");
    invalidRecipe = false;
    const recRevID = uid();
    expect((await go(recRevID, { parentID: failedRevID }))?.state).toBe("proposal");
    expect(prevProps.at(-1)).toEqual(reviewedOut);
    expect(contexts.at(-1)).toContainEqual({
      question: "Requested configuration changes",
      answer: "Preserve the recipe and correct only its installer.",
    });
    const settledCalls = calls;
    await ctrl.start(pid, u, recRevID, { parentID: failedRevID });
    expect(calls).toBe(settledCalls);
    await ctrl.stop(pid, u, recRevID);

    const interruptedID = uid();
    await addRow(interruptedID, "inspecting", null, { port: "4321" });
    await ctrl.recover();
    const rec = await ctrl.view(pid, u);
    expect(rec?.state).toBe("failed");
    expect(rec?.failure).toContain("interrupted");
    expect(calls).toBe(settledCalls);
    expect(
      (
        await db.client`
          SELECT item->'answers' AS answers
          FROM kabiro.project p,
            jsonb_array_elements(COALESCE(p.setup_state->'inspections', '[]'::jsonb)) AS item
          WHERE p.id=${pid} AND item->>'id'=${interruptedID}`
      )[0]?.["answers"],
    ).toEqual({ port: "4321" });
  } finally {
    await ctrl.settle();
    await db.client.end();
    await iso.dispose();
  }
});

test("setup inference does not retain the application's only pooled database connection", async () => {
  const iso = await kabiroProcess();
  const db = iso.connect(1);
  const u = uid(),
    pid = uid(),
    cmdID = uid();
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  let work: Promise<unknown> | undefined;
  let ctrl: ReturnType<typeof createSetupInspection> | undefined;
  let gens = 0;
  let latestAnswers: Record<string, string> | undefined;
  let latestCtx: readonly { question: string; answer: string }[] | undefined;
  const cfg = (await starterFiles(controlledStarterInput)).filter((f) => configurationPath(f.path));
  let srcCommit = "a".repeat(40);
  try {
    await seedProject(db, `pool-${pid.slice(0, 8)}`, "https://forge.test/owned/pool", u, pid);
    const forge = createForgejoClient({
      apiURL: "https://forge.test/api/v1/",
      token: "owned-fixture",
      fetch: async (url) => {
        const p = String(url);
        if (p.endsWith("/branches/main"))
          return Response.json({ name: "main", commit: { id: srcCommit } });
        if (p.includes("/git/trees/"))
          return Response.json({
            sha: "a".repeat(40),
            truncated: false,
            tree: [{ path: "package.json", type: "blob", sha: "b".repeat(40), size: 40 }],
          });
        if (p.endsWith("/repos/owned/pool"))
          return Response.json({ name: "pool", owner: { login: "owned" }, default_branch: "main" });
        throw new Error(`Unsupported owned fixture path: ${new URL(p).pathname}`);
      },
    });
    ctrl = makeInspection(db, forge, {
      generate: async (input) => {
        gens++;
        latestAnswers = input.answers;
        latestCtx = input.context;
        entered.resolve();
        await release.promise;
        return out(
          "Owned application",
          gens === 1 ? [] : cfg,
          gens === 1
            ? [
                { id: "port", question: "Which port should the app use?" },
                { id: "health", question: "Which existing health path is available?" },
              ]
            : [],
        );
      },
    });
    work = ctrl.start(pid, u, cmdID);
    await Promise.race([
      entered.promise,
      Bun.sleep(1500).then(() => {
        throw new Error("Setup inference was blocked by its own reserved pool connection");
      }),
    ]);
    const start = performance.now();
    const [read] = await Promise.race([
      db.client`SELECT 1 AS available`,
      Bun.sleep(1500).then(() => {
        throw new Error("Application pool remained occupied during inference");
      }),
    ]);
    expect(read?.["available"]).toBe(1);
    expect(performance.now() - start).toBeLessThan(1500);
    release.resolve();
    await work;
    await ctrl.settle();
    expect((await ctrl.view(pid, u))?.state).toBe("proposal");

    const contID = uid();
    const cont = { parentID: cmdID, answers: { health: "/health", port: "3000" } };
    await ctrl.start(pid, u, contID, cont);
    await ctrl.settle();
    expect(gens).toBe(2);
    await ctrl.start(pid, u, contID, cont);
    await ctrl.start(pid, u, contID, {
      parentID: cmdID,
      answers: { port: "3000", health: "/health" },
    });
    expect(gens).toBe(2);
    await expect(
      ctrl.start(pid, u, contID, { parentID: cmdID, answers: { port: "4000", health: "/health" } }),
    ).rejects.toThrow("different work");

    const revID = uid();
    const feedback = "Use the pinned Node image and retain the established behavioral checks.";
    const rev = { parentID: contID, answers: { $feedback: feedback } };
    await ctrl.start(pid, u, revID, rev);
    await ctrl.settle();
    expect(gens).toBe(3);
    expect(latestAnswers?.["$feedback"]).toBe(feedback);
    expect(latestCtx).toContainEqual({
      question: "Requested configuration changes",
      answer: feedback,
    });
    expect(latestCtx).toContainEqual({
      question: "Which port should the app use?",
      answer: "3000",
    });
    await ctrl.start(pid, u, revID, rev);
    expect(gens).toBe(3);
    await expect(
      ctrl.start(pid, u, revID, { ...rev, answers: { $feedback: "Different instructions" } }),
    ).rejects.toThrow("different work");
    srcCommit = "c".repeat(40);
    await expect(
      ctrl.start(pid, u, uid(), { parentID: revID, answers: { $feedback: feedback } }),
    ).rejects.toThrow("Source changed");
    expect(gens).toBe(3);

    srcCommit = "a".repeat(40);
    const confirmedCommit = "d".repeat(40);
    let applies = 0,
      merges = 0;
    forge.ensureDefaultBranchProtection = async () => {};
    forge.protectSetupWorkflow = async () => {};
    forge.applySetupFiles = async (input) => {
      expect(input.repository).toEqual({ owner: "owned", name: "pool" });
      expect(input.baseCommit).toBe("a".repeat(40));
      expect(input.files).toEqual(cfg);
      expect(
        (
          await db.client`SELECT actor_id FROM kabiro.audit_event WHERE kind='projects.setup_confirmation' AND dedupe_key=${`projects.setup_confirmation:${revID}`}`
        )[0]?.["actor_id"],
      ).toBe(u);
      expect(
        (
          await db.client`
            SELECT item->>'state' AS state, item->'output' AS output
            FROM kabiro.project p,
              jsonb_array_elements(COALESCE(p.setup_state->'inspections', '[]'::jsonb)) AS item
            WHERE p.id=${pid} AND item->>'id'=${revID}`
        )[0],
      ).toMatchObject({ state: "confirming", output: { files: cfg } });
      if (++applies === 1) throw new ForgeAmbiguousWriteError("Owned unconfirmed setup write");
      return confirmedCommit;
    };
    forge.ensurePullRequest = async (i) => ({
      number: 1,
      url: "https://forge.test/owned/pool/pulls/1",
      state: "open",
      merged: false,
      baseBranch: i.baseBranch,
      baseSha: "a".repeat(40),
      headBranch: i.headBranch,
      headSha: confirmedCommit,
    });
    forge.mergeInitialSetupWorkflow = async (_r, _p, commit, branch, base) => {
      expect(base).toBe("a".repeat(40));
      expect(commit).toBe(confirmedCommit);
      merges++;
      srcCommit = commit;
      return { name: branch, headSha: commit };
    };
    const confirmDb = iso.connect(2);
    const confirming = makeInspection(confirmDb, forge, {
      model: async () => {
        throw new Error("Confirmation must not commission inference");
      },
      connection: async () => {
        throw new Error("Confirmation must not connect a model");
      },
    });
    try {
      await expect(confirming.confirm(pid, u, revID)).rejects.toThrow("unconfirmed");
      expect((await ctrl.view(pid, u))?.state).toBe("confirming");
      expect(gens).toBe(3);
      expect((await confirming.confirm(pid, u, revID))?.state).toBe("confirmed");
      await confirming.confirm(pid, u, revID);
      expect(applies).toBe(2);
      expect(merges).toBe(1);
      expect(
        await db.client`SELECT id FROM kabiro.audit_event WHERE kind='projects.setup_confirmation' AND dedupe_key=${`projects.setup_confirmation:${revID}`}`,
      ).toHaveLength(1);
      expect(gens).toBe(3);
    } finally {
      await confirmDb.client.end({ timeout: 2 });
    }
  } finally {
    release.resolve();
    await db.client.end({ timeout: 0 });
    await work?.catch(() => undefined);
    await ctrl?.settle();
    await iso.dispose();
  }
}, 30_000);

test("actual Forgejo atomically applies only confirmed missing setup files and recovers lost commit response", async () => {
  const id = uid();
  const dir = resolve(".kabiro/test-results/setup-inspection", id);
  await mkdir(dir, { recursive: true });
  const forgeHost = await ownedMonitoringForge(dir, id);
  const proc = await kabiroProcess().catch(async (cause) => {
    await forgeHost.dispose();
    throw cause;
  });
  const db = proc.connect();
  const mgr = uid(),
    contrib = uid(),
    pid = uid(),
    setupID = uid();
  const repo = { owner: forgeHost.owner, name: `owned-inspection-${pid.slice(0, 8)}` };
  const apiURL = `${forgeHost.origin}/api/v1/`;
  let loseRes = false,
    gens = 0,
    ready = 0,
    waitStop = false;
  const forge = createForgejoClient({
    apiURL,
    token: forgeHost.token,
    fetch: async (url, options) => {
      const res = await fetch(url, options);
      if (loseRes && options?.method === "POST" && String(url).endsWith("/contents") && res.ok) {
        loseRes = false;
        await res.body?.cancel();
        throw new DOMException("owned lost file acknowledgement", "AbortError");
      }
      return res;
    },
  });
  try {
    await forge.createSetupRepository({ repository: repo, setupID });
    await forge.createSetupFiles({
      repository: repo,
      branch: "main",
      setupID,
      files: [
        {
          path: "package.json",
          content: '{"scripts":{"dev":"node server.js","test":"node --test"}}',
        },
        { path: "server.js", content: 'console.log("owned application");\n' },
      ],
    });
    await seedProject(db, repo.name, `${forgeHost.origin}/${repo.owner}/${repo.name}`, mgr, pid);
    await db.client`INSERT INTO auth."user"(id,name,email) VALUES(${contrib},'Owned inspection',${`${contrib}@inspection.test`})`;
    await db.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,manage_project,updated_by) VALUES(${pid},${contrib},'product-contributor',false,${mgr})`;
    await db.client`UPDATE kabiro.project
      SET setup_state = setup_state || jsonb_build_object(
        'repositoryIntent',
        ${JSON.stringify({
          commandID: uid(),
          setupID,
          userID: mgr,
          projectID: pid,
          name: "Owned import",
          slug: repo.name,
          kind: "import",
          sourceURL: "https://github.com/owned/import",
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
    await expect(requireSetupReady(db.client, pid)).rejects.toThrow("Confirm");
    const files = [
      { path: nativeProjectTemplate.path, content: nativeProjectTemplate.content },
      {
        path: ".kabiro/system.json",
        content: JSON.stringify({
          version: 1,
          primaryApp: "web",
          apps: [
            {
              id: "web",
              label: "Web",
              command: ["npm", "run", "dev"],
              port: 4300,
              healthPath: "/health",
            },
          ],
        }),
      },
      {
        path: ".forgejo/workflows/kabiro-verification.yml",
        content:
          "name: Verification\non: pull_request\njobs:\n  verify:\n    runs-on: kabiro-verification\n    steps:\n      - run: npm test\n",
      },
    ];
    const ctrl = makeInspection(db, forge, {
      forgeURL: apiURL,
      forgeOwner: repo.owner,
      model: async () => ({
        modelID: "controlled-setup-model",
        connectionID: null,
        connectionVersion: null,
      }),
      connection: async () => ({ apiKey: "not-a-production-key" }),
      ready: async () => {
        ready++;
        const now = new Date().toISOString();
        await db.client`UPDATE kabiro.project SET setup_readiness=jsonb_set(setup_readiness,'{configuration}',
          ${JSON.stringify({ id: uid(), state: "ready", payload: { task: "configuration", commandId: uid() }, result: null, error: null, createdBy: mgr, createdAt: now, updatedAt: now, completedAt: now })}::jsonb)
          WHERE id=${pid} AND (setup_readiness->'configuration') IS NULL`;
      },
      generate: async (input) => {
        gens++;
        if (waitStop) {
          input.signal.throwIfAborted();
          await new Promise((r) => input.signal.addEventListener("abort", r, { once: true }));
          input.signal.throwIfAborted();
        }
        expect(input.paths).toContain("server.js");
        expect(await input.read("server.js")).toContain("owned application");
        const base = out("An application fixture with its existing Node scripts.");
        if (!input.answers?.["health"] && !input.context?.length)
          return {
            ...base,
            uncertainty: ["Health endpoint needs confirmation."],
            questions: [{ id: "health", question: "Which existing health path is available?" }],
          };
        if (!input.answers?.["start"]) {
          expect(input.context).toEqual([
            { question: "Which existing health path is available?", answer: "/health" },
          ]);
          return {
            ...base,
            questions: [{ id: "start", question: "Which existing command starts the app?" }],
          };
        }
        expect(input.context).toEqual([
          { question: "Which existing health path is available?", answer: "/health" },
          { question: "Which existing command starts the app?", answer: "npm run dev" },
        ]);
        return {
          ...base,
          services: [{ name: "Web", description: "HTTP application", port: 4300 }],
          files,
        };
      },
    });
    const step = async (stepID: string, opts?: Parameters<typeof ctrl.start>[3]) => {
      await ctrl.start(pid, mgr, stepID, opts);
      await ctrl.settle();
      return ctrl.view(pid, mgr);
    };
    await expect(ctrl.start(pid, contrib, uid())).rejects.toThrow("Manager");
    waitStop = true;
    const stoppedID = uid();
    await ctrl.start(pid, mgr, stoppedID);
    await expect(ctrl.stop(pid, contrib, stoppedID)).rejects.toThrow("Manager");
    await ctrl.stop(pid, mgr, stoppedID);
    await ctrl.settle();
    expect((await ctrl.view(pid, mgr))?.state).toBe("superseded");
    expect(ready).toBe(0);

    waitStop = false;
    gens = 0;
    const cmdID = uid();
    expect((await step(cmdID))?.state).toBe("proposal");
    const before = await forge.getDefaultBranch(repo);
    expect(await forge.listFiles(repo, before.headSha)).toHaveLength(2);
    await ctrl.start(pid, mgr, cmdID);
    expect(gens).toBe(1);
    await expect(ctrl.confirm(pid, mgr, cmdID)).rejects.toThrow("Answer");
    await ctrl.stop(pid, mgr, cmdID);
    const replID = uid();
    await step(replID);
    expect(gens).toBe(2);
    await expect(
      ctrl.start(pid, mgr, uid(), { parentID: cmdID, answers: { health: "/health" } }),
    ).rejects.toThrow("changed");
    const ansID = uid();
    expect(
      (await step(ansID, { parentID: replID, answers: { health: "/health" } }))?.output
        ?.questions[0]?.id,
    ).toBe("start");
    expect(gens).toBe(3);
    const finalID = uid();
    expect(
      (await step(finalID, { parentID: ansID, answers: { start: "npm run dev" } }))?.state,
    ).toBe("proposal");

    await forge.ensureDefaultBranchProtection(repo, "main", false);
    await forge.protectSetupWorkflow(repo, "main");
    loseRes = true;
    await ctrl.confirm(pid, mgr, finalID);
    await forge.protectSetupWorkflow(repo, "main");
    expect(loseRes).toBe(false);
    expect((await ctrl.view(pid, mgr))?.state).toBe("confirmed");
    const after = await forge.getDefaultBranch(repo);
    expect(after.headSha).not.toBe(before.headSha);
    expect(await forge.listFiles(repo, after.headSha)).toHaveLength(5);
    expect(await forge.getFile(repo, "server.js", after.headSha)).toBe(
      'console.log("owned application");\n',
    );
    await ctrl.confirm(pid, mgr, finalID);
    expect(ready).toBe(1);
    await requireSetupReady(db.client, pid);
    await ctrl.start(pid, mgr, uid());
    expect((await ctrl.view(pid, mgr))?.state).toBe("complete");
    expect(gens).toBe(4);
  } finally {
    try {
      await db.client.end({ timeout: 2 });
      await proc.dispose();
    } finally {
      await forgeHost.dispose();
    }
  }
}, 90_000);
