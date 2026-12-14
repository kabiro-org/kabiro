import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { drizzleTransaction } from "#db/client";
import {
  forgeBinding,
  forgeBindingDatabase,
  forgeRepositoryBindingMatrix,
  useForgeBindingEnvironment,
} from "../../../../../test/support/forge-repository-binding";
import { createKnowledgeController } from "./controller";
import { kabiroForgeSource } from "./forge-source";
import { listDirectory, repositoryMap } from "./generation-support";
import { createKnowledgePages } from "./page-operations";
import {
  createKnowledgeRepository,
  type KnowledgeGenerationRecord,
  type ProjectKnowledgeState,
} from "./repository-source";
import { repositoryBrowserURL, repositoryLink } from "./source-link";
import { createWikiSourceUpdates, wikiHookSecret } from "./source-updates";

test("repositoryMap orients concisely, prioritizes native contracts, and pages directories", () => {
  const f = (path: string, size: number) => ({ path, size });
  const files = [
    f("README.md", 100),
    f("package.json", 200),
    f("apps/web/package.json", 200),
    f("apps/web/src/pages/index.astro", 900),
    f("apps/web/src/pages/about.astro", 800),
    f("packages/forms-core/src/model.ts", 3000),
    f("docs/guide.md", 500),
  ];
  expect(
    repositoryMap([f("README", 13), f("docs/readme", 30), f("README.backup", 20)]).documents,
  ).toEqual(["README", "docs/readme"]);

  const map = repositoryMap(files);
  expect(map).toMatchObject({
    files: 7,
    manifests: ["package.json", "apps/web/package.json"],
    documents: ["README.md", "docs/guide.md"],
  });
  expect(map.directories[0]).toBe("apps/ (3 files)");
  expect(map.directories).toContain("  web/ (3 files)");
  expect(JSON.stringify(map)).not.toContain("model.ts");

  const native = [
    f("package.json", 200),
    f(".kabiro/system.json", 300),
    f(".kabiro/actor-template.json", 500),
  ];
  expect(repositoryMap(native).manifests).toEqual([
    ".kabiro/actor-template.json",
    ".kabiro/system.json",
    "package.json",
  ]);

  const actor = "ops/native/project-runtime.json";
  const monorepo = [
    ...Array.from({ length: 60 }, (_, i) => f(`packages/package-${i}/package.json`, 200)),
    f(".kabiro/system.json", 300),
    f(actor, 500),
  ];
  const bounded = repositoryMap(monorepo, actor);
  expect(bounded.manifests.slice(0, 2)).toEqual([actor, ".kabiro/system.json"]);
  expect(bounded.manifests).toHaveLength(40);
  expect(repositoryMap(monorepo, "missing/actor.json").manifests).not.toContain(
    "missing/actor.json",
  );

  const large = Array.from({ length: 5000 }, (_, i) =>
    f(`apps/a-${i % 50}/src/f-${i % 40}/f-${i}.ts`, 1000),
  );
  expect(JSON.stringify(repositoryMap(large)).length).toBeLessThan(12_000);

  expect(listDirectory(files, "").entries).toEqual([
    "apps/ (3 files)",
    "docs/ (1 files)",
    "packages/ (1 files)",
    "package.json (200 bytes)",
    "README.md (100 bytes)",
  ]);
  expect(listDirectory(files, "apps/web/src/pages/", 1, 1)).toMatchObject({
    entries: ["apps/web/src/pages/index.astro (900 bytes)"],
    nextOffset: null,
  });
  expect(listDirectory(files, "apps/web/src/pages", 0, 1).nextOffset).toBe(1);
  expect(listDirectory(files, "missing").entries).toEqual([]);
});

