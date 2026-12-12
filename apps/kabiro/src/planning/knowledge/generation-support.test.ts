import { expect, spyOn, test } from "bun:test";
import { z } from "zod";
import { documentationLanguage } from "#domain/knowledge";
import { ModelExecutionBoundError } from "../../agents/models/execution-policy";
import {
  ensureI18nNamespaces,
  loadLocaleDictionary,
  setLocalePreference,
} from "../../app/i18n/client";
import { knowledgeGenerationSchema } from "./contracts";
import { localizeWikiGenerationFailure, wikiElapsed, wikiGenerationProgress } from "./draft";
import { generateWiki } from "./generation-agent";
import {
  describeStructuredFailure,
  rejectedWikiStructuredResult,
  structuredFailure,
  WikiHumanEditConflict,
  WikiSourceEvidenceError,
  WikiStructuredResultError,
  WikiTopicCoverageError,
  WikiTopicPlanError,
  WikiTopicQualityError,
  wikiGenerationFailureMessage,
} from "./generation-failure";
import { createWikiMetrics, wikiInstructions, wikiWriterTask } from "./generation-prompts";
import {
  documentedReaderAreas,
  factTokens,
  pageExcerpt,
  promptSources,
  sourceExcerpt,
  stripSourcesFooter,
  unlinkUnavailableGuides,
  wikiLinkIssues,
  wordingOnlyChange,
} from "./generation-support";
import { searchSnippet } from "./page-operations";

test("metrics, page tidying, wikiLinkIssues, documentedReaderAreas, and wordingOnlyChange", () => {
  let now = 0;
  const metrics = createWikiMetrics(() => now);
  const run = metrics.begin("investigator");
  run.step(1);
  run.step(1);
  run.step(0);
  run.wait(1500);
  now = 4000;
  run.end();
  metrics.begin("checker").step(0);
  metrics.stage("overview", "write", 2500);
  metrics.stage("overview", "write", 500);
  expect(metrics.totals()).toEqual({ modelSteps: 4, toolRounds: 2, pausedMs: 1500 });
  expect(metrics.roleLines()[0]).toBe(
    "investigator runs=1 steps=3 toolRounds=2 busy=4.0s paused=1.5s",
  );
  expect(metrics.topicLine("overview", "published")).toBe("topic overview published write=3.0s");
  expect(metrics.elapsedMs()).toBe(4000);

  const middle = "Text.\n\n## Sources\n\nHow sources work.\n\n## Next\n\nMore.";
  expect(stripSourcesFooter("Text.\n\n## Sources\n\n- a.ts")).toBe("Text.");
  expect(stripSourcesFooter("Text.\n\nSources:\n\n- a.ts")).toBe("Text.");
  expect(stripSourcesFooter(middle)).toBe(middle);
  expect(stripSourcesFooter("No footer.")).toBe("No footer.");
  const fenced =
    "See [Setup](#wiki/setup) and [Overview](#wiki/overview).\n\n```md\n[Setup](#wiki/setup)\n```";
  expect(unlinkUnavailableGuides(fenced, new Set(["overview"]))).toBe(
    "See Setup and [Overview](#wiki/overview).\n\n```md\n[Setup](#wiki/setup)\n```",
  );
  expect(unlinkUnavailableGuides("[Setup](#wiki/setup)", new Set(["setup"]))).toBe(
    "[Setup](#wiki/setup)",
  );

  const task = { slug: "tasks", title: "Managing tasks", state: "active" };
  expect(wikiLinkIssues("See #wiki/tasks and [Missing](#wiki/missing).", [task])).toEqual([
    "Use the Markdown link [Managing tasks](#wiki/tasks) instead of the bare #wiki/tasks reference.",
    "Unavailable internal link missing",
  ]);
  expect(wikiLinkIssues("#wiki/tasks", [{ ...task, state: "archived" }])).toEqual([
    "Unavailable internal link tasks",
  ]);
  const safeMd =
    "`#wiki/tasks` [#wiki/tasks](https://example.com) [Tasks](#wiki/tasks)\n\n```md\n[L](#wiki/missing)\n```\n\n\\#wiki/tasks";
  expect(wikiLinkIssues(safeMd, [task])).toEqual([]);
  expect(
    wikiLinkIssues("- **See #wiki/tasks.**\n\n| Guide |\n| --- |\n| #wiki/tasks |", [task]),
  ).toHaveLength(1);

  const inv = "README.md docs/setup.md docs/architecture/overview.md docs/README.md src/index.ts"
    .split(" ")
    .map((path) => ({ path }));
  const md =
    "# Product\n## Installation\n## License\n```sh\n## not a heading\n```\n## Usage\n### Tuning\n";
  expect(documentedReaderAreas(inv, [{ path: "README.md", content: md }])).toEqual([
    "Installation",
    "Usage",
    "Tuning",
    "docs/setup.md",
    "docs/architecture/overview.md",
  ]);
  expect(documentedReaderAreas([{ path: "src/a.ts" }], [])).toEqual([]);
  const extless = {
    path: "README",
    content: "# P\n## Installation\n## Usage\n## Verification\n## License\n",
  };
  expect(documentedReaderAreas([{ path: "README" }], [extless])).toEqual([
    "Installation",
    "Usage",
    "Verification",
  ]);

  const cur = "Run `npm test` in src/app.ts. It takes 5 minutes. See [Setup](#wiki/setup).";
  const base = { current: cur, cited: ["src/app.ts"], changedPaths: ["other.ts"] };
  const reword =
    "To verify, run `npm test` in src/app.ts; about 5 minutes. See [Setup](#wiki/setup).";
  expect(wordingOnlyChange({ ...base, draft: reword })).toBe(true);
  for (const draft of [
    "Run `npm test` in src/app.ts. 7 minutes.",
    `${cur} Also run \`npm run lint\`.`,
    `${cur} ${"More words. ".repeat(10)}`,
  ])
    expect(wordingOnlyChange({ ...base, draft })).toBe(false);
  expect(wordingOnlyChange({ ...base, draft: cur, changedPaths: ["src/app.ts"] })).toBe(false);
  expect([...factTokens("Call `openSession()` with MAX_RETRIES at https://x.test/a")]).toEqual(
    expect.arrayContaining(["opensession()", "max_retries", "https://x.test/a"]),
  );
});

