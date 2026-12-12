import { createStep } from "@mastra/core/workflows";
import { z } from "zod";
import {
  validateWikiGeneration,
  type WikiGenerationOutput,
  type WikiGenerationProgress,
  type WikiPageSnapshot,
  wikiGenerationOutput,
} from "#domain/knowledge";
import {
  WikiSourceEvidenceError,
  WikiStructuredResultError,
  WikiTopicQualityError,
} from "./generation-failure";
import type { AskFn, FailureRecorder, SourceFile, SourceScope } from "./generation-planning";
import {
  maximumTopicConcurrency,
  overviewHardLimit,
  planSchema,
  type Topic,
  type WikiGenerationInput,
  type WikiMetrics,
  wikiWriterTask,
  writerSources,
} from "./generation-prompts";
import {
  pageExcerpt,
  promptSources,
  type repositoryMap,
  stripSourcesFooter,
  unlinkUnavailableGuides,
  wikiLinkIssues,
} from "./generation-support";

class ParentUnpublished extends Error {
  constructor(readonly origin: unknown) {
    super("The parent Wiki topic was not published");
  }
}

function deferred() {
  let resolve: () => void = () => undefined;
  let reject: (cause: unknown) => void = () => undefined;
  const promise = new Promise<void>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  promise.catch(() => undefined);
  return { promise, resolve, reject };
}

const topicFailure = (cause: unknown) =>
  cause instanceof WikiTopicQualityError ||
  cause instanceof WikiStructuredResultError ||
  cause instanceof WikiSourceEvidenceError;

function createWritingSchema(topic: Topic) {
  // A fresh object schema: picking from the strict output page would stay strict.
  const content = z.object(
    wikiGenerationOutput.shape.pages.element.pick({ body: true, sources: true }).shape,
  );
  // An existing page keeps its Kabiro-owned identity, so any extra key is refused. A new
  // topic's identity comes from the plan, so a stray title or slug is dropped, not fatal.
  return topic.pageIDs.length
    ? z
        .object({
          pages: z
            .array(
              content
                .extend({
                  id: z.enum(topic.pageIDs as [string, ...string[]]),
                  title: wikiGenerationOutput.shape.pages.element.shape.title,
                })
                .strict(),
            )
            .max(2),
        })
        .strict()
    : z.object({ pages: z.array(content).length(1) });
}

function buildWriterOutput(
  draftPages: readonly ({ body: string; sources: string[] } & { id?: unknown; title?: unknown })[],
  topic: Topic,
  pages: readonly WikiPageSnapshot[],
): WikiGenerationOutput {
  // Only published pages can be linked: a guide planned for later or a mistyped slug
  // becomes plain text, and a stray footer is Kabiro's to supply.
  const published = new Set(
    pages.filter((page) => page.state === "active").map((page) => page.slug),
  );
  const tidy = (body: string) => unlinkUnavailableGuides(stripSourcesFooter(body), published);
  return {
    pages: draftPages.map((page) => {
      if ("id" in page && "title" in page) {
        if (typeof page.id !== "string" || typeof page.title !== "string")
          throw new Error("Writer returned an invalid existing page");
        const current = pages.find((candidate) => candidate.id === page.id);
        if (!current || !topic.pageIDs.includes(current.id))
          throw new Error("Writer referenced an unavailable topic page");
        return {
          id: page.id,
          title: page.title,
          body: tidy(page.body),
          sources: page.sources,
          slug: current.slug,
          parentSlug: null,
        };
      }
      return {
        ...page,
        body: tidy(page.body),
        id: null,
        slug: topic.slug,
        title: topic.title,
        parentSlug: topic.parentSlug,
      };
    }),
  };
}

function writerEscapedTopic(output: WikiGenerationOutput, topic: Topic): boolean {
  if (output.pages.length > 2) return true;
  return output.pages.some((page) =>
    page.id
      ? !topic.pageIDs.includes(page.id)
      : page.slug !== topic.slug || page.parentSlug !== topic.parentSlug,
  );
}

