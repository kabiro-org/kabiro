import { Agent } from "@mastra/core/agent";
import { z } from "zod";
import {
  type ProjectAgentProgress,
  projectAgentProgressInput,
} from "#domain/conversation/turn-observation";
import {
  createMastraRuntime,
  type KabiroMastraRuntime,
  getKabiroMastraRuntime,
} from "../mastra/runtime-api";
import { ProjectAgentOutputError } from "./structured-output";

export const streamedProjectAnswer = z.object({
  output: z.object({ kind: z.literal("answer"), message: z.string() }),
});

export const PROJECT_ANSWER_STREAM_MAX_CHARS = 12_000;
const FLUSH_INTERVAL_MS = 40;
const AUTHORIZE_INTERVAL_MS = 2_500;

export async function consumeProjectAnswerStream(
  objectStream: AsyncIterable<unknown>,
  options: {
    signal: AbortSignal;
    authorize?: (() => Promise<void>) | undefined;
    onText: (text: string) => Promise<void> | void;
  },
) {
  let previous = "";
  let latest = "";
  let publishedAt = Number.NEGATIVE_INFINITY;
  let authorizedAt = Number.NEGATIVE_INFINITY;
  const publish = async () => {
    if (latest === previous) return;
    options.signal.throwIfAborted();
    if (performance.now() - authorizedAt >= AUTHORIZE_INTERVAL_MS) {
      await options.authorize?.();
      authorizedAt = performance.now();
    }
    await options.onText(latest);
    previous = latest;
    publishedAt = performance.now();
  };
  for await (const partial of objectStream) {
    const snapshot = streamedProjectAnswer.safeParse(partial);
    if (!snapshot.success) continue;
    const text = snapshot.data.output.message;
    if (text.length > PROJECT_ANSWER_STREAM_MAX_CHARS) throw new ProjectAgentOutputError();
    options.signal.throwIfAborted();
    latest = text;
    // First text is immediate. Later snapshots need at most 25 updates per second,
    // not one database authorization and full Markdown render for every token.
    if (performance.now() - publishedAt >= FLUSH_INTERVAL_MS) await publish();
  }
  await publish();
}

export type ProjectStreamRuntime = ReturnType<typeof createProjectStreamRuntime>;

/**
 * Project Agent resumable stream facade backed by Kabiro's shared Mastra runtime.
 */
export function createProjectStreamRuntime(options?: {
  cleanupTimeoutMs?: number;
  runtime?: KabiroMastraRuntime;
}) {
  const ownsRuntime = Boolean(options?.cleanupTimeoutMs !== undefined && !options?.runtime);
  const runtime =
    options?.runtime ??
    (ownsRuntime
      ? createMastraRuntime({
          connectionString: null,
          ...(options?.cleanupTimeoutMs !== undefined
            ? { cleanupTimeoutMs: options.cleanupTimeoutMs }
            : {}),
        })
      : getKabiroMastraRuntime());
  const durable = runtime.durableStream;
  const observerAgent = new Agent({
    id: "kabiro-project-agent",
    name: "Kabiro Project Agent",
    instructions: "",
    model: "openai/gpt-4o-mini",
    durable,
  });
  const mastra = runtime.createHost({ agents: { project: observerAgent } });

  const progressTopic = (runId: string) => `project-turn-progress:${runId}`;

  return {
    runtime,
    durable,
    async publishProgress(runId: string, progress: ProjectAgentProgress) {
      await runtime.pubsub.publish(progressTopic(runId), {
        type: "project-turn-progress",
        runId,
        data: progress,
      });
    },
    async subscribeProgress(runId: string, onProgress: (progress: ProjectAgentProgress) => void) {
      const topic = progressTopic(runId);
      const handler = async (event: { data?: unknown }) => {
        const parsed = projectAgentProgressInput.safeParse(event.data);
        if (parsed.success) onProgress(parsed.data);
      };
      await runtime.pubsub.subscribe(topic, handler);
      return async () => {
        await runtime.pubsub.unsubscribe(topic, handler).catch(() => {});
      };
    },
    async observeAnswerText(
      runId: string,
      input: {
        signal: AbortSignal;
        authorize?: (() => Promise<void>) | undefined;
        onText: (text: string) => Promise<void> | void;
      },
    ) {
      if (input.signal.aborted) return;
      const observed = await mastra.getAgent("project").observe(runId);
      const detach = () => observed.detach();
      input.signal.addEventListener("abort", detach, { once: true });
      if (input.signal.aborted) {
        detach();
        return;
      }
      try {
        await consumeProjectAnswerStream(observed.output.objectStream, input);
      } finally {
        input.signal.removeEventListener("abort", detach);
        detach();
      }
    },
    async shutdown() {
      if (ownsRuntime) await runtime.shutdown();
    },
  };
}