test("excerpts, snippets, language detection, and generation progress format cleanly", async () => {
  const small = { path: "a.ts", content: "const a = 1;" };
  expect(sourceExcerpt(small, 100)).toBe(small);
  const long = {
    path: "b.ts",
    content: Array.from({ length: 100 }, (_, i) => `line ${i + 1}`).join("\n"),
  };
  const first = sourceExcerpt(long, 50);
  expect(first).toMatchObject({ truncated: true, totalLines: 100 });
  expect(first.content.length).toBeLessThanOrEqual(50);
  expect(sourceExcerpt(long, 50, first.nextStartLine).content).toStartWith(
    `line ${first.nextStartLine}`,
  );
  const short = {
    path: "c.ts",
    content: Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join("\n"),
  };
  expect(sourceExcerpt(short, 1000, 8)).toEqual({
    path: "c.ts",
    content: "line 8\nline 9\nline 10",
    totalLines: 10,
  });
  expect(sourceExcerpt({ path: "d.js", content: "x".repeat(500) }, 100).content).toHaveLength(100);
  expect(sourceExcerpt({ path: "e.ts", content: "abc" }, 0)).toMatchObject({
    content: "",
    truncated: true,
    nextStartLine: 1,
  });

  const files = [1, 2, 3].map((i) => ({ path: `f${i}.ts`, content: "y".repeat(400) }));
  const shown = promptSources(files, { perFile: 300, total: 500 });
  expect(shown.map((f) => f.path)).toEqual(["f1.ts", "f2.ts", "f3.ts"]);
  expect(shown.reduce((n, f) => n + f.content.length, 0)).toBeLessThanOrEqual(500);
  expect(shown[2]).toEqual({ path: "f3.ts", content: "", truncated: true });
  expect([pageExcerpt("  short  ", 20), pageExcerpt("x".repeat(30), 20)]).toEqual([
    "short",
    `${"x".repeat(20)}…`,
  ]);

  const snippet = searchSnippet(
    `${"Introduction ".repeat(30)}## Build\nRun **node** locally. ${"Details ".repeat(40)}`,
    ["node"],
  );
  expect(
    snippet.includes("node locally") &&
      snippet.startsWith("…") &&
      snippet.endsWith("…") &&
      snippet.length <= 182,
  ).toBe(true);

  const de =
    "Astro-/Preact-Plattform für ACME-Seiten, Anwendungen und Formulare. Die Produktion ist die aktuelle fachliche und visuelle Referenz. Die unter .references/ bereitgestellten alten Quellen sind Implementierungsreferenzen, aber keine Zielarchitektur. Vor jeder Änderung gilt AGENTS.md. Bei Portal-, Contentful-, Shell-, Modul- oder visueller Paritätsarbeit muss zusätzlich PORTAL_GUARD.md vollständig gelesen werden. Der Einstieg ist mise run setup, danach wird ein Issue ausgewählt.";
  const en =
    "This platform is for pages, applications and forms. The production site is the current reference and it is not a target architecture. Before any change, read AGENTS.md. The setup is run with mise before an issue is selected from the board that the team uses.";
  expect(documentationLanguage([de])).toBe("de");
  expect(documentationLanguage([en])).toBe("en");
  expect(documentationLanguage(["Hallo Welt"])).toBeUndefined();
  expect(
    documentationLanguage([`\`\`\`\nconst the and is not with for of to in on = 1\n\`\`\`\n${de}`]),
  ).toBe("de");

  const id = crypto.randomUUID();
  const prog = wikiGenerationProgress;
  const queued = prog({ state: "pending" }, 120_000);
  expect(queued.includes("Queued") && !queued.includes("Running for")).toBe(true);
  const none = prog({ state: "running", pageCount: 0 }, 3 * 60_000);
  expect(none.includes("No pages published yet") && none.includes("Running for 3 minutes")).toBe(
    true,
  );
  expect(prog({ state: "running", pageCount: 1 }, 30_000)).toContain("1 page published so far");
  expect(prog({ state: "running", pageCount: 4 })).toContain("4 pages published so far");
  expect(
    prog({
      state: "running",
      pageCount: 2,
      progress: { phase: "writing", topicsTotal: 7, topicsDone: 2, currentTopic: "Billing API" },
    }),
  ).toContain("Writing guide 3 of 7: Billing API.");
  expect(
    prog({
      state: "running",
      progress: { phase: "planning", topicsTotal: 0, topicsDone: 0, currentTopic: null },
    }),
  ).toContain("Planning");
  expect(
    prog({
      state: "running",
      progress: { phase: "publishing", topicsTotal: 4, topicsDone: 4, currentTopic: null },
    }),
  ).toContain("guide 4 of 4");
  const finishing = prog({
    state: "running",
    progress: { phase: "done", topicsTotal: 4, topicsDone: 4, currentTopic: null },
  });
  expect(finishing).toContain("Wrapping up the update.");
  expect(finishing).not.toContain("takes a few minutes");
  expect([wikiElapsed(59_000), wikiElapsed(60_000), wikiElapsed(5 * 60_000 + 59_000)]).toEqual([
    "under a minute",
    "1 minute",
    "5 minutes",
  ]);
  expect(wikiInstructions).toContain("plain engineering terminology");
  expect(wikiWriterTask).toContain("practical developer documentation");
  await loadLocaleDictionary("de");
  await setLocalePreference("de");
  await ensureI18nNamespaces("knowledge");
  try {
    expect(
      localizeWikiGenerationFailure(
        "The Wiki provider rate limit was reached. Saved pages are retained. Retry the update when capacity is available.",
      ),
    ).toContain("Anfragelimit");
    expect(localizeWikiGenerationFailure("Custom unmapped failure")).toBe(
      "Custom unmapped failure",
    );
  } finally {
    await setLocalePreference("en");
  }
  expect(
    knowledgeGenerationSchema.parse({ id, state: "running", progress: null }).progress,
  ).toBeUndefined();
  const p = { phase: "writing", topicsTotal: 4, topicsDone: 1, currentTopic: "Setup" };
  expect(
    knowledgeGenerationSchema.parse({ id, state: "running", progress: p }).progress?.currentTopic,
  ).toBe("Setup");
});