function collectPublicationIssues(params: {
  output: WikiGenerationOutput;
  publication: WikiGenerationOutput;
  topic: Topic;
  pages: readonly WikiPageSnapshot[];
  readPaths: ReadonlySet<string>;
  emptyWiki: boolean;
  plannedTopics: readonly Topic[];
}): string[] {
  const { output, publication, topic, pages, readPaths, emptyWiki, plannedTopics } = params;
  const issues: string[] = [];
  if (!topic.pageIDs.length && !output.pages.length)
    issues.push("A planned new topic must publish a useful checked page");
  try {
    validateWikiGeneration(publication, pages, readPaths);
  } catch (cause) {
    issues.push(cause instanceof Error ? cause.message : "Invalid Wiki output");
  }
  if (writerEscapedTopic(output, topic)) issues.push("Writer escaped planned topic package");
  const isInitialRoot = emptyWiki && topic.slug === plannedTopics[0]?.slug;
  for (const page of publication.pages) {
    if (
      !page.id &&
      page.parentSlug === null &&
      isInitialRoot &&
      page.body.length > overviewHardLimit
    )
      issues.push(
        `Shorten the new root overview from ${page.body.length} to at most 2400 characters; put interfaces/tests in child guides`,
      );
    if (/^(?:#{1,6}\s+)?sources\s*:?\s*$/im.test(page.body))
      issues.push("Source footer belongs in Kabiro");
    issues.push(...wikiLinkIssues(page.body, pages));
  }
  return issues;
}

function logPreCheckRejections(params: {
  topicSlug: string;
  issues: readonly string[];
  output: WikiGenerationOutput;
  known: ReadonlySet<string>;
  readSources: ReadonlyMap<string, SourceFile>;
}) {
  const { topicSlug, issues, output, known, readSources } = params;
  // Count occurrences, including duplicates across pages; never log rejected strings.
  const sourceRejections = {
    emptySourceLists: 0,
    knownUnreadCitations: 0,
    unknownCitationPaths: 0,
  };
  for (const page of output.pages) {
    if (!page.sources.length) sourceRejections.emptySourceLists++;
    for (const path of page.sources) {
      if (!known.has(path)) sourceRejections.unknownCitationPaths++;
      else if (!readSources.has(path)) sourceRejections.knownUnreadCitations++;
    }
  }
  console.error(
    `[kabiro] Wiki topic ${topicSlug} rejected: ${[...new Set(issues)].join(" | ").slice(0, 600)} | sourceRejections emptySourceLists=${sourceRejections.emptySourceLists} knownUnreadCitations=${sourceRejections.knownUnreadCitations} unknownCitationPaths=${sourceRejections.unknownCitationPaths}`,
  );
}

function parentWaiter(parent: ReturnType<typeof deferred> | undefined) {
  if (!parent) return undefined;
  return async () => {
    try {
      await parent.promise;
    } catch (cause) {
      throw new ParentUnpublished(cause);
    }
  };
}

export type TopicRunnerContext = {
  input: WikiGenerationInput;
  publish: NonNullable<WikiGenerationInput["publish"]>;
  repository: ReturnType<typeof repositoryMap>;
  language: string | undefined;
  known: ReadonlySet<string>;
  emptyWiki: boolean;
  stop: AbortController;
  activeSignal: AbortSignal;
  metrics: WikiMetrics;
  generationFailure: FailureRecorder;
  getPages: () => readonly WikiPageSnapshot[];
  setPages: (pages: WikiPageSnapshot[]) => void;
  report: (patch: Partial<WikiGenerationProgress>) => void;
  openSourceScope: (seed?: SourceFile[]) => SourceScope;
  ask: AskFn;
};

type PublishPackageFn = (topic: Topic, output: WikiGenerationOutput) => Promise<void>;

async function runTopic(
  context: TopicRunnerContext,
  publishPackage: PublishPackageFn,
  topic: Topic,
  plannedTopics: Topic[],
  awaitParent?: () => Promise<void>,
) {
  const { input, repository, language, known, emptyWiki, metrics, getPages, openSourceScope, ask } =
    context;
  const sources = openSourceScope();
  const ownPages = () => getPages().filter((page) => topic.pageIDs.includes(page.id));
  const otherPages = () =>
    getPages()
      .filter((page) => page.state === "active" && !topic.pageIDs.includes(page.id))
      .map((page) => ({
        slug: page.slug,
        title: page.title,
        excerpt: pageExcerpt(page.body, 600),
      }));
  const timed = async <T>(stage: string, work: () => Promise<T>) => {
    const began = performance.now();
    try {
      return await work();
    } finally {
      metrics.stage(topic.slug, stage, performance.now() - began);
    }
  };
  let outcome = "failed";
  try {
    await timed("read", async () => {
      for (let offset = 0; offset < topic.paths.length; offset += 8)
        await sources.readFiles(topic.paths.slice(offset, offset + 8));
    });
    await timed("wait-parent", async () => awaitParent?.());
    const writingSchema = createWritingSchema(topic);
    let validatedOutput: WikiGenerationOutput | undefined;
    await timed("write", () =>
      ask(
        "writer",
        writingSchema,
        {
          topic,
          plannedTopics,
          repository,
          ...(language ? { language } : {}),
          currentPages: ownPages(),
          otherPages: otherPages(),
          sources: promptSources(sources.read.values(), writerSources),
          readPaths: [...sources.read.keys()],
        },
        sources,
        wikiWriterTask,
        (draft) => {
          const pages = getPages();
          const output = buildWriterOutput(draft.pages, topic, pages);
          // Validate the exact human-preserving publication body while keeping the
          // generated output separate so publication merges human edits only once.
          const publication = input.preparePublication?.(output) ?? output;
          const issues = collectPublicationIssues({
            output,
            publication,
            topic,
            pages,
            readPaths: new Set(sources.read.keys()),
            emptyWiki,
            plannedTopics,
          });
          if (issues.length) {
            logPreCheckRejections({
              topicSlug: topic.slug,
              issues,
              output,
              known,
              readSources: sources.read,
            });
            throw new WikiTopicQualityError(topic.slug, issues);
          }
          validatedOutput = output;
        },
      ),
    );
    if (!validatedOutput) throw new Error("Wiki writer produced no output");
    const readyOutput = validatedOutput;
    await timed("publish", () => publishPackage(topic, readyOutput));
    outcome = "published";
  } finally {
    console.info(`[kabiro] Wiki ${metrics.topicLine(topic.slug, outcome)}`);
  }
}

export function createPackagesStep(context: TopicRunnerContext) {
  const { input, publish, stop, activeSignal, generationFailure, setPages, report } = context;
  const activeTopics: Topic[] = [];
  let publishQueue: Promise<unknown> = Promise.resolve();
  // Publication is one ordered, atomic write at a time so page snapshots and
  // database revision checks never race across sibling topics.
  function publishPackage(topic: Topic, output: WikiGenerationOutput) {
    const run = publishQueue.then(async () => {
      activeSignal.throwIfAborted();
      report({ phase: "publishing", currentTopic: topic.title });
      setPages((await publish(output)).map((page) => ({ ...page })));
      report({ phase: "writing", currentTopic: activeTopics[0]?.title ?? null });
    });
    publishQueue = run.catch(() => undefined);
    return run;
  }

  return createStep({
    id: "write-and-publish-topics",
    inputSchema: planSchema,
    outputSchema: wikiGenerationOutput,
    execute: async ({ inputData }) => {
      // A topic whose writing fails must not discard independent siblings. Children under
      // an unpublished parent are skipped; the first failure is reported so a retry resumes
      // with only the remaining topics.
      const topics = [...inputData.topics];
      const failed = new Map<string, unknown>();
      let fatal: { cause: unknown } | undefined;
      const outcomes = new Map<string, ReturnType<typeof deferred>>(
        topics.map((topic) => [topic.slug, deferred()]),
      );
      let settled = 0;
      report({
        phase: "writing",
        topicsTotal: topics.length,
        topicsDone: 0,
        currentTopic: topics[0]?.title ?? null,
      });
      const finish = (topic: Topic) => {
        const index = activeTopics.indexOf(topic);
        if (index >= 0) activeTopics.splice(index, 1);
        settled++;
        report({ topicsDone: settled, currentTopic: activeTopics[0]?.title ?? null });
      };
      const noteFatal = (cause: unknown) => {
        if (fatal) return;
        fatal = { cause };
        stop.abort(cause);
      };
      async function settle(topic: Topic) {
        const outcome = outcomes.get(topic.slug);
        if (!outcome) throw new Error("Wiki topic outcome is missing");
        if (topic.parentSlug && failed.has(topic.parentSlug)) {
          const parentFailure = failed.get(topic.parentSlug);
          failed.set(topic.slug, parentFailure);
          outcome.reject(parentFailure);
          finish(topic);
          return;
        }
        activeTopics.push(topic);
        report({ currentTopic: activeTopics[0]?.title ?? null });
        const parent = topic.parentSlug ? outcomes.get(topic.parentSlug) : undefined;
        try {
          await runTopic(context, publishPackage, topic, topics, parentWaiter(parent));
          outcome.resolve();
        } catch (cause) {
          const origin = cause instanceof ParentUnpublished ? cause.origin : cause;
          if (activeSignal.aborted || !(cause instanceof ParentUnpublished || topicFailure(cause)))
            noteFatal(origin);
          else failed.set(topic.slug, origin);
          outcome.reject(origin);
        }
        finish(topic);
      }
      let next = 0;
      async function worker() {
        while (!fatal) {
          const topic = topics[next];
          if (topic) {
            next++;
            await settle(topic);
          } else return;
        }
      }
      await Promise.all(
        Array.from(
          {
            length: Math.min(maximumTopicConcurrency, topics.length),
          },
          worker,
        ),
      );
      const [firstFailure] = failed.values();
      if (fatal) {
        const reported =
          failed.size && !input.signal.aborted ? firstFailure : (fatal as { cause: unknown }).cause;
        generationFailure.set(reported);
        throw reported;
      }
      if (failed.size) {
        generationFailure.set(firstFailure);
        throw firstFailure;
      }
      report({ phase: "publishing", topicsDone: topics.length, currentTopic: null });
      return { pages: [] };
    },
  });
}
