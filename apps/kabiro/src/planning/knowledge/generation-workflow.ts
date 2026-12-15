import { z } from "zod";
import { isStructuredOutputFailure } from "#domain/conversation";
import {
  documentationLanguage,
  knowledgeIcons,
  validateWikiGeneration,
  type WikiGenerationOutput,
  type WikiGenerationProgress,
  type WikiPageSnapshot,
  wikiGenerationOutput,
} from "#domain/knowledge";
import {
  type AiSdkLanguageModel,
  type AiSdkToolDef,
  nativeStepGuard,
  runAiSdkLoop,
} from "../../agents/models/execution-policy";
import type {
  ModelUsageSink,
  ResolvedModelConnection,
} from "../../agents/models/inference-contracts";
import { createAiSdkModel, modelProviderOptions } from "../../agents/models/native";
import { installationPlanningConnection } from "../../agents/models/resolver";
import { createMastraUsage } from "../../platform/usage/api";
import { runBounded } from "../../shared/run-bounded";
import { findReadableCodePaths } from "./code-read";
import * as support from "./generation-support";

export type WikiGenerationInput = {
  runId?: string;
  name: string;
  actorTemplatePath?: string;
  commit: string;
  modelId: string;
  connection?: ResolvedModelConnection;
  pages: WikiPageSnapshot[];
  completedPageIDs?: readonly string[];
  inventory: Array<{ path: string; sha: string; size: number }>;
  changedPaths: string[];
  sources: Array<{ path: string; content: string }>;
  readFiles(paths: string[]): Promise<Array<{ path: string; content: string }>>;
  preparePublication?(output: WikiGenerationOutput): WikiGenerationOutput;
  publish?(output: WikiGenerationOutput): Promise<WikiPageSnapshot[]>;
  providerRequests?: { remaining: number };
  progress?(progress: WikiGenerationProgress): Promise<void>;
  usageSink?(callID: string): ModelUsageSink;
  signal: AbortSignal;
};

type SourceFile = { path: string; content: string };
type DraftPage = { body: string; sources: string[]; id?: unknown; title?: unknown };

const maximumTopicConcurrency = 3;
const overviewHardLimit = 3_000;
const TOOL_ROUNDS: Record<string, number> = { "topic-planner": 8, writer: 6 };
const TOKENS = { default: 8_000, writer: 12_000, max: 32_000 };

const topicSchema = z.object({
  slug: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  title: z.string().min(1).max(200),
  purpose: z.string().min(1).max(800),
  paths: z.array(z.string()).min(1).max(16),
  pageIDs: z.array(z.uuid()).max(12),
  parentSlug: z.string().nullable(),
  icon: z.enum(knowledgeIcons).optional(),
});
const planSchema = z.object({ topics: z.array(topicSchema).max(8) });
type Topic = z.infer<typeof topicSchema>;
type WikiPlan = z.infer<typeof planSchema>;

const isRetryable = (c: unknown) =>
  isStructuredOutputFailure(c) ||
  (c instanceof support.WikiGenerationError && ["plan", "quality", "evidence"].includes(c.code));
const isTruncatedErr = (c: unknown) =>
  typeof c === "object" &&
  c !== null &&
  ["STRUCTURED_OUTPUT_TRUNCATED", "STRUCTURED_OUTPUT_OBJECT_UNDEFINED"].includes(
    String((c as { id?: unknown }).id),
  );
const excerpt = (s: string, n: number) => {
  const t = s.trim();
  return t.length <= n ? t : `${t.slice(0, n)}…`;
};

function createWritingSchema(topic: Topic) {
  const { body, sources, title } = wikiGenerationOutput.shape.pages.element.shape;
  const content = z.object({ body, sources });
  if (!topic.pageIDs.length) return z.object({ pages: z.array(content).length(1) });
  return z
    .object({
      pages: z
        .array(
          content.extend({ id: z.enum(topic.pageIDs as [string, ...string[]]), title }).strict(),
        )
        .max(2),
    })
    .strict();
}

