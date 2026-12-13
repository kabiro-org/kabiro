import {
  documentationLanguage,
  type WikiGenerationOutput,
  type WikiGenerationProgress,
} from "#domain/knowledge";
import { modelProviderOptions } from "../../agents/models/native";
import { installationPlanningConnection } from "../../agents/models/resolver";
import {
  createAsk,
  createFileCache,
  planWikiTopics,
  type SourceFile,
  sourceScope,
} from "./generation-planning";
import { createWikiMetrics, type WikiGenerationInput } from "./generation-prompts";
import { repositoryMap } from "./generation-support";
import { writeAndPublishTopics } from "./generation-topic-runner";

export { maximumTopicConcurrency } from "./generation-prompts";

export async function generateWiki(input: WikiGenerationInput): Promise<WikiGenerationOutput> {
  if (!input.publish) throw new Error("Wiki workflow requires checked publication");
  const publish = input.publish;
  const connection = input.connection ?? installationPlanningConnection();
  const providerOptions = modelProviderOptions(connection, input.modelId);
  const stop = new AbortController();
  const relayAbort = () => stop.abort(input.signal.reason);
  if (input.signal.aborted) relayAbort();
  else input.signal.addEventListener("abort", relayAbort, { once: true });
  const activeSignal = stop.signal;
  const rateLimit = { until: 0 };
  const progress = {
    phase: "planning",
    topicsTotal: 0,
    topicsDone: 0,
    currentTopic: null,
  } as WikiGenerationProgress;
  const metrics = createWikiMetrics();
  let progressWrites: Promise<unknown> = Promise.resolve();
  function report(patch: Partial<WikiGenerationProgress>) {
    Object.assign(progress, patch, { stats: metrics.totals() });
    const progressSink = input.progress;
    if (!progressSink) return;
    const snapshot = { ...progress };
    progressWrites = progressWrites.then(() => progressSink(snapshot)).catch(() => undefined);
  }
  let pages = input.pages.map((page) => ({ ...page }));
  const getPages = () => pages;
  const setPages = (next: typeof pages) => {
    pages = next;
  };
  const completedPageIDs = new Set(input.completedPageIDs ?? []);
  const known = new Set(input.inventory.map((file) => file.path));
  const repository = repositoryMap(input.inventory, input.actorTemplatePath);
  const language = documentationLanguage([
    ...input.sources.map((file) => file.content),
    ...pages.map((page) => page.body),
  ]);
  const emptyWiki = !pages.some((page) => page.state === "active");
  const cachedFiles = createFileCache(input.readFiles);
  const openSourceScope = (seed?: SourceFile[]) =>
    sourceScope({ input, activeSignal, known, cachedFiles }, seed);
  const ask = createAsk({ input, connection, providerOptions, activeSignal, rateLimit, metrics });
  try {
    const plan = await planWikiTopics({
      input,
      repository,
      getPages,
      known,
      completedPageIDs,
      emptyWiki,
      openSourceScope,
      ask,
    });
    return await writeAndPublishTopics(
      {
        input,
        publish,
        repository,
        language,
        known,
        emptyWiki,
        stop,
        activeSignal,
        getPages,
        setPages,
        report,
        openSourceScope,
        ask,
      },
      plan,
    );
  } finally {
    input.signal.removeEventListener("abort", relayAbort);
    report({});
    const totals = metrics.totals();
    console.info(
      `[kabiro] Wiki generation elapsed=${(metrics.elapsedMs() / 1000).toFixed(1)}s modelSteps=${totals.modelSteps} toolRounds=${totals.toolRounds} paused=${(totals.pausedMs / 1000).toFixed(1)}s`,
    );
    await progressWrites;
  }
}
