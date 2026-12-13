import { z } from "zod";
import { type ProjectAgentProgress, projectAgentProgressInput } from "#domain/conversation";
import {
  createMastraRuntime,
  getKabiroMastraRuntime,
  type KabiroMastraRuntime,
} from "../mastra/api";
import { ProjectAgentOutputError } from "./structured-output";

const streamedProjectAnswer = z.object({
  output: z.object({ kind: z.literal("answer"), message: z.string() }),
});

const PROJECT_ANSWER_STREAM_MAX_CHARS = 12_000;
const FLUSH_INTERVAL_MS = 40;
const AUTHORIZE_INTERVAL_MS = 2_500;
const DEFAULT_CLEANUP_TIMEOUT_MS = 30_000;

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

type RunStreamState = {
  opened: boolean;
  done: boolean;
  latestText: string | undefined;
  waiters: Set<() => void>;
  timer: ReturnType<typeof setTimeout> | undefined;
};

function notifyWaiters(entry: RunStreamState) {
  const pending = [...entry.waiters];
  entry.waiters.clear();
  for (const wake of pending) wake();
}

function waitForRunUpdate(entry: RunStreamState, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      entry.waiters.delete(done);
      signal.removeEventListener("abort", done);
      resolve();
    };
    entry.waiters.add(done);
    signal.addEventListener("abort", done, { once: true });
  });
}

export type ProjectStreamRuntime = ReturnType<typeof createProjectStreamRuntime>;

/**
 * In-process subscriber and event buffer per `runId` for Project Agent answer
 * streaming, late-observer replay, and progress fan-out.
 */
export function createProjectStreamRuntime(options?: {
  cleanupTimeoutMs?: number;
  runtime?: KabiroMastraRuntime;
}) {
  const cleanupTimeoutMs = options?.cleanupTimeoutMs ?? DEFAULT_CLEANUP_TIMEOUT_MS;
  const ownsRuntime = Boolean(options?.cleanupTimeoutMs !== undefined && !options?.runtime);
  const runtime =
    options?.runtime ?? (ownsRuntime ? createMastraRuntime() : getKabiroMastraRuntime());
  const runs = new Map<string, RunStreamState>();
  const progressListeners = new Map<string, Set<(progress: ProjectAgentProgress) => void>>();

  const getOrCreateRun = (runId: string): RunStreamState => {
    let entry = runs.get(runId);
    if (!entry) {
      entry = {
        opened: false,
        done: false,
        latestText: undefined,
        waiters: new Set(),
        timer: undefined,
      };
      runs.set(runId, entry);
    }
    return entry;
  };

  return {
    runtime,
    openRun(runId: string) {
      const entry = getOrCreateRun(runId);
      if (entry.timer) {
        clearTimeout(entry.timer);
        entry.timer = undefined;
      }
      entry.opened = true;
      entry.done = false;
      return {
        pushText(text: string) {
          if (entry.done || entry.latestText === text) return;
          entry.latestText = text;
          notifyWaiters(entry);
        },
        finish() {
          if (entry.done) return;
          entry.done = true;
          notifyWaiters(entry);
          entry.timer = setTimeout(() => {
            if (runs.get(runId) === entry) runs.delete(runId);
          }, cleanupTimeoutMs);
          entry.timer.unref();
        },
      };
    },
    async publishProgress(runId: string, progress: ProjectAgentProgress) {
      const parsed = projectAgentProgressInput.safeParse(progress);
      if (!parsed.success) return;
      const listeners = progressListeners.get(runId);
      if (!listeners) return;
      for (const listener of [...listeners]) listener(parsed.data);
    },
    async subscribeProgress(runId: string, onProgress: (progress: ProjectAgentProgress) => void) {
      let listeners = progressListeners.get(runId);
      if (!listeners) {
        listeners = new Set();
        progressListeners.set(runId, listeners);
      }
      listeners.add(onProgress);
      return async () => {
        listeners.delete(onProgress);
        if (listeners.size === 0) progressListeners.delete(runId);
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
      const entry = getOrCreateRun(runId);
      let delivered: string | undefined;
      let authorizedAt = Number.NEGATIVE_INFINITY;
      try {
        while (!input.signal.aborted) {
          if (entry.latestText !== undefined && entry.latestText !== delivered) {
            const text = entry.latestText;
            if (performance.now() - authorizedAt >= AUTHORIZE_INTERVAL_MS) {
              await input.authorize?.();
              authorizedAt = performance.now();
            }
            if (input.signal.aborted) return;
            await input.onText(text);
            delivered = text;
            continue;
          }
          if (entry.done) return;
          await waitForRunUpdate(entry, input.signal);
        }
      } finally {
        if (!entry.opened && !entry.done && entry.waiters.size === 0 && runs.get(runId) === entry) {
          runs.delete(runId);
        }
      }
    },
    async shutdown() {
      for (const entry of runs.values()) {
        if (entry.timer) clearTimeout(entry.timer);
        entry.done = true;
        notifyWaiters(entry);
      }
      runs.clear();
      progressListeners.clear();
      if (ownsRuntime) await runtime.shutdown();
    },
  };
}