function validatePlan(
  plan: WikiPlan,
  pages: readonly WikiPageSnapshot[],
  known: ReadonlySet<string>,
  completed: ReadonlySet<string>,
) {
  const active = pages.filter((p) => p.state === "active");
  const [activeIds, activeSlugs] = [
    new Set(active.map((p) => p.id)),
    new Set(active.map((p) => p.slug)),
  ];
  const [slugs, ids] = [new Set<string>(), new Set<string>()];
  const fail = (msg: string): never => {
    throw new support.WikiGenerationError("plan", msg);
  };
  if (!active.length && (!plan.topics.length || plan.topics[0]?.parentSlug !== null))
    fail("Initial Wiki needs a checked overview first.");
  for (const t of plan.topics) {
    const unknown = t.paths.filter((p) => !known.has(p));
    if (unknown.length)
      fail(
        `Unknown seed paths: ${unknown
          .slice(0, 8)
          .map((p) => p.slice(0, 500))
          .join(", ")}.`,
      );
    if (slugs.has(t.slug)) fail(`Repeated topic slug: ${t.slug}.`);
    const badIDs = t.pageIDs.filter((id) => !activeIds.has(id) || completed.has(id) || ids.has(id));
    if (badIDs.length) fail(`Unavailable or repeated pageIDs: ${badIDs.slice(0, 12).join(", ")}.`);
    if (t.parentSlug && !slugs.has(t.parentSlug) && !activeSlugs.has(t.parentSlug))
      fail("Every parent must name an earlier planned topic or an active currentPage.");
    slugs.add(t.slug);
    for (const id of t.pageIDs) ids.add(id);
  }
}

const remainingPlan = (plan: WikiPlan, completed: ReadonlySet<string>): WikiPlan => ({
  topics: plan.topics.flatMap((t) => {
    if (!t.pageIDs.length) return [t];
    const pageIDs = t.pageIDs.filter((id) => !completed.has(id));
    return pageIDs.length ? [{ ...t, pageIDs }] : [];
  }),
});

function createFileFetcher(readFiles: WikiGenerationInput["readFiles"]) {
  const inflight = new Map<string, Promise<SourceFile>>();
  return (paths: string[]) => {
    const missing = [...new Set(paths.filter((p) => !inflight.has(p)))];
    if (missing.length) {
      const batch = readFiles(missing);
      for (const path of missing) {
        const entry = batch.then((files) => {
          const found = files.find((c) => c.path === path);
          if (!found) throw new Error("Source unavailable");
          return found;
        });
        entry.catch(() => inflight.get(path) === entry && inflight.delete(path));
        inflight.set(path, entry);
      }
    }
    return Promise.all(
      paths.map((p) => inflight.get(p) ?? Promise.reject(new Error("Source unavailable"))),
    );
  };
}

function openSourceScope(
  inventory: WikiGenerationInput["inventory"],
  known: ReadonlySet<string>,
  fetchFiles: ReturnType<typeof createFileFetcher>,
  signal: AbortSignal,
  seed: SourceFile[] = [],
) {
  const read = new Map(seed.map((f) => [f.path, f]));
  let bytes = seed.reduce((sum, f) => sum + Buffer.byteLength(f.content), 0);
  const readFiles = async (paths: string[]) => {
    signal.throwIfAborted();
    const missing = [...new Set(paths)].filter((p) => !read.has(p));
    if (missing.some((p) => !known.has(p)) || read.size + missing.length > 48)
      throw new Error("Topic source count exceeded");
    for (const f of missing.length ? await fetchFiles(missing) : []) {
      if (read.has(f.path)) continue;
      bytes += Buffer.byteLength(f.content);
      if (bytes > 240_000) throw new Error("Topic source bytes exceeded");
      read.set(f.path, f);
    }
    return paths.map((p) => {
      const f = read.get(p);
      if (!f) throw new Error("Source unavailable");
      return f;
    });
  };
  return {
    read,
    readFiles,
    tools: {
      readSource: {
        description: "Read source files.",
        inputSchema: z.object({
          paths: z.array(z.string().min(1).max(500)).min(1).max(8),
          startLine: z.number().int().min(1).max(1_000_000).optional(),
        }),
        execute: async (raw) => {
          const { paths, startLine } = raw as { paths: string[]; startLine?: number };
          let budget = 24_000;
          return (await readFiles(paths)).map((f) => {
            const ex = support.sourceExcerpt(f, Math.min(12_000, budget), startLine ?? 1);
            budget = Math.max(0, budget - ex.content.length);
            return ex;
          });
        },
      },
      listDirectory: {
        description: "List one repository directory level.",
        inputSchema: z.object({
          path: z.string().max(500),
          offset: z.number().int().min(0).max(100_000).optional(),
        }),
        execute: async (raw) => {
          const { path, offset } = raw as { path: string; offset?: number };
          signal.throwIfAborted();
          return support.listDirectory(inventory, path, offset ?? 0);
        },
      },
      findFiles: {
        description: "Find source and documentation paths.",
        inputSchema: z.object({ query: z.string().min(1).max(200) }),
        execute: async (raw) => {
          const { query } = raw as { query: string };
          signal.throwIfAborted();
          return findReadableCodePaths(inventory, query);
        },
      },
    } satisfies Record<string, AiSdkToolDef>,
  };
}

