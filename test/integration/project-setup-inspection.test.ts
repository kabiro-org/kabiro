import { expect, test } from "bun:test";
import { setupFeedbackKey } from "#domain/project";
import { createForgejoClient, ForgeAmbiguousWriteError } from "#forge/forge";
import { readableCodePath } from "../../apps/kabiro/src/planning/knowledge/code-read";
import { kabiroForgeSource } from "../../apps/kabiro/src/planning/knowledge/forge-source";
import { configurationPath } from "../../apps/kabiro/src/platform/setup/configuration";
import { requireSetupReady } from "../../apps/kabiro/src/platform/setup/execution-gate";
import { createSetupInspection } from "../../apps/kabiro/src/platform/setup/inspection";
import { starterFiles } from "../../apps/kabiro/src/platform/setup/starter";
import { kabiroProcess } from "../fixtures/kabiro-process";
import { controlledStarterInput } from "../fixtures/starter";

const uid = () => crypto.randomUUID();
type Opts = Parameters<typeof createSetupInspection>[0];
type Db = ReturnType<Awaited<ReturnType<typeof kabiroProcess>>["connect"]>;

async function seedProject(db: Db, slug: string, repoUrl: string, mgr: string, pid: string) {
  await db.client`INSERT INTO auth."user"(id,name,email) VALUES(${mgr},'Setup manager',${`${mgr}@setup.test`})`;
  await db.client`INSERT INTO kabiro.project(id,slug,name,repository_url,default_branch,actor_template_path,created_by)
    VALUES(${pid},${slug},'Setup proof',${repoUrl},'main','.kabiro/actor-template.json',${mgr})`;
  await db.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,manage_project,updated_by) VALUES(${pid},${mgr},'developer',true,${mgr})`;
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

test("setup inspection enforces RBAC, filters sensitive files, retains answers on retry/feedback, and recovers interrupted runs", async () => {
  const iso = await kabiroProcess();
  const db = iso.connect();
  const [mgr, contrib, pid] = [uid(), uid(), uid()];
  let head = "a".repeat(40);
  let calls = 0;
  const contexts: (readonly { question: string; answer: string }[] | undefined)[] = [];
  const prevProps: unknown[] = [];
  const cfg = (await starterFiles(controlledStarterInput)).filter((f) => configurationPath(f.path));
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
    await seedProject(
      db,
      `inspect-${pid.slice(0, 8)}`,
      "https://forge.test/owned/inspect",
      mgr,
      pid,
    );
    await db.client`INSERT INTO auth."user"(id,name,email) VALUES(${contrib},'Contributor',${`${contrib}@setup.test`})`;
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
      (await go(revID, { parentID: retryID, answers: { [setupFeedbackKey]: feedback } }))?.state,
    ).toBe("proposal");
    expect(prevProps.at(-1)).toEqual(prev);

    head = "c".repeat(40);
    await expect(
      ctrl.start(pid, mgr, uid(), { parentID: revID, answers: { [setupFeedbackKey]: feedback } }),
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
    await db.client.end();
    await iso.dispose();
  }
}, 30_000);

test("setup confirmation applies files, recovers from ambiguous write, and satisfies setup gate", async () => {
  const iso = await kabiroProcess();
  const db = iso.connect();
  const [mgr, pid] = [uid(), uid()];
  const cfg = (await starterFiles(controlledStarterInput)).filter((f) => configurationPath(f.path));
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
      const now = new Date().toISOString();
      await db.client`UPDATE kabiro.project SET setup_readiness=jsonb_set(setup_readiness,'{configuration}',${JSON.stringify({ id: uid(), state: "ready", payload: { task: "configuration", commandId: uid() }, result: null, error: null, createdBy: mgr, createdAt: now, updatedAt: now, completedAt: now })}::jsonb) WHERE id=${pid}`;
    },
  });

  try {
    await seedProject(
      db,
      `confirm-${pid.slice(0, 8)}`,
      "https://forge.test/owned/confirm",
      mgr,
      pid,
    );
    await db.client`UPDATE kabiro.project SET setup_state=setup_state || jsonb_build_object('repositoryIntent',${JSON.stringify({ commandID: uid(), setupID: uid(), userID: mgr, projectID: pid, name: "Owned import", slug: "confirm", kind: "import", sourceURL: "https://github.com/owned/import", credentialKey: null, fingerprint: "a".repeat(64), state: "committed", defaultBranch: "main", error: null, credentialRemovedAt: null, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), completedAt: new Date().toISOString() })}::jsonb) WHERE id=${pid}`;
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
    await db.client.end();
    await iso.dispose();
  }
}, 30_000);
