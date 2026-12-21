import { expect, spyOn, test } from "bun:test";
import { documentationLanguage } from "#domain/knowledge";
import { forgeRepositoryBindingMatrix } from "../../../../../test/fixtures/forge-repository-binding";
import { ModelExecutionBoundError } from "../../agents/models/execution-policy";
import { loadLocaleDictionary, setLocalePreference } from "../../app/i18n/client";
import {
  findReadableCodePaths,
  maximumReadableCodeBytes,
  readableCodePath,
  readCodePage,
} from "./code-read";
import type { WikiFailureCode } from "./contracts";
import {
  acknowledgeDraft,
  defaultExpandedKeys,
  draftDirty,
  draftFrom,
  localizeWikiGenerationFailure,
  pageSnapshot,
  readDraft,
  reconcileDraft,
  wikiGenerationProgress,
} from "./draft";
import { kabiroForgeSource } from "./forge-source";
import * as wf from "./generation-workflow";
import { createKnowledgePages } from "./page-operations";
import { createKnowledgeRepository } from "./repository-source";
import { repositoryBrowserURL, repositoryLink } from "./source-link";

const SHA = "a".repeat(40);

test("drafts, code-read, repositoryMap, progress, localization, and failure classification", async () => {
  const base = { id: "page", version: 1, title: "Guide", body: "First.\nLast." };
  const [clean, next] = [draftFrom(base), { ...base, version: 2, body: "First.\nRemote." }];
  const dirty = { ...clean, body: "Local.\nLast." };
  expect([
    draftDirty(clean),
    reconcileDraft(clean, next),
    reconcileDraft(dirty, next).conflict,
    readDraft("page", { getItem: () => "broken" }),
    readDraft("page", { getItem: () => JSON.stringify(dirty) }),
    pageSnapshot({
      id: "p",
      version: 2,
      title: "Guide",
      currentRevision: { body: "# Guide\n\nB." },
    }).body,
    defaultExpandedKeys([
      { id: "r", parentId: null },
      { id: "c", parentId: "r" },
    ]),
    acknowledgeDraft(draftFrom({ ...base, version: 3, body: "N" }), {
      ...base,
      version: 2,
      body: "S",
    }).base.version,
  ]).toEqual([false, draftFrom(next), true, undefined, dirty, "B.", ["wiki", "r"], 3]);

  const ok =
    "README docs/readme .kabiro/system.json Dockerfile apps/web/src/pages/[...path].astro".split(
      " ",
    );
  const bad =
    "README.md.bak .env .kabiro/README .kabiro/credentials.json node_modules/README ../README /README".split(
      " ",
    );
  expect([ok.every(readableCodePath), bad.some(readableCodePath)]).toEqual([true, false]);
  const multi = "README.md tools/workspace.mjs credentials.json .kabiro/system.json"
    .split(" ")
    .map((path) => ({ path, size: 100 }));
  expect(findReadableCodePaths(multi, "tools/workspace.mjs workspace README").paths[0]).toBe(
    "tools/workspace.mjs",
  );
  expect(
    findReadableCodePaths([{ path: "src/big.ts", size: maximumReadableCodeBytes + 1 }], "src")
      .paths,
  ).toEqual([]);
  expect(
    readCodePage(Array.from({ length: 205 }, (_, i) => `cfg ${i + 1}`).join("\n"), {
      startLine: 1,
      lineCount: 80,
    }),
  ).toMatchObject({ truncated: true, nextStartLine: 81 });
  expect(() => readCodePage("x".repeat(16000), { startLine: 1, lineCount: 1 })).toThrow(
    "readable page size",
  );

  const files = [
    { path: "README.md", size: 100 },
    { path: "package.json", size: 200 },
    { path: "apps/web/package.json", size: 200 },
  ];
  expect(wf.repositoryMap(files)).toMatchObject({
    files: 3,
    manifests: ["package.json", "apps/web/package.json"],
  });
  expect(wf.listDirectory(files, "").entries).toContain("apps/ (1 files)");
  expect(wf.stripSourcesFooter("Text.\n\n## Sources\n\n- a.ts")).toBe("Text.");
  expect([
    documentationLanguage([
      "Astro-/Preact-Plattform für ACME-Seiten, Anwendungen und Formulare. Die Produktion ist die aktuelle fachliche und visuelle Referenz. Die unter .references/ bereitgestellten alten Quellen sind Implementierungsreferenzen, aber keine Zielarchitektur. Vor jeder Änderung gilt AGENTS.md. Der Einstieg ist mise run setup, danach wird ein Issue ausgewählt.",
    ]),
    documentationLanguage([
      "This platform is for pages, applications and forms. The production site is the current reference and it is not a target architecture. Before any change, read AGENTS.md. The setup is run with mise before an issue is selected from the board.",
    ]),
    wikiGenerationProgress({ state: "pending" }, 120_000).includes("Queued"),
  ]).toEqual(["de", "en", true]);

  await loadLocaleDictionary("de");
  await setLocalePreference("de");
  try {
    expect(localizeWikiGenerationFailure("auth-or-model")).toContain("Wiki-Modell");
  } finally {
    await setLocalePreference("en");
  }

  for (const [cause, expected] of [
    [new wf.WikiGenerationError("plan", "x"), "failed"],
    [new wf.WikiGenerationError("conflict", "x"), "conflict"],
    [{ cause: { name: new ModelExecutionBoundError("requests").name } }, "auth-or-model"],
  ] as Array<[unknown, WikiFailureCode]>)
    expect(wf.wikiGenerationFailureCode(cause, "failed")).toBe(expected);

  let reqs = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => {
      reqs++;
      return Response.json({ error: { message: "private-key-leak" } }, { status: 401 });
    },
  });
  const logs: unknown[][] = [];
  const spy = spyOn(console, "error").mockImplementation((...a) => void logs.push(a));
  try {
    const cause = await wf
      .generateWiki({
        name: "Owned",
        commit: SHA,
        modelId: "gpt-6.1-sol",
        connection: {
          provider: "openai",
          baseURL: `http://127.0.0.1:${server.port}/v1`,
          apiKey: "t",
        },
        pages: [],
        inventory: [{ path: "src/app.ts", sha: SHA, size: 20 }],
        changedPaths: ["src/app.ts"],
        sources: [],
        readFiles: async (paths) =>
          paths.map((path) => ({ path, content: "export const app = 1;" })),
        publish: async () => [],
        signal: AbortSignal.timeout(10_000),
      })
      .catch((e: unknown) => e);
    expect([
      wf.wikiGenerationFailureCode(cause, "failed"),
      reqs,
      JSON.stringify(logs).includes("private-key-leak"),
    ]).toEqual(["auth-or-model", 1, false]);
  } finally {
    spy.mockRestore();
    await server.stop(true);
  }
}, 15_000);