test("repository and document search caches coalesce reads, retry failures, and enforce size/count bounds", async () => {
  const origin = {
    apiURL: "http://forge.test/api/v1/",
    publicURL: "https://git.test",
    owner: "owned",
  };
  let activeProject = { id: "a", name: "a", url: "https://git.test/owned/a.git" };
  const fakeDb = {
    db: {
      select: () => ({
        from: () => ({
          where: () => {
            const rows = [
              {
                id: activeProject.id,
                name: activeProject.name,
                repositoryURL: activeProject.url,
                defaultBranch: "main",
                actorTemplatePath: ".kabiro/actor-template.json",
              },
            ];
            return Object.assign(Promise.resolve(rows), {
              orderBy: () => ({ limit: async () => [] }),
            });
          },
        }),
      }),
    },
  } as never;

  let invReads = 0;
  let blobReads = 0;
  let currentFiles = [{ path: "README.md", sha: "blob", size: 4 }];
  let readFileImpl: (path: string, commit: string) => Promise<string> = async () => {
    blobReads++;
    return "body";
  };
  const repo = createKnowledgeRepository(
    fakeDb,
    {
      getDefaultBranch: async () => ({ name: "main", headSha: "c1" }),
      listFiles: async () => {
        invReads++;
        return currentFiles;
      },
      getFileInfo: async (_r, path, commit) => ({
        path,
        sha: "sha",
        content: await readFileImpl(path, commit),
      }),
    },
    origin,
    { requireDevelopment: async () => ({}) as never },
  );

  await Promise.all([repo.inventory("a", "c1"), repo.inventory("a", "c1")]);
  await repo.inventory("a", "c2");
  activeProject = { id: "b", name: "b", url: "https://git.test/owned/b.git" };
  await repo.inventory("b", "c1");
  expect(invReads).toBe(3);

  activeProject = { id: "a", name: "a", url: "https://git.test/owned/a.git" };
  const snapA = await repo.inventory("a", "c1");
  expect((await repo.documentContent(snapA, "README.md")).body).toBe("body");
  await repo.documentContent(snapA, "README.md");
  expect(blobReads).toBe(1);

  currentFiles = [{ path: "README.md", sha: "fail", size: 4 }];
  const snapFail = await repo.inventory("a", "c-fail");
  readFileImpl = () => Promise.reject(new Error("offline"));
  await expect(repo.documentContent(snapFail, "README.md")).rejects.toThrow("offline");
  readFileImpl = async () => {
    blobReads++;
    return "body";
  };
  expect((await repo.documentContent(snapFail, "README.md")).body).toBe("body");
  activeProject = { id: "b", name: "b", url: "https://git.test/owned/b.git" };
  const snapB = await repo.inventory("b", "c1");
  await repo.documentContent(snapB, "README.md");
  expect(blobReads).toBe(3);

  activeProject = { id: "a", name: "a", url: "https://git.test/owned/a.git" };
  currentFiles = [{ path: "README.md", sha: "big", size: 100 }];
  const snapBig = await repo.inventory("a", "c-big");
  readFileImpl = async () => "a".repeat(250_001);
  await expect(repo.documentContent(snapBig, "README.md")).rejects.toThrow("size limit");

  let evictReads = 0;
  currentFiles = [
    { path: "README.md", sha: "first", size: 5 },
    ...Array.from({ length: 513 }, (_, i) => ({ path: `docs/f-${i}.md`, sha: `s-${i}`, size: 4 })),
  ];
  const snapEvict = await repo.inventory("a", "c-evict");
  readFileImpl = async (path) => {
    if (path === "README.md") evictReads++;
    return path === "README.md" ? "first" : "body";
  };
  await repo.documentContent(snapEvict, "README.md");
  for (let i = 0; i < 513; i++) await repo.documentContent(snapEvict, `docs/f-${i}.md`);
  await repo.documentContent(snapEvict, "README.md");
  expect(evictReads).toBe(2);

  const lockBody = "package: dependency\n".repeat(24000);
  const lockBytes = Buffer.byteLength(lockBody);
  let lockReads = 0;
  currentFiles = [
    { path: "README.md", sha: "lock", size: 100 },
    { path: "src/lock.ts", sha: "lock", size: lockBytes },
  ];
  const lockCommit = "a".repeat(40);
  const snapLock = await repo.inventory("a", lockCommit);
  readFileImpl = async () => {
    lockReads++;
    return lockBody;
  };
  await Promise.all([
    expect(repo.documentContent(snapLock, "README.md")).rejects.toThrow("size limit"),
    expect(
      repo.code(
        "a",
        { commitSha: lockCommit, path: "src/lock.ts", startLine: 1, lineCount: 2 },
        "u",
      ),
    ).resolves.toMatchObject({ path: "src/lock.ts" }),
  ]);
  await repo.code(
    "a",
    { commitSha: lockCommit, path: "src/lock.ts", startLine: 1, lineCount: 2 },
    "u",
  );
  expect(lockReads).toBe(2);
  await expect(repo.documentContent(snapLock, "README.md")).rejects.toThrow("size limit");

  // Document search cache coalescing, retry, LRU eviction, and byte bounds via createKnowledgePages.
  let docReads = 0;
  let searchCommit = "s-a";
  let searchBody = "Useful content";
  let searchDocFail = false;
  const pages = createKnowledgePages(
    fakeDb,
    {
      inventory: async () => ({
        project: { repositoryURL: "https://git.test/owned/search.git" },
        commitSha: searchCommit,
        files: [{ path: "docs/use.md", sha: `sha-${searchCommit}`, size: 100 }],
      }),
      documentContent: async () => {
        docReads++;
        if (searchDocFail) throw new Error("Unavailable");
        return { body: searchBody };
      },
    } as never,
    { canDevelop: async () => true, requireDevelopment: async () => ({}) as never },
  );

  await Promise.all([pages.search("a", "useful", "u"), pages.search("a", "useful", "u")]);
  expect(docReads).toBe(1);
  searchCommit = "s-b";
  await pages.search("a", "useful", "u");
  expect(docReads).toBe(2);

  searchCommit = "s-fail";
  searchDocFail = true;
  await expect(pages.search("a", "useful", "u")).rejects.toThrow("Unavailable");
  searchDocFail = false;
  expect((await pages.search("a", "useful", "u")).length).toBe(1);

  searchCommit = "s-first";
  await pages.search("a", "useful", "u");
  const readsBeforeEvict = docReads;
  for (let i = 0; i < 32; i++) {
    searchCommit = `s-c-${i}`;
    await pages.search("a", "useful", "u");
  }
  searchCommit = "s-first";
  await pages.search("a", "useful", "u");
  expect(docReads).toBe(readsBeforeEvict + 33);

  searchCommit = "s-huge";
  searchBody = "é".repeat(8 * 1024 * 1024 + 1);
  await expect(pages.search("a", "useful", "u")).rejects.toThrow("size limit");

  const big = "x".repeat(12 * 1024 * 1024);
  searchBody = big;
  searchCommit = "big-a";
  await pages.search("a", "x", "u");
  const readsAfterBigA = docReads;
  searchCommit = "big-b";
  await pages.search("a", "x", "u");
  searchCommit = "big-c";
  await pages.search("a", "x", "u");
  searchCommit = "big-a";
  await pages.search("a", "x", "u");
  expect(docReads).toBe(readsAfterBigA + 3);
});

