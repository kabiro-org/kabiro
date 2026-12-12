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
import type { AskFn, SourceFile, SourceScope } from "./generation-planning";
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

const isTopicLocalFailure = (cause: unknown) =>
  cause instanceof WikiTopicQualityError ||
  cause instanceof WikiStructuredResultError ||
  cause instanceof WikiSourceEvidenceError;

function createWritingSchema(topic: Topic) {
  const content = z.object(
    wikiGenerationOutput.shape.pages.element.pick({ body: true, sources: true }).shape,
  );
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

type PlannedLinkTarget = { readonly slug: string; readonly title: string };

function buildWriterOutput(
  draftPages: readonly ({ body: string; sources: string[] } & { id?: unknown; title?: unknown })[],
  topic: Topic,
  pages: readonly WikiPageSnapshot[],
  plannedTargets: readonly PlannedLinkTarget[] = [],
): WikiGenerationOutput {
  const published = new Set([
    ...pages.filter((p) => p.state === "active").map((p) => p.slug),
    ...plannedTargets.map((target) => target.slug),
  ]);
  const tidy = (body: string) => unlinkUnavailableGuides(stripSourcesFooter(body), published);
  return {
    pages: draftPages.map((page) => {
      if ("id" in page && "title" in page) {
        if (typeof page.id !== "string" || typeof page.title !== "string")
          throw new Error("Writer returned an invalid existing page");
        const current = pages.find((c) => c.id === page.id);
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

function collectPublicationIssues(
  output: WikiGenerationOutput,
  publication: WikiGenerationOutput,
  topic: Topic,
  pages: readonly WikiPageSnapshot[],
  readPaths: ReadonlySet<string>,
  isInitialRoot: boolean,
  plannedTargets: readonly PlannedLinkTarget[] = [],
): string[] {
  const issues: string[] = [];
  if (!topic.pageIDs.length && !output.pages.length)
    issues.push("A planned new topic must publish a useful checked page");
  try {
    validateWikiGeneration(publication, pages, readPaths);
  } catch (cause) {
    issues.push(cause instanceof Error ? cause.message : "Invalid Wiki output");
  }
  const escaped =
    output.pages.length > 2 ||
    output.pages.some((p) =>
      p.id
        ? !topic.pageIDs.includes(p.id)
        : p.slug !== topic.slug || p.parentSlug !== topic.parentSlug,
    );
  if (escaped) issues.push("Writer escaped planned topic package");
  const linkablePages = [
    ...pages,
    ...plannedTargets.map((target) => ({
      slug: target.slug,
      title: target.title,
      state: "active",
    })),
  ];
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
    issues.push(...wikiLinkIssues(page.body, linkablePages));
  }
  return issues;
}

function logPreCheckRejections(
  topicSlug: string,
  issues: readonly string[],
  output: WikiGenerationOutput,
  known: ReadonlySet<string>,
  readSources: ReadonlyMap<string, SourceFile>,
) {
  let emptySourceLists = 0;
  let knownUnreadCitations = 0;
  let unknownCitationPaths = 0;
  for (const page of output.pages) {
    if (!page.sources.length) emptySourceLists++;
    for (const path of page.sources) {
      if (!known.has(path)) unknownCitationPaths++;
      else if (!readSources.has(path)) knownUnreadCitations++;
    }
  }
  console.error(
    `[kabiro] Wiki topic ${topicSlug} rejected: ${[...new Set(issues)].join(" | ").slice(0, 600)} | sourceRejections emptySourceLists=${emptySourceLists} knownUnreadCitations=${knownUnreadCitations} unknownCitationPaths=${unknownCitationPaths}`,
  );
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
  onFailure: (cause: unknown) => void;
  getPages: () => readonly WikiPageSnapshot[];
  setPages: (pages: WikiPageSnapshot[]) => void;
  report: (patch: Partial<WikiGenerationProgress>) => void;
  openSourceScope: (seed?: SourceFile[]) => SourceScope;
  ask: AskFn;
};

async function runTopic(
  context: TopicRunnerContext,
  publishPackage: (topic: Topic, output: WikiGenerationOutput) => Promise<void>,
  topic: Topic,
  plannedTopics: Topic[],
  waitParent?: () => Promise<void>,
) {
  const { input, repository, language, known, emptyWiki, metrics, getPages, openSourceScope, ask } =
    context;
  const sources = openSourceScope();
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
    await timed("wait-parent", async () => waitParent?.());
    let validatedOutput: WikiGenerationOutput | undefined;
    const isInitialRoot = emptyWiki && topic.slug === plannedTopics[0]?.slug;
    const plannedTargets = isInitialRoot
      ? plannedTopics.filter((planned) => planned.slug !== topic.slug)
      : [];
    const activeOtherPages = getPages()
      .filter((p) => p.state === "active" && !topic.pageIDs.includes(p.id))
      .map((p) => ({ slug: p.slug, title: p.title, excerpt: pageExcerpt(p.body, 600) }));
    const plannedOtherPages = plannedTargets
      .filter((planned) => !activeOtherPages.some((page) => page.slug === planned.slug))
      .map((planned) => ({
        slug: planned.slug,
        title: planned.title,
        excerpt: pageExcerpt(planned.purpose, 600),
      }));
    await timed("write", () =>
      ask(
        "writer",
        createWritingSchema(topic),
        {
          topic,
          plannedTopics,
          repository,
          ...(language ? { language } : {}),
          currentPages: getPages().filter((p) => topic.pageIDs.includes(p.id)),
          otherPages: [...activeOtherPages, ...plannedOtherPages],
          sources: promptSources(sources.read.values(), writerSources),
          readPaths: [...sources.read.keys()],
        },
        sources,
        wikiWriterTask,
        (draft) => {
          const pages = getPages();
          const output = buildWriterOutput(draft.pages, topic, pages, plannedTargets);
          const publication = input.preparePublication?.(output) ?? output;
          const issues = collectPublicationIssues(
            output,
            publication,
            topic,
            pages,
            new Set(sources.read.keys()),
            isInitialRoot,
            plannedTargets,
          );
          if (issues.length) {
            logPreCheckRejections(topic.slug, issues, output, known, sources.read);
            throw new WikiTopicQualityError(topic.slug, issues);
          }
          validatedOutput = output;
        },
      ),
    );
    if (!validatedOutput) throw new Error("Wiki writer produced no output");
    await timed("publish", () => publishPackage(topic, validatedOutput as WikiGenerationOutput));
    outcome = "published";
  } finally {
    console.info(`[kabiro] Wiki ${metrics.topicLine(topic.slug, outcome)}`);
  }
}

async function stripUnpublishedRootLinks(
  context: Pick<TopicRunnerContext, "input" | "publish" | "emptyWiki" | "getPages" | "setPages">,
  rootSlug: string | undefined,
  publishQueue: Promise<unknown>,
) {
  if (!context.emptyWiki || !rootSlug || context.input.signal.aborted) return;
  const currentRoot = context
    .getPages()
    .find((page) => page.state === "active" && page.slug === rootSlug);
  if (!currentRoot || currentRoot.citations.length === 0) return;
  const activeSlugs = new Set(
    context
      .getPages()
      .filter((page) => page.state === "active")
      .map((page) => page.slug),
  );
  const cleanedBody = unlinkUnavailableGuides(currentRoot.body, activeSlugs);
  if (cleanedBody === currentRoot.body) return;
  try {
    await publishQueue;
    const updated = await context.publish({
      pages: [
        {
          id: currentRoot.id,
          slug: currentRoot.slug,
          title: currentRoot.title,
          body: cleanedBody,
          parentSlug: null,
          sources: currentRoot.citations.map((citation) => citation.path),
        },
      ],
    });
    context.setPages(updated.map((page) => ({ ...page })));
  } catch (cleanupCause) {
    console.error("[kabiro] Wiki root link cleanup skipped", cleanupCause);
  }
}

export function createPackagesStep(context: TopicRunnerContext) {
  const { input, publish, stop, activeSignal, onFailure, setPages, report } = context;
  const activeTopics: Topic[] = [];
  let publishQueue: Promise<unknown> = Promise.resolve();
  // Serialize publications so snapshot updates and DB revision checks never race across siblings.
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
      const topics = [...inputData.topics];
      const failed = new Map<string, unknown>();
      let fatal: { cause: unknown } | undefined;
      const gates = new Map(
        topics.map((t) => {
          const gate = Promise.withResolvers<void>();
          gate.promise.catch(() => undefined);
          return [t.slug, gate] as const;
        }),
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
        report({ topicsDone: ++settled, currentTopic: activeTopics[0]?.title ?? null });
      };

      const recordTopicError = (slug: string, cause: unknown, parentFailed: boolean) => {
        if (activeSignal.aborted || !(parentFailed || isTopicLocalFailure(cause))) {
          if (!fatal) {
            fatal = { cause };
            stop.abort(cause);
          }
        } else {
          failed.set(slug, cause);
        }
      };

      async function runOne(topic: Topic) {
        const gate = gates.get(topic.slug);
        if (!gate) throw new Error("Wiki topic outcome is missing");
        if (topic.parentSlug && failed.has(topic.parentSlug)) {
          const parentFailure = failed.get(topic.parentSlug);
          failed.set(topic.slug, parentFailure);
          gate.reject(parentFailure);
          finish(topic);
          return;
        }
        activeTopics.push(topic);
        report({ currentTopic: activeTopics[0]?.title ?? null });
        const parentGate = topic.parentSlug ? gates.get(topic.parentSlug) : undefined;
        let parentFailed = false;
        const waitParent = parentGate
          ? () =>
              parentGate.promise.catch((cause) => {
                parentFailed = true;
                throw cause;
              })
          : undefined;
        try {
          await runTopic(context, publishPackage, topic, topics, waitParent);
          gate.resolve();
        } catch (cause) {
          recordTopicError(topic.slug, cause, parentFailed);
          gate.reject(cause);
        }
        finish(topic);
      }

      let next = 0;
      await Promise.all(
        Array.from({ length: Math.min(maximumTopicConcurrency, topics.length) }, async () => {
          while (!fatal && next < topics.length) {
            const topic = topics[next++];
            if (topic) await runOne(topic);
          }
        }),
      );

      const [firstFailure] = failed.values();
      if (fatal || failed.size) {
        await stripUnpublishedRootLinks(context, topics[0]?.slug, publishQueue);
        const reported =
          fatal && (input.signal.aborted || !failed.size) ? fatal.cause : firstFailure;
        onFailure(reported);
        throw reported;
      }
      report({ phase: "publishing", topicsDone: topics.length, currentTopic: null });
      return { pages: [] };
    },
  });
}