test("structured failure classification, rejected result parsing, and safe diagnostics never leak secrets", () => {
  const schema = z.object({ pages: z.array(z.string()).length(1) });
  const invalid = Object.assign(new Error("x"), {
    id: "STRUCTURED_OUTPUT_SCHEMA_VALIDATION_FAILED",
    details: { value: '{"pages":[]}' },
    cause: schema.safeParse({ pages: [] }).error,
  });
  expect(structuredFailure(invalid)).toEqual({
    kind: "invalid",
    issues: ["pages:too_small"],
    chars: 12,
  });
  const truncated = Object.assign(new Error("x"), {
    id: "STRUCTURED_OUTPUT_TRUNCATED",
    details: { finishReason: "length", value: "{".repeat(30) },
  });
  expect(describeStructuredFailure(structuredFailure(truncated))).toBe("truncated chars=30");
  expect(structuredFailure(schema.safeParse(undefined).error).kind).toBe("empty");
  expect(structuredFailure(new Error("other")).kind).toBe("malformed");

  const value = {
    findings: [{ claim: "x".repeat(1201), paths: ["src/app.ts"] }],
    uncertainties: [],
  };
  const failure = {
    id: "STRUCTURED_OUTPUT_SCHEMA_VALIDATION_FAILED",
    details: { value: JSON.stringify(value) },
  };
  expect(rejectedWikiStructuredResult(failure)).toEqual(value);
  expect(rejectedWikiStructuredResult({ ...failure, id: "UNKNOWN" })).toBeUndefined();
  expect(rejectedWikiStructuredResult({ ...failure, details: { value: "{" } })).toBeUndefined();
  expect(
    rejectedWikiStructuredResult({ ...failure, details: { value: "x".repeat(1024 * 1024 + 1) } }),
  ).toBeUndefined();

  const fallback = "Existing safe failure";
  const cases: Array<[unknown, string]> = [
    [new WikiTopicPlanError("private source path"), "topic plan"],
    [
      new WikiTopicPlanError("Repeated topic slug: private-topic. Keep unique."),
      "invalid or repeated topics or references",
    ],
    [new WikiTopicCoverageError(["private prose"]), "essential reader guidance"],
    [new WikiTopicQualityError("private-slug", ["private prose"]), "source and quality checks"],
    [new WikiSourceEvidenceError(["private/path"]), "source it had not inspected"],
    [new WikiHumanEditConflict(), "not overwritten"],
    [new WikiStructuredResultError(), "required format"],
    [
      { cause: { name: new ModelExecutionBoundError("requests").name } },
      "No additional provider request",
    ],
  ];
  for (const [cause, expected] of cases) {
    const msg = wikiGenerationFailureMessage(cause, fallback);
    expect(msg).toContain(expected);
    expect(msg).not.toContain("private");
  }
  const cycle: { cause?: unknown } = {};
  cycle.cause = cycle;
  expect(wikiGenerationFailureMessage(cycle, fallback)).toBe(fallback);
  for (const status of [400, 401, 403, 404, 429, 500, 503])
    expect(
      wikiGenerationFailureMessage({ name: "ForgeHttpError", status, message: "private" }, "Safe"),
    ).toBe("Safe");
});