test("kabiroForgeSource, Source controller binding matrix, and public commit links stay strictly bounded", async () => {
  const api = "http://forge-control.native.test:3000/api/v1/";
  const pub = "https://git.native.test";
  const goodURLs =
    "https://git.native.test/owned/repo.git https://git.native.test/owned/repo http://forge-control.native.test:3000/owned/repo.git".split(
      " ",
    );
  for (const url of goodURLs)
    expect(kabiroForgeSource(url, api, "owned", pub)).toEqual({ owner: "owned", name: "repo" });
  const badURLs =
    "https://foreign.native.test/owned/repo.git http://git.native.test/owned/repo.git https://git.native.test:444/owned/repo.git https://git.native.test/foreign/repo.git https://owned:cred@git.native.test/owned/repo.git https://git.native.test/owned/repo.git?ref=main https://git.native.test/owned/repo.git#source https://git.native.test/nested/owned/repo.git https://git.native.test/owned/repo%2fother.git https://git.native.test//owned/repo.git https://git.native.test/owned/repo.git/ file:///owned/repo.git".split(
      " ",
    );
  for (const bad of badURLs)
    expect(() => kabiroForgeSource(bad, api, "owned", pub)).toThrow("configured Kabiro Forgejo");

  const { accepted, malformed } = forgeRepositoryBindingMatrix();
  const check = (url: string) =>
    kabiroForgeSource(url, forgeBinding.apiURL, forgeBinding.owner, forgeBinding.publicURL);
  for (const { url, repository } of accepted) expect(check(url)).toEqual(repository);
  for (const url of malformed)
    expect(() => check(url)).toThrow(
      expect.objectContaining({ code: "forbidden", message: expect.stringContaining("Forgejo") }),
    );

  const restore = useForgeBindingEnvironment();
  const rev = "a".repeat(40);
  let [repositoryURL, reads, expectedRepo] = ["", 0, { owner: forgeBinding.owner, name: "repo" }];
  const fixture = forgeBindingDatabase(
    () => {
      throw new Error("Source project reads must use the schema-backed query");
    },
    (text, params) => {
      expect(text).toContain('from "kabiro"."project"');
      expect(params).toEqual(["owned-project"]);
      return [["owned-project", "Owned", repositoryURL, "main"]];
    },
  );
  fixture.database.db = drizzleTransaction(fixture.database.client);
  const reader = {
    async getDefaultBranch(repo: { owner: string; name: string }) {
      expect(repo).toEqual(expectedRepo);
      reads++;
      return { name: "main", headSha: rev };
    },
    async listFiles(repo: { owner: string; name: string }, ref: string) {
      expect([repo, ref]).toEqual([expectedRepo, rev]);
      reads++;
      return [{ path: "README.md", size: 10, sha: "b".repeat(40) }];
    },
    async getFileInfo(repo: { owner: string; name: string }, path: string, ref: string) {
      expect([repo, path, ref]).toEqual([expectedRepo, "README.md", rev]);
      reads++;
      return { content: "Owned source", sha: "b".repeat(40) };
    },
  };
  const controller = createKnowledgeController(fixture.database, reader, async () => {
    throw new Error("Source reads cannot start inference");
  });
  try {
    for (const value of accepted) {
      repositoryURL = value.url;
      expectedRepo = value.repository;
      expect(await controller.documents("owned-project")).toMatchObject({ commitSha: rev });
      expect(await controller.document("owned-project", "README.md")).toMatchObject({
        body: "Owned source",
        commitSha: rev,
      });
    }
    const before = reads;
    for (repositoryURL of malformed) {
      await expect(controller.documents("owned-project")).rejects.toMatchObject({
        code: "forbidden",
      });
      await expect(controller.document("owned-project", "README.md")).rejects.toMatchObject({
        code: "forbidden",
      });
      expect(reads).toBe(before);
    }
  } finally {
    await controller.close();
    restore();
  }

  const origins = {
    browser: "https://git.example.com",
    transport: "http://kabiro-forgejo.kabiro.svc:3000",
  };
  const browser = repositoryBrowserURL(
    "http://kabiro-forgejo.kabiro.svc:3000/kabiro/project.git",
    origins,
  );
  if (!browser) throw new Error("Missing browser URL");
  expect(browser).toBe("https://git.example.com/kabiro/project.git");
  expect(repositoryBrowserURL(browser, origins)).toBe(browser);
  expect(repositoryBrowserURL("https://elsewhere.example/team/app.git", origins)).toBe(
    "https://elsewhere.example/team/app.git",
  );
  expect(repositoryBrowserURL("https://git.example.com/team/app.git")).toBe(
    "https://git.example.com/team/app.git",
  );
  const badBrowser =
    "http://key@kabiro-forgejo.kabiro.svc:3000/team/app.git file:///tmp/repo javascript:alert(1) not-a-url".split(
      " ",
    );
  for (const bad of badBrowser) expect(repositoryBrowserURL(bad, origins)).toBeUndefined();
  expect(
    repositoryBrowserURL("https://git.example.com/team/app.git", {
      ...origins,
      browser: "https://key@git.example.com",
    }),
  ).toBeUndefined();
  expect(repositoryLink("https://forge.example/team/app.git", rev, "docs/A guide.md")).toBe(
    `https://forge.example/team/app/src/commit/${rev}/docs/A%20guide.md`,
  );
  expect(repositoryLink("https://forge.example/team/app.git", rev)).toBe(
    `https://forge.example/team/app/commit/${rev}`,
  );
  expect(repositoryLink("javascript:alert(1)", rev)).toBeUndefined();
  expect(repositoryLink("https://key@forge.example/app", rev)).toBeUndefined();
  expect(repositoryLink("https://forge.example/team/app", rev, "../secret")).toBeUndefined();
});

