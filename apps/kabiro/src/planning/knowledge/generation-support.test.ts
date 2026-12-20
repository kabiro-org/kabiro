import { expect, spyOn, test } from "bun:test";
import { documentationLanguage } from "#domain/knowledge";
import { ModelExecutionBoundError } from "../../agents/models/execution-policy";
import { loadLocaleDictionary, setLocalePreference } from "../../app/i18n/client";
import type { WikiFailureCode } from "./contracts";
import { localizeWikiGenerationFailure, wikiGenerationProgress } from "./draft";
import * as support from "./generation-workflow";
import { createKnowledgePages } from "./page-operations";

test("page tidying, snippets, language, progress, and localization", async () => {
  const middle = "Text.\n\n## Sources\n\nHow.\n\n## Next\n\nMore.";
  expect([
    support.stripSourcesFooter("Text.\n\n## Sources\n\n- a.ts"),
    support.stripSourcesFooter(middle),
  ]).toEqual(["Text.", middle]);

  const row = {
    id: "p1",
    slug: "s1",
    title: "Guide",
    currentBody: "See [authentication and sessions](#wiki/auth) for cookie rules.",
    rank: 1,
  };
  const pages = createKnowledgePages(
    {
      db: {
        select: (fields: Record<string, unknown>) => {
          const isAccess = "disabledAt" in fields;
          const accessRow = [
            {
              disabledAt: null,
              administratorSince: null,
              projectId: "proj-1",
              role: "product-contributor",
              manageProject: false,
            },
          ];
          const queryChain = {
            from: () => queryChain,
            leftJoin: () => queryChain,
            where: () =>
              isAccess
                ? Promise.resolve(accessRow)
                : { orderBy: () => ({ limit: async () => [row] }) },
          };
          return queryChain;
        },
      },
    } as never,
    {} as never,
  );
  expect((await pages.search("proj-1", "sessions", "user-1"))[0]?.snippet).toBe(
    "See authentication and sessions for cookie rules.",
  );

  const de =
    "Astro-/Preact-Plattform für ACME-Seiten, Anwendungen und Formulare. Die Produktion ist die aktuelle fachliche und visuelle Referenz. Die unter .references/ bereitgestellten alten Quellen sind Implementierungsreferenzen, aber keine Zielarchitektur. Vor jeder Änderung gilt AGENTS.md. Der Einstieg ist mise run setup, danach wird ein Issue ausgewählt.";
  const en =
    "This platform is for pages, applications and forms. The production site is the current reference and it is not a target architecture. Before any change, read AGENTS.md. The setup is run with mise before an issue is selected from the board that the team uses.";
  expect([
    documentationLanguage([de]),
    documentationLanguage([en]),
    documentationLanguage(["Hallo Welt"]),
    wikiGenerationProgress({ state: "pending" }, 120_000).includes("Queued"),
    wikiGenerationProgress(
      {
        state: "running",
        pageCount: 2,
        progress: { phase: "writing", topicsTotal: 7, topicsDone: 2, currentTopic: "Billing" },
      },
      180_000,
    ).includes("Writing guide 3 of 7: Billing."),
  ]).toEqual(["de", "en", undefined, true, true]);

  await loadLocaleDictionary("de");
  await setLocalePreference("de");
  try {
    expect(localizeWikiGenerationFailure("auth-or-model")).toContain("Wiki-Modell");
  } finally {
    await setLocalePreference("en");
  }
});

test("safe provider failure classification and HTTP errors never leak secrets", async () => {
  for (const [cause, expected] of [
    [new support.WikiGenerationError("plan", "private path"), "failed"],
    [new support.WikiGenerationError("quality", "private", ["secret"]), "failed"],
    [new support.WikiGenerationError("evidence", "private/path"), "failed"],
    [new support.WikiGenerationError("conflict", "overlap"), "conflict"],
    [new support.WikiGenerationError("structured", "bad"), "failed"],
    [{ cause: { name: new ModelExecutionBoundError("requests").name } }, "auth-or-model"],
  ] as Array<[unknown, WikiFailureCode]>) {
    expect(support.wikiGenerationFailureCode(cause, "failed")).toBe(expected);
  }
  const cycle: { cause?: unknown } = {};
  cycle.cause = cycle;
  expect([
    support.wikiGenerationFailureCode(cycle, "failed"),
    support.wikiGenerationFailureCode({ name: "ForgeHttpError", status: 500 }, "source"),
  ]).toEqual(["failed", "source"]);

  let [status, reqs] = [401, 0];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => {
      reqs++;
      return Response.json({ error: { message: "private-key-leak" } }, { status });
    },
  });
  const logs: unknown[][] = [];
  const spy = spyOn(console, "error").mockImplementation((...args) => void logs.push(args));
  try {
    for (const httpCode of [401, 403, 429, 400, 500] as const) {
      [status, reqs] = [httpCode, 0];
      const cause = await support
        .generateWiki({
          name: "Owned refusal",
          commit: "a".repeat(40),
          modelId: "gpt-6.1-sol",
          connection: {
            provider: "openai",
            baseURL: `http://127.0.0.1:${server.port}/v1`,
            apiKey: "t",
          },
          pages: [],
          inventory: [{ path: "src/app.ts", sha: "a".repeat(40), size: 20 }],
          changedPaths: ["src/app.ts"],
          sources: [],
          readFiles: async (paths) =>
            paths.map((path) => ({ path, content: "export const app = 1;" })),
          publish: async () => [],
          signal: AbortSignal.timeout(10_000),
        })
        .catch((err: unknown) => err);
      expect([support.wikiGenerationFailureCode(cause, "failed"), reqs]).toEqual([
        "auth-or-model",
        1,
      ]);
    }
    expect(JSON.stringify(logs)).not.toContain("private-key-leak");
  } finally {
    spy.mockRestore();
    await server.stop(true);
  }
}, 15_000);