test("repository caches, search bounds, and forge binding", async () => {
  const chain = {
    from: () => chain,
    leftJoin: () => chain,
    where: async () => [
      {
        disabledAt: null,
        administratorSince: null,
        projectId: "a",
        role: "developer",
        manageProject: false,
      },
    ],
  };
  const fakeDb = {
    db: {
      select: (f?: Record<string, unknown>) =>
        f && "disabledAt" in f
          ? chain
          : {
              from: () => ({
                where: () =>
                  Object.assign(
                    Promise.resolve([
                      {
                        id: "a",
                        name: "a",
                        repositoryURL: "https://git.test/owned/a.git",
                        defaultBranch: "main",
                        actorTemplatePath: ".kabiro/actor-template.json",
                      },
                    ]),
                    { orderBy: () => ({ limit: async () => [] }) },
                  ),
              }),
            },
    },
  } as never;

  let [invReads, blobReads, files] = [0, 0, [{ path: "README.md", sha: "blob", size: 4 }]];
  let readImpl = async () => {
    blobReads++;
    return "body";
  };
  const repo = createKnowledgeRepository(fakeDb, {
    getDefaultBranch: async () => ({ name: "main", headSha: "c1" }),
    listFiles: async () => {
      invReads++;
      return files;
    },
    getFileInfo: async (_r, path) => ({ path, sha: "sha", content: await readImpl() }),
  });

  await Promise.all([repo.inventory("a", "c1"), repo.inventory("a", "c1")]);
  const snapA = await repo.inventory("a", "c1");
  expect([(await repo.documentContent(snapA, "README.md")).body, invReads, blobReads]).toEqual([
    "body",
    1,
    1,
  ]);
  await repo.documentContent(snapA, "README.md");
  expect(blobReads).toBe(1);
  files = [{ path: "README.md", sha: "big", size: 100 }];
  readImpl = async () => "a".repeat(250_001);
  await expect(
    repo.documentContent(await repo.inventory("a", "c-big"), "README.md"),
  ).rejects.toThrow("size limit");

  const pages = createKnowledgePages(fakeDb, {
    inventory: async () => ({
      project: { repositoryURL: "https://git.test/owned/s.git" },
      commitSha: "s-a",
      files: [
        { path: "docs/billing/guide.md", sha: "s1", size: 100 },
        { path: "docs/oversized.md", sha: "s4", size: 300_000 },
      ],
    }),
    documentContent: async () => {
      throw new Error("no blobs");
    },
  } as never);
  expect((await pages.search("a", "billing guide", "u")).map((r) => r.path)).toEqual([
    "docs/billing/guide.md",
  ]);

  for (const { url, repository } of forgeRepositoryBindingMatrix().accepted)
    expect(kabiroForgeSource(url)).toEqual(repository);
  expect(() => kabiroForgeSource("ssh://git.test/a/b.git")).toThrow("Forgejo");
  const origins = {
    browser: "https://git.example.com",
    transport: "http://kabiro-forgejo.kabiro.svc:3000",
  };
  expect([
    repositoryBrowserURL("http://kabiro-forgejo.kabiro.svc:3000/kabiro/project.git", origins),
    repositoryLink("https://forge.example/team/app.git", SHA, "docs/A guide.md"),
  ]).toEqual([
    "https://git.example.com/kabiro/project.git",
    `https://forge.example/team/app/src/commit/${SHA}/docs/A%20guide.md`,
  ]);

  files = Array.from({ length: 17 }, (_, i) => ({
    path: `src/f${i}.ts`,
    sha: `sha-${i}`,
    size: 16,
  }));
  readImpl = async () => "export const x = 1;";
  const bundle = await repo.sourceBundle("a", "c-16", []);
  expect((await bundle.readFiles(files.slice(0, 16).map((f) => f.path))).length).toBe(16);
  await expect(bundle.readFiles(files.map((f) => f.path))).rejects.toThrow("analysis bound");
});