test.each([
  ["succeeded generation advances handledVersion", "succeeded" as const, "a".repeat(40), "2"],
  ["failed generation advances handledVersion", "failed" as const, "a".repeat(40), "2"],
  ["running generation keeps waiting", "running" as const, "a".repeat(40), "1"],
  ["stale commit generation keeps waiting", "succeeded" as const, "b".repeat(40), "1"],
])(
  "wiki source updates drain (%s), ensure skips matching hooks, and repair filters settled projects",
  async (_label, genState, genSha, expectedHandled) => {
    const projectID = "11111111-1111-4111-8111-111111111111";
    const headSha = "a".repeat(40);
    const now = new Date(Date.now() - 5_000).toISOString();
    let knowledgeState: ProjectKnowledgeState = {
      generation: {
        id: "22222222-2222-4222-8222-222222222222",
        projectId: projectID,
        state: genState,
        sourceCommitSha: genSha,
        pageCount: null,
        failure: genState === "failed" ? "Model error" : null,
        createdBy: "33333333-3333-4333-8333-333333333333",
        modelId: "m1",
        attemptId: null,
        modelConnectionId: null,
        modelConnectionVersion: null,
        progress: null,
        createdAt: now,
        updatedAt: now,
        completedAt: genState === "running" ? null : now,
      },
      lastSucceededCommitSha: genState === "succeeded" ? genSha : null,
      sourceUpdate: {
        id: "44444444-4444-4444-8444-444444444444",
        projectId: projectID,
        state: "ready",
        targetUrl: `https://kabiro.test/api/wiki/source-events/${projectID}`,
        hookId: 9,
        configDigest: createHash("sha256")
          .update(
            JSON.stringify({
              target: `https://kabiro.test/api/wiki/source-events/${projectID}`,
              branchFilter: "main",
              events: ["push"],
              secretHash: createHash("sha256")
                .update(wikiHookSecret("s".repeat(32), projectID))
                .digest("hex"),
            }),
          )
          .digest("hex"),
        eventVersion: "2",
        handledVersion: "1",
        nextAttemptAt: now,
        error: null,
        createdAt: now,
        updatedAt: now,
      },
    };
    let updates = 0;
    const fixture = forgeBindingDatabase(
      () => [],
      (text, params) => {
        if (text.includes("pg_notify")) return [];
        if (text.startsWith("update")) {
          updates++;
          const next = params[0];
          knowledgeState = (
            typeof next === "string" ? JSON.parse(next) : next
          ) as ProjectKnowledgeState;
          return [];
        }
        if (text.includes('"repository_url"')) {
          return [[`${forgeBinding.publicURL}/${forgeBinding.owner}/repo.git`, "main"]];
        }
        if (text.includes('"setup_readiness"')) {
          return [[knowledgeState, {}]];
        }
        if (text.includes("handledVersion")) {
          const latest = knowledgeState.sourceUpdate;
          if (
            latest &&
            BigInt(latest.handledVersion) < BigInt(latest.eventVersion) &&
            Date.parse(latest.nextAttemptAt) <= Date.now()
          ) {
            return [[projectID, knowledgeState]];
          }
          return [];
        }
        if (text.includes("->>'configDigest'")) {
          const latest = knowledgeState.sourceUpdate;
          return [
            [
              projectID,
              "main",
              latest?.state ?? "",
              latest?.targetUrl ?? "",
              latest?.configDigest ?? null,
            ],
          ];
        }
        if (text.includes('"knowledge_state"')) {
          return [[knowledgeState]];
        }
        return [];
      },
    );
    fixture.database.db = drizzleTransaction(fixture.database.client);
    let configures = 0;
    let creates = 0;
    let hooks = [
      {
        id: 9,
        active: true,
        events: ["push"],
        targetURL: `https://kabiro.test/api/wiki/source-events/${projectID}`,
        branchFilter: "main",
      },
    ];
    const sourceUpdates = createWikiSourceUpdates({
      database: fixture.database,
      apiURL: forgeBinding.apiURL,
      publicURL: forgeBinding.publicURL,
      owner: forgeBinding.owner,
      receiverURL: "https://kabiro.test",
      signingKey: "s".repeat(32),
      reconcile: async () => false,
      forge: {
        listPushHooks: async () => hooks,
        createPushHook: async () => {
          creates++;
          return 10;
        },
        configurePushHook: async (_repo, id) => {
          configures++;
          return id;
        },
        getDefaultBranch: async () => ({ name: "main", headSha }),
      },
    });

    expect(await sourceUpdates.drain()).toBe(true);
    expect(knowledgeState.sourceUpdate?.handledVersion).toBe(expectedHandled);
    expect(await sourceUpdates.drain()).toBe(false);

    // Matching Forgejo hook skips configurePushHook and skips redundant DB write when already ready.
    const updatesBeforeEnsure = updates;
    await sourceUpdates.ensure(projectID);
    expect([creates, configures, updates - updatesBeforeEnsure]).toEqual([0, 0, 0]);

    // Settled project is filtered out in SQL by repair(), returning false when idle.
    expect(await sourceUpdates.repair()).toBe(false);

    // Drifted Forgejo hook triggers configurePushHook and 1 clean DB update when state isn't ready.
    const [firstHook] = hooks;
    const firstUpdate = knowledgeState.sourceUpdate;
    if (!firstHook || !firstUpdate) throw new Error("Expected fixture hook and sourceUpdate");
    hooks = [{ ...firstHook, branchFilter: "develop" }];
    knowledgeState.sourceUpdate = { ...firstUpdate, state: "failed" };
    const updatesBeforeRepair = updates;
    expect(await sourceUpdates.repair()).toBe(true);
    expect([creates, configures, updates - updatesBeforeRepair]).toEqual([0, 1, 1]);
    expect(knowledgeState.sourceUpdate?.state).toBe("ready");

    // Stale configDigest (e.g. secret rotation) triggers repair even when state is ready and targetUrl matches.
    const repairedUpdate = knowledgeState.sourceUpdate;
    if (!repairedUpdate) throw new Error("Expected repaired sourceUpdate");
    hooks = [{ ...firstHook, branchFilter: "main" }];
    knowledgeState.sourceUpdate = {
      ...repairedUpdate,
      state: "ready",
      configDigest: "stale-digest",
    };
    const configuresBeforeRotate = configures;
    const updatesBeforeRotate = updates;
    expect(await sourceUpdates.repair()).toBe(true);
    expect([configures - configuresBeforeRotate, updates - updatesBeforeRotate]).toEqual([1, 1]);
    expect(await sourceUpdates.repair()).toBe(false);
  },
);

