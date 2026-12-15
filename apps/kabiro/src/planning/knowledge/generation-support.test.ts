import { expect, spyOn, test } from "bun:test";
import { documentationLanguage } from "#domain/knowledge";
import { ModelExecutionBoundError } from "../../agents/models/execution-policy";
import {
  ensureI18nNamespaces,
  loadLocaleDictionary,
  setLocalePreference,
} from "../../app/i18n/client";
import { knowledgeGenerationSchema } from "./contracts";
import { localizeWikiGenerationFailure, wikiGenerationProgress } from "./draft";
import * as support from "./generation-support";
import { generateWiki } from "./generation-workflow";
import { createKnowledgePages } from "./page-operations";

test("page tidying, wikiLinkIssues, sourceExcerpt, snippets, language, progress, and localization", async () => {
  const middle = "Text.\n\n## Sources\n\nHow.\n\n## Next\n\nMore.";
  expect([
    support.stripSourcesFooter("Text.\n\n## Sources\n\n- a.ts"),
    support.stripSourcesFooter(middle),
    support.unlinkUnavailableGuides(
      "See [Setup](#wiki/setup) and [Overview](#wiki/overview).\n\n```md\n[Setup](#wiki/setup)\n```",
      new Set(["overview"]),
    ),
  ]).toEqual([
    "Text.",
    middle,
    "See Setup and [Overview](#wiki/overview).\n\n```md\n[Setup](#wiki/setup)\n```",
  ]);

  const task = { slug: "tasks", title: "Managing tasks", state: "active" };
  expect(support.wikiLinkIssues("See #wiki/tasks and [Missing](#wiki/missing).", [task])).toEqual([
    "Use the Markdown link [Managing tasks](#wiki/tasks) instead of the bare #wiki/tasks reference.",
    "Unavailable internal link missing",
  ]);
  expect(
    support.wikiLinkIssues(
      "`#wiki/tasks` [#wiki/tasks](https://example.com) [Tasks](#wiki/tasks)\n\n```md\n[L](#wiki/missing)\n```\n\n\\#wiki/tasks",
      [task],
    ),
  ).toEqual([]);

  const long = {
    path: "b.ts",
    content: Array.from({ length: 100 }, (_, i) => `line ${i + 1}`).join("\n"),
  };
  const first = support.sourceExcerpt(long, 50);
  expect(first).toMatchObject({ truncated: true, totalLines: 100 });
  expect(support.sourceExcerpt(long, 50, first.nextStartLine).content).toStartWith(
    `line ${first.nextStartLine}`,
  );
  expect(support.sourceExcerpt({ path: "e.ts", content: "abc" }, 0)).toMatchObject({
    content: "",
    truncated: true,
    nextStartLine: 1,
  });

  const row = {
    id: "p1",
    slug: "s1",
    title: "Guide",
    currentBody: "See [authentication and sessions](#wiki/auth) for cookie rules.",
    rank: 1,
  };
  const chain = {
    from: () => chain,
    where: () => chain,
    orderBy: () => chain,
    limit: async () => [row],
  };
  const pages = createKnowledgePages({ db: { select: () => chain } } as never, {} as never, {
    canDevelop: async () => false,
    requireDevelopment: async () => ({}) as never,
  });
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
    knowledgeGenerationSchema.parse({ id: crypto.randomUUID(), state: "running", progress: null })
      .progress,
  ]).toEqual(["de", "en", undefined, true, true, undefined]);

  await loadLocaleDictionary("de");
  await setLocalePreference("de");
  await ensureI18nNamespaces("knowledge");
  try {
    expect(
      localizeWikiGenerationFailure(
        "The Wiki provider rate limit was reached. Saved pages are retained. Retry the update when capacity is available.",
      ),
    ).toContain("Anfragelimit");
  } finally {
    await setLocalePreference("en");
  }
});

test("safe provider failure classification and HTTP errors never leak secrets", async () => {
  for (const [cause, expected] of [
    [new support.WikiGenerationError("plan", "private path"), "topic plan"],
    [
      new support.WikiGenerationError("quality", "private", ["secret"]),
      "source and quality checks",
    ],
    [new support.WikiGenerationError("evidence", "private/path"), "source it had not inspected"],
    [new support.WikiGenerationError("conflict", "overlap"), "not overwritten"],
    [new support.WikiGenerationError("structured", "bad"), "required format"],
    [{ cause: { name: new ModelExecutionBoundError("requests").name } }, "No additional provider"],
  ] as Array<[unknown, string]>) {
    const msg = support.wikiGenerationFailureMessage(cause, "Fallback");
    expect([msg.includes(expected), msg.includes("private")]).toEqual([true, false]);
  }
  const cycle: { cause?: unknown } = {};
  cycle.cause = cycle;
  expect([
    support.wikiGenerationFailureMessage(cycle, "Fallback"),
    support.wikiGenerationFailureMessage({ name: "ForgeHttpError", status: 500 }, "Safe"),
  ]).toEqual(["Fallback", "Safe"]);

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
    for (const [code, expected] of [
      [401, "credentials"],
      [403, "not available"],
      [429, "rate limit"],
      [400, "rejected"],
      [500, "provider could not complete"],
    ] as const) {
      [status, reqs] = [code, 0];
      const cause = await generateWiki({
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
      }).catch((err: unknown) => err);
      const diag = support.wikiGenerationFailureMessage(cause, "Safe");
      expect([diag.includes(expected), diag.includes("private"), reqs]).toEqual([true, false, 1]);
    }
    expect(JSON.stringify(logs)).not.toContain("private-key-leak");
  } finally {
    spy.mockRestore();
    await server.stop(true);
  }
}, 15_000);