test.each([
  {
    name: "empty repository",
    files: [] as Array<{ path: string; size: number }>,
    sources: [] as Array<{ path: string; content: string }>,
    options: undefined,
    expectedTreeParts: ["(empty repository)"],
    expectedManifests: [] as string[],
    expectedEntrypoints: [] as string[],
    expectedSummaries: [] as string[],
  },
  {
    name: "polyglot repo with manifests, entrypoints, and summaries",
    files: [
      { path: "src/routes/health.ts", size: 256 },
      { path: "package.json", size: 512 },
      { path: "cmd/api/main.go", size: 2048 },
      { path: ".kabiro/system.json", size: 300 },
      { path: "go.mod", size: 120 },
      { path: ".kabiro/actor-template.json", size: 420 },
      { path: "src/index.ts", size: 1536 },
      { path: "README.md", size: 600 },
    ],
    sources: [
      {
        path: "package.json",
        content: JSON.stringify({
          name: "acme-app",
          workspaces: ["apps/*", "packages/*"],
          scripts: { dev: "vite", check: "bun test" },
          dependencies: { zod: "4.0.0" },
        }),
      },
      { path: "go.mod", content: "module example.com/acme\n\ngo 1.24\n" },
      { path: ".kabiro/system.json", content: JSON.stringify({ services: [], routes: [] }) },
    ],
    options: undefined,
    expectedTreeParts: [
      ".kabiro/ (2 files)",
      "actor-template.json (420 B)",
      "system.json (300 B)",
      "cmd/ (1 file)",
      "main.go (2.0 KB)",
      "src/ (2 files)",
      "index.ts (1.5 KB)",
      "package.json (512 B)",
    ],
    expectedManifests: [
      ".kabiro/actor-template.json",
      ".kabiro/system.json",
      "go.mod",
      "package.json",
    ],
    expectedEntrypoints: ["src/index.ts", "cmd/api/main.go"],
    expectedSummaries: [
      "name=acme-app; workspaces=apps/*,packages/*; scripts=dev,check; deps=1",
      "module=example.com/acme; go=1.24",
      "keys=services,routes",
    ],
  },
  {
    name: "large monorepo collapses deep dirs breadth-first and preserves key files",
    files: [
      { path: "package.json", size: 400 },
      ...Array.from({ length: 40 }, (_, i) => ({
        path: `apps/web/src/f-${String(i).padStart(2, "0")}.ts`,
        size: 1024,
      })),
      { path: "apps/web/src/index.ts", size: 800 },
      { path: "apps/web/package.json", size: 300 },
      ...Array.from({ length: 20 }, (_, i) => ({
        path: `packages/core/mod-${i}.ts`,
        size: 512,
      })),
      ...Array.from({ length: 15 }, (_, i) => ({
        path: `services/worker/job-${i}.go`,
        size: 2048,
      })),
    ],
    sources: [],
    options: { maxLines: 22, maxFilesPerDir: 4 },
    expectedTreeParts: [
      "apps/ (42 files)",
      "packages/ (20 files)",
      "services/ (15 files)",
      "package.json (400 B)",
    ],
    expectedManifests: ["package.json", "apps/web/package.json"],
    expectedEntrypoints: ["apps/web/src/index.ts"],
    expectedSummaries: [],
  },
])(
  "upfront file-tree and repositoryMap: $name",
  ({
    files,
    sources,
    options,
    expectedTreeParts,
    expectedManifests,
    expectedEntrypoints,
    expectedSummaries,
  }) => {
    const tree = wf.buildRepositoryFileTree(files, options);
    const reversedTree = wf.buildRepositoryFileTree([...files].reverse(), options);
    expect(tree).toBe(reversedTree);
    for (const part of expectedTreeParts) expect(tree).toContain(part);

    const map = wf.repositoryMap(files, ".kabiro/actor-template.json", sources);
    expect(map.files).toBe(files.length);
    expect(map.manifests).toEqual([...expectedManifests]);
    expect(map.entrypoints).toEqual([...expectedEntrypoints]);
    expect((map.manifestSummaries ?? []).map((s) => s.summary)).toEqual([...expectedSummaries]);
  },
);