function validateTopicDraft(
  draftPages: readonly DraftPage[],
  pages: readonly WikiPageSnapshot[],
  topic: Topic,
  topics: readonly Topic[],
  emptyWiki: boolean,
  preparePublication: WikiGenerationInput["preparePublication"],
  known: ReadonlySet<string>,
  readPaths: ReadonlyMap<string, SourceFile>,
): WikiGenerationOutput {
  const isRoot = emptyWiki && topic.slug === topics[0]?.slug;
  const targets = isRoot ? topics.filter((t) => t.slug !== topic.slug) : [];
  const published = new Set([
    ...pages.filter((p) => p.state === "active").map((p) => p.slug),
    ...targets.map((t) => t.slug),
  ]);
  const tidy = (b: string) =>
    support.unlinkUnavailableGuides(support.stripSourcesFooter(b), published);
  const output: WikiGenerationOutput = {
    pages: draftPages.map((p) => {
      const base = { body: tidy(p.body), sources: p.sources };
      if (!("id" in p && "title" in p))
        return {
          ...base,
          id: null,
          slug: topic.slug,
          title: topic.title,
          parentSlug: topic.parentSlug,
          icon: support.resolveTopicIcon(topic),
        };
      const cur = typeof p.id === "string" ? pages.find((c) => c.id === p.id) : undefined;
      if (!cur || typeof p.title !== "string" || !topic.pageIDs.includes(cur.id))
        throw new Error("Writer referenced an unavailable topic page");
      return {
        ...base,
        id: cur.id,
        title: p.title,
        slug: cur.slug,
        parentSlug: null,
        icon: support.resolveTopicIcon({ ...topic, slug: cur.slug, title: p.title }),
      };
    }),
  };
  const publication = preparePublication?.(output) ?? output;
  const issues: string[] = [];
  try {
    validateWikiGeneration(publication, pages, new Set(readPaths.keys()));
  } catch (cause) {
    issues.push(cause instanceof Error ? cause.message : "Invalid Wiki output");
  }
  const linkable = [
    ...pages,
    ...targets.map((t) => ({ slug: t.slug, title: t.title, state: "active" })),
  ];
  for (const page of publication.pages) {
    if (!page.id && page.parentSlug === null && isRoot && page.body.length > overviewHardLimit)
      issues.push(
        `Shorten the new root overview from ${page.body.length} to at most 2400 characters; put interfaces/tests in child guides`,
      );
    if (/^(?:#{1,6}\s+)?sources\s*:?\s*$/im.test(page.body))
      issues.push("Source footer belongs in Kabiro");
    issues.push(...support.wikiLinkIssues(page.body, linkable));
  }
  if (!issues.length) return output;
  const cited = output.pages.flatMap((p) => p.sources);
  const counts = `emptySourceLists=${output.pages.filter((p) => !p.sources.length).length} knownUnreadCitations=${cited.filter((p) => known.has(p) && !readPaths.has(p)).length} unknownCitationPaths=${cited.filter((p) => !known.has(p)).length}`;
  console.error(
    `[kabiro] Wiki topic ${topic.slug} rejected: ${[...new Set(issues)].join(" | ").slice(0, 600)} | sourceRejections ${counts}`,
  );
  throw new support.WikiGenerationError(
    "quality",
    "Wiki topic failed bounded quality checks",
    issues,
  );
}

type AskRuntime = {
  connection: ResolvedModelConnection;
  modelId: string;
  providerOptions: ReturnType<typeof modelProviderOptions>;
  rateLimit: support.RateLimitState;
  requests?: { remaining: number } | undefined;
  usageSink?: WikiGenerationInput["usageSink"];
  signal: AbortSignal;
  stats: { modelSteps: number; toolRounds: number; pausedMs: number };
};

const repairPrompt = (idx: number, cause: unknown, truncated: boolean) => {
  if (idx === 2)
    return "Return only the JSON for this schema. No tools, no commentary, no code fence.";
  const detail =
    cause instanceof support.WikiGenerationError && cause.issues?.length
      ? cause.issues.join(" ")
      : cause instanceof Error
        ? cause.message
        : "Respect every declared bound.";
  return `Validation failed: ${detail} Correct the rejectedResult using inspected sources.${truncated ? " Return a shorter result and finish the JSON." : ""}`;
};

async function invokeStage<T extends z.ZodType>(
  stage: { model: AiSdkLanguageModel; system: string; tools: Record<string, AiSdkToolDef> },
  schema: T,
  payload: unknown,
  tokens: number,
  allowTools: boolean,
  rounds: number,
  rt: AskRuntime,
) {
  const usage = createMastraUsage(
    rt.usageSink?.(crypto.randomUUID()),
    rt.connection.provider ?? "openai",
    rt.signal,
  );
  await usage.begin();
  let failed = true;
  const guard = nativeStepGuard({
    signal: rt.signal,
    maxInputBytes: 1024 * 1024,
    ...(rt.requests ? { requests: rt.requests } : {}),
  });
  try {
    const res = await runAiSdkLoop({
      model: stage.model,
      system: stage.system,
      prompt: JSON.stringify(payload),
      tools: stage.tools,
      outputSchema: schema,
      maxSteps: rounds + 2,
      maxOutputTokens: tokens,
      abortSignal: rt.signal,
      onStepFinish: async (step) => {
        rt.stats.modelSteps++;
        if (step.toolCalls.length > 0) rt.stats.toolRounds++;
        await usage.onStepFinish(step);
      },
      prepareStep: async (step) => {
        await guard(step);
        if (!allowTools || step.stepNumber >= rounds) return { toolChoice: "none" as const };
      },
      ...(rt.providerOptions ? { providerOptions: rt.providerOptions } : {}),
    });
    rt.signal.throwIfAborted();
    failed = false;
    return res.object;
  } finally {
    await usage.finish(failed);
  }
}

async function askWithRepair<T extends z.ZodType>(
  rt: AskRuntime,
  id: string,
  schema: T,
  prompt: Record<string, unknown>,
  tools: ReturnType<typeof openSourceScope>["tools"],
  task: string,
  validate?: (value: z.output<T>) => void | Promise<void>,
): Promise<z.output<T>> {
  rt.signal.throwIfAborted();
  const rounds = TOOL_ROUNDS[id] ?? 2;
  const baseTokens = id === "writer" ? TOKENS.writer : TOKENS.default;
  const stage = {
    model: support.retryRateLimited(await createAiSdkModel(rt.connection, rt.modelId), {
      signal: rt.signal,
      state: rt.rateLimit,
      requests: rt.requests,
      onWait: (ms) => {
        rt.stats.pausedMs += ms;
      },
    }),
    tools,
    system: `${support.WIKI_INSTRUCTIONS}\n${task}\nYou have at most ${rounds} rounds of tool calls.`,
  };
  let [rejectedResult, firstCause, truncated]: [unknown, unknown, boolean] = [
    undefined,
    undefined,
    false,
  ];
  for (const [idx, allowTools] of [true, true, false].entries()) {
    rt.signal.throwIfAborted();
    const payload =
      idx === 0
        ? prompt
        : { input: prompt, rejectedResult, correction: repairPrompt(idx, firstCause, truncated) };
    const tokens = truncated ? Math.min(baseTokens * 2, TOKENS.max) : baseTokens;
    try {
      const raw = await invokeStage(stage, schema, payload, tokens, allowTools, rounds, rt);
      if (idx === 0) rejectedResult = raw;
      const checked = schema.safeParse(raw);
      if (checked.success) {
        await validate?.(checked.data);
        return checked.data;
      }
      firstCause ??= checked.error;
    } catch (err) {
      truncated ||= isTruncatedErr(err);
      if (!isStructuredOutputFailure(err) && (idx > 0 || !isRetryable(err))) throw err;
      if (idx === 0) firstCause = err;
    }
  }
  throw new support.WikiGenerationError(
    "structured",
    "Structured output validation failed for the Wiki result",
  );
}

function groupIntoWaves(topics: readonly Topic[]): Topic[][] {
  const waves: Topic[][] = [];
  const placed = new Set<string>();
  for (let rem = [...topics]; rem.length; ) {
    const wave = rem.filter(
      (t) =>
        !t.parentSlug || placed.has(t.parentSlug) || !topics.some((o) => o.slug === t.parentSlug),
    );
    const batch = wave.length ? wave : rem;
    waves.push(batch);
    for (const t of batch) placed.add(t.slug);
    rem = rem.filter((t) => !placed.has(t.slug));
  }
  return waves;
}

export async function generateWiki(input: WikiGenerationInput): Promise<WikiGenerationOutput> {
  if (!input.publish) throw new Error("Wiki workflow requires checked publication");
  const publish = input.publish;
  const connection = input.connection ?? installationPlanningConnection();
  const stop = new AbortController();
  const signal = AbortSignal.any([input.signal, stop.signal]);
  const stats = { modelSteps: 0, toolRounds: 0, pausedMs: 0 };
  const progress: WikiGenerationProgress = {
    phase: "planning",
    topicsTotal: 0,
    topicsDone: 0,
    currentTopic: null,
  };
  let progressWrites: Promise<unknown> = Promise.resolve();
  const report = (patch: Partial<WikiGenerationProgress>) => {
    Object.assign(progress, patch, { stats: { ...stats, pausedMs: Math.round(stats.pausedMs) } });
    if (input.progress) {
      const snap = { ...progress };
      progressWrites = progressWrites.then(() => input.progress?.(snap)).catch(() => undefined);
    }
  };

  let pages = input.pages.map((p) => ({ ...p }));
  const completedIDs = new Set(input.completedPageIDs ?? []);
  const repository = support.repositoryMap(input.inventory, input.actorTemplatePath);
  const language = documentationLanguage([
    ...input.sources.map((f) => f.content),
    ...pages.map((p) => p.body),
  ]);
  const emptyWiki = !pages.some((p) => p.state === "active");
  const known = new Set(input.inventory.map((f) => f.path));
  const fetchFiles = createFileFetcher(input.readFiles);
  const openScope = (seed?: SourceFile[]) =>
    openSourceScope(input.inventory, known, fetchFiles, signal, seed);
  const rt: AskRuntime = {
    connection,
    modelId: input.modelId,
    providerOptions: modelProviderOptions(connection, input.modelId),
    rateLimit: { until: 0 },
    requests: input.providerRequests,
    usageSink: input.usageSink,
    signal,
    stats,
  };

  try {
    const rawPlan = await askWithRepair(
      rt,
      "topic-planner",
      planSchema,
      {
        project: input.name,
        repository,
        changedPaths: input.changedPaths,
        currentPages: pages,
        completedPageIDs: [...completedIDs],
        initialSources: input.sources.map((f) =>
          f.content.length <= 6_000
            ? f
            : { path: f.path, content: f.content.slice(0, 6_000), truncated: true },
        ),
      },
      openScope(input.sources).tools,
      support.WIKI_PLANNER_TASK,
      (c) => validatePlan(remainingPlan(c, completedIDs), pages, known, completedIDs),
    );
    const plan = remainingPlan(rawPlan, completedIDs);
    const overview = plan.topics[0];
    if (emptyWiki && overview?.parentSlug === null)
      plan.topics = plan.topics.map((t) =>
        t === overview || t.parentSlug !== null ? t : { ...t, parentSlug: overview.slug },
      );

    const topics = [...plan.topics];
    const failed = new Map<string, unknown>();
    let fatal: { cause: unknown } | undefined;
    let publishQueue: Promise<unknown> = Promise.resolve();
    let settled = 0;
    report({
      phase: "writing",
      topicsTotal: topics.length,
      topicsDone: 0,
      currentTopic: topics[0]?.title ?? null,
    });

    const runTopic = async (topic: Topic) => {
      if (topic.parentSlug && failed.has(topic.parentSlug)) {
        failed.set(topic.slug, failed.get(topic.parentSlug));
        return report({ topicsDone: ++settled });
      }
      report({ currentTopic: topic.title });
      try {
        const sources = openScope();
        await sources.readFiles(topic.paths);
        let rem = 60_000;
        const promptSources = [...sources.read.values()].map((f) => {
          if (rem <= 0) return { path: f.path, content: "", truncated: true as const };
          const ex = support.sourceExcerpt(f, Math.min(8_000, rem));
          rem -= ex.content.length;
          return ex;
        });
        const otherPages = [
          ...pages
            .filter((p) => p.state === "active" && !topic.pageIDs.includes(p.id))
            .map((p) => ({ slug: p.slug, title: p.title, excerpt: excerpt(p.body, 600) })),
          ...(emptyWiki && topic === topics[0]
            ? topics
                .slice(1)
                .map((t) => ({ slug: t.slug, title: t.title, excerpt: excerpt(t.purpose, 600) }))
            : []),
        ];
        let validated: WikiGenerationOutput | undefined;
        await askWithRepair(
          rt,
          "writer",
          createWritingSchema(topic),
          {
            topic,
            plannedTopics: topics,
            repository,
            ...(language ? { language } : {}),
            currentPages: pages.filter((p) => topic.pageIDs.includes(p.id)),
            otherPages,
            sources: promptSources,
            readPaths: [...sources.read.keys()],
          },
          sources.tools,
          support.WIKI_WRITER_TASK,
          (draft) => {
            validated = validateTopicDraft(
              draft.pages,
              pages,
              topic,
              topics,
              emptyWiki,
              input.preparePublication,
              known,
              sources.read,
            );
          },
        );
        if (!validated) throw new Error("Wiki writer produced no output");
        const out = validated;
        const pub = publishQueue.then(async () => {
          signal.throwIfAborted();
          report({ phase: "publishing", currentTopic: topic.title });
          pages = (await publish(out)).map((p) => ({ ...p }));
          report({ phase: "writing", currentTopic: null });
        });
        publishQueue = pub.catch(() => undefined);
        await pub;
      } catch (cause) {
        const local =
          cause instanceof support.WikiGenerationError &&
          ["quality", "structured", "evidence"].includes(cause.code);
        if (signal.aborted || !local) {
          if (!fatal) {
            fatal = { cause };
            stop.abort(cause);
          }
        } else failed.set(topic.slug, cause);
      } finally {
        report({ topicsDone: ++settled });
      }
    };

    for (const wave of groupIntoWaves(topics)) {
      if (fatal) break;
      await runBounded(wave, maximumTopicConcurrency, runTopic, {
        shouldStop: () => Boolean(fatal),
      });
    }
    if (fatal || failed.size) {
      const active = pages.filter((p) => p.state === "active");
      const root =
        emptyWiki && !input.signal.aborted
          ? active.find((p) => p.slug === topics[0]?.slug)
          : undefined;
      const cleaned = root?.citations.length
        ? support.unlinkUnavailableGuides(root.body, new Set(active.map((p) => p.slug)))
        : undefined;
      if (root && cleaned && cleaned !== root.body) {
        await publishQueue;
        const { id, slug, title, citations } = root;
        await publish({
          pages: [
            {
              id,
              slug,
              title,
              body: cleaned,
              parentSlug: null,
              sources: citations.map((c) => c.path),
            },
          ],
        }).catch(() => {});
      }
      const [firstFailure] = failed.values();
      throw fatal && (input.signal.aborted || !failed.size) ? fatal.cause : firstFailure;
    }
    report({ phase: "publishing", topicsDone: topics.length, currentTopic: null });
    return { pages: [] };
  } finally {
    report({});
    await progressWrites;
  }
}