test.each([
  [401, "credentials"],
  [403, "not available"],
  [404, "not available"],
  [429, "rate limit"],
  [400, "rejected"],
  [422, "rejected"],
  [500, "provider could not complete"],
  [502, "provider could not complete"],
  [503, "provider could not complete"],
] as const)(
  "native Wiki HTTP %s failure preserves safe classification and logs without replay",
  async (status, expected) => {
    let [reqs, pubs] = [0, 0];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        reqs++;
        return Response.json(
          { error: { message: "private-provider-prose Authorization: private-key" } },
          { status },
        );
      },
    });
    const logs: unknown[][] = [];
    const spy = spyOn(console, "error").mockImplementation((...args) => {
      logs.push(args);
    });
    try {
      const conn = {
        provider: "openai" as const,
        baseURL: `http://127.0.0.1:${server.port}/v1`,
        apiKey: "owned-test-not-a-secret",
      };
      const cause = await generateWiki({
        name: "Owned refusal",
        commit: "a".repeat(40),
        modelId: "gpt-6.1-sol",
        connection: conn,
        pages: [],
        inventory: [{ path: "src/app.ts", sha: "a".repeat(40), size: 20 }],
        changedPaths: ["src/app.ts"],
        sources: [],
        readFiles: async (paths) =>
          paths.map((path) => ({ path, content: "export const app = 1;" })),
        publish: async () => {
          pubs++;
          return [];
        },
        signal: AbortSignal.timeout(10_000),
      }).catch((err: unknown) => err);
      const diag = wikiGenerationFailureMessage(cause, "Safe generic Wiki failure");
      expect(diag).toContain(expected);
      expect([diag.includes("private"), diag.includes("127.0.0.1"), reqs, pubs]).toEqual([
        false,
        false,
        1,
        0,
      ]);
      expect(JSON.stringify(logs)).not.toContain("private-provider-prose");
      expect(JSON.stringify(logs)).not.toContain("private-key");
    } finally {
      spy.mockRestore();
      await server.stop(true);
    }
  },
  15_000,
);
