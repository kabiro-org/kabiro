import { expect, test } from "bun:test";
import { createRoot, createSignal } from "solid-js";
import { documentationLanguage } from "#domain/knowledge";
import { forgeRepositoryBindingMatrix } from "../../../../../test/fixtures/forge-repository-binding";
import { ModelExecutionBoundError } from "../../agents/models/execution-policy";
import { loadLocaleDictionary, setLocalePreference } from "../../app/i18n/client";
import { createDocumentSync } from "../document-draft";
import {
  findReadableCodePaths,
  maximumReadableCodeBytes,
  readableCodePath,
  readCodePage,
} from "./code-read";
import type { WikiFailureCode } from "./contracts";
import {
  defaultExpandedKeys,
  localizeWikiGenerationFailure,
  pageSnapshot,
  readDraft,
  type WikiDocBase,
  type WikiDocValue,
  wikiGenerationProgress,
} from "./draft";
import { kabiroForgeSource } from "./forge-source";
import * as wf from "./generation-workflow";
import { repositoryBrowserURL, repositoryLink } from "./source-link";

const SHA = "a".repeat(40);

test("drafts, code-read, repositoryMap, progress, localization, failure codes, and forge links", async () => {
  const stored = { base: { id: "page", version: 1 }, value: { title: "Guide", body: "Local." } };
  expect([
    readDraft("page", { getItem: () => "broken" }),
    readDraft("page", { getItem: () => JSON.stringify(stored) }),
    pageSnapshot({ id: "p", version: 2, title: "Guide", body: "# Guide\n\nB." }).value.body,
    defaultExpandedKeys([
      { id: "r", parentId: null },
      { id: "c", parentId: "r" },
    ]),
  ]).toEqual([undefined, stored, "B.", ["wiki", "r"]]);

  await createRoot(async (dispose) => {
    const [src, setSrc] = createSignal(
      pageSnapshot({ id: "page", version: 1, title: "Guide", body: "First." }),
    );
    const sync = createDocumentSync<WikiDocValue, WikiDocBase>({
      delayMs: 5000,
      key: () => "page",
      source: src,
      isEqual: (a, b) => a.title === b.title && a.body === b.body,
      isNewerBase: (n, c) => n.id === c.id && n.version > c.version,
      sameBase: (a, b) => a.id === b.id && a.version === b.version,
      save: async (_k, _v, b) => ({ ok: true, base: { id: b.id, version: b.version + 1 } }),
    });
    expect(sync.dirty()).toBe(false);
    sync.edit({ title: "Guide", body: "Edited." }, false);
    expect([sync.dirty(), sync.conflict()]).toEqual([true, false]);
    setSrc(pageSnapshot({ id: "page", version: 2, title: "Guide", body: "Remote." }));
    expect(sync.conflict()).toBe(true);
    dispose();
  });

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
});
