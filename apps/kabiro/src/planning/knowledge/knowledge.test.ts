import { expect, test } from "bun:test";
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
import { repositoryBrowserURL, repositoryLink } from "./source-link";

const SHA = "a".repeat(40);

test("drafts, code-read, repositoryMap, progress, localization, failure codes, and forge links", async () => {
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