test("knowledge controller reconcile short-circuits on attempted headSha before listFiles or model lookup", async () => {
  const restore = useForgeBindingEnvironment();
  const projectID = "11111111-1111-4111-8111-111111111111";
  const userID = "33333333-3333-4333-8333-333333333333";
  const rev = "a".repeat(40);
  const attempted: KnowledgeGenerationRecord = {
    id: "22222222-2222-4222-8222-222222222222",
    projectId: projectID,
    state: "failed",
    sourceCommitSha: rev,
    pageCount: null,
    failure: "Previous failure",
    createdBy: userID,
    modelId: "m1",
    attemptId: null,
    modelConnectionId: null,
    modelConnectionVersion: null,
    progress: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    completedAt: new Date().toISOString(),
  };
  let listFilesCalls = 0;
  let defaultBranchCalls = 0;
  const now = new Date(Date.now() - 5_000).toISOString();
  let knowledgeState: ProjectKnowledgeState = {
    generation: attempted,
    lastSucceededCommitSha: rev,
    sourceUpdate: {
      id: "44444444-4444-4444-8444-444444444444",
      projectId: projectID,
      state: "ready",
      targetUrl: `https://kabiro.test/api/wiki/source-events/${projectID}`,
      hookId: 9,
      eventVersion: "2",
      handledVersion: "1",
      nextAttemptAt: now,
      error: null,
      createdAt: now,
      updatedAt: now,
    },
  };
  const fixture = forgeBindingDatabase(
    () => {
      throw new Error("Reconcile must not run raw queries when headSha is already attempted");
    },
    (text, params) => {
      if (text.includes("pg_notify")) return [];
      if (text.startsWith("update")) {
        const next = params[0];
        knowledgeState = (
          typeof next === "string" ? JSON.parse(next) : next
        ) as ProjectKnowledgeState;
        return [];
      }
      if (text.includes("->'generation' IS NOT NULL")) {
        return [
          [
            projectID,
            `${forgeBinding.publicURL}/${forgeBinding.owner}/repo.git`,
            "main",
            knowledgeState,
            userID,
          ],
        ];
      }
      if (text.includes("handledVersion")) return [[projectID, knowledgeState]];
      if (text.includes('"repository_url"'))
        return [[`${forgeBinding.publicURL}/${forgeBinding.owner}/repo.git`, "main"]];
      if (text.includes('"setup_readiness"')) return [[knowledgeState, {}]];
      if (text.includes('"knowledge_state"')) return [[knowledgeState]];
      throw new Error(`Unexpected query during settled reconcile: ${text}`);
    },
  );
  fixture.database.db = drizzleTransaction(fixture.database.client);
  const forge = {
    async getDefaultBranch() {
      defaultBranchCalls++;
      return { name: "main", headSha: rev };
    },
    async listFiles() {
      listFilesCalls++;
      return [];
    },
    async getFileInfo() {
      throw new Error("Unexpected blob read");
    },
    async listPushHooks() {
      return [];
    },
    async createPushHook() {
      return 9;
    },
    async configurePushHook(_repo: unknown, id: number) {
      return id;
    },
  };
  const controller = createKnowledgeController(fixture.database, forge, async () => {
    throw new Error("Unexpected generation");
  });
  const sourceUpdates = createWikiSourceUpdates({
    database: fixture.database,
    forge,
    apiURL: forgeBinding.apiURL,
    publicURL: forgeBinding.publicURL,
    owner: forgeBinding.owner,
    receiverURL: "https://kabiro.test",
    signingKey: "s".repeat(32),
    reconcile: (id) => controller.reconcile(id),
  });
  try {
    expect(await controller.reconcile()).toBe(false);
    expect([defaultBranchCalls, listFilesCalls]).toEqual([1, 0]);
    expect(await sourceUpdates.drain()).toBe(true);
    // drain() reuses the branch resolved by controller.reconcile() instead of calling getDefaultBranch twice.
    expect(defaultBranchCalls).toBe(2);
    expect(knowledgeState.sourceUpdate?.handledVersion).toBe("2");
  } finally {
    await controller.close();
    restore();
  }
});
