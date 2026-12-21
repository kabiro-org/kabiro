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
    paths: ["apps/web/package.json", "package.json", "README.md"],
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
