import type { z } from "zod";
import type { createDatabase } from "#db/client";
import type {
  changeAgentPromptInput,
  changeAgentStartInput,
  newCodingConversationInput,
} from "#domain/agent-execution";
import { requireChangeAccessIn } from "../../platform/access/api";
import { CommandError } from "../../shared/command-error";
import { waitAbortable } from "../../shared/event-stream";
import { createHeartbeatStream } from "../orchestrator/response-stream";
import {
  type ActivityEvent,
  type AgentView,
  type AgentViewPatch,
  diffAgentView,
} from "./contracts";
import type { createAgentController } from "./controller";
import { navigationMessages } from "./message-projection";
import { createActivityWake } from "./opencode-adapter";

type ActivityStreamOptions<T, A, P = AgentViewPatch> = {
  signal: AbortSignal;
  authorize?(): Promise<A>;
  read(auth: A): Promise<T>;
  subscribe(notify: () => void): Promise<() => void>;
  diff?(previous: T, next: T): P | null;
  reconcileMS?: number;
  coalesceMS?: number;
};

async function runActivityLoop<T, A, P>(
  options: ActivityStreamOptions<T, A, P>,
  signal: AbortSignal,
  wake: ReturnType<typeof createActivityWake>,
  queueFrame: (snapshot: T) => void,
  queueHeartbeat: () => void,
  closeStream: (error?: unknown) => void,
) {
  let detach: (() => void) | undefined;
  try {
    const auth = (options.authorize ? await options.authorize() : undefined) as A;
    if (signal.aborted) return;
    detach = await options.subscribe(wake.notify);
    let readNeeded = true;
    while (!signal.aborted) {
      const revision = wake.revision();
      if (readNeeded) {
        const snapshot = await options.read(auth);
        if (signal.aborted) break;
        queueFrame(snapshot);
      } else {
        queueHeartbeat();
      }
      await wake.wait(revision, options.reconcileMS ?? 15_000);
      readNeeded = wake.revision() !== revision;
      if (readNeeded && !signal.aborted) await waitAbortable(signal, options.coalesceMS ?? 100);
    }
  } catch (cause) {
    if (!signal.aborted)
      closeStream(cause instanceof CommandError ? cause : new Error("Build activity disconnected"));
  } finally {
    detach?.();
    wake.dispose();
    closeStream();
  }
}

// The browser observes an admitted Build. Detaching never interrupts or repeats it.
export function agentActivityStream<T, A = void, P = AgentViewPatch>(
  options: ActivityStreamOptions<T, A, P>,
) {
  const controller = new AbortController();
  const signal = AbortSignal.any([options.signal, controller.signal]);
  return createHeartbeatStream<ActivityEvent<T, P>>(signal, {
    heartbeatMs: 0,
    heartbeat: { type: "heartbeat" },
    highWaterMark: 1,
    start(stream) {
      const wake = createActivityWake(signal);
      let latest: T | undefined;
      let hasLatest = false;
      let pendingHeartbeat = false;
      let lastEmitted: T | undefined;
      let lastEncoded = "";
      const nextFrame = (next: T): ActivityEvent<T, P> => {
        if (lastEmitted === undefined) {
          lastEmitted = next;
          lastEncoded = options.diff ? "" : JSON.stringify(next);
          return { type: "snapshot", view: next };
        }
        if (options.diff) {
          const patch = options.diff(lastEmitted, next);
          if (patch === null) return { type: "heartbeat" };
          lastEmitted = next;
          return { type: "patch", patch };
        }
        const encoded = JSON.stringify(next);
        if (encoded === lastEncoded) return { type: "heartbeat" };
        lastEncoded = encoded;
        lastEmitted = next;
        return { type: "snapshot", view: next };
      };
      const flush = () => {
        if (signal.aborted || stream.desiredSize() <= 0) return;
        if (!hasLatest) {
          if (!pendingHeartbeat) return;
          pendingHeartbeat = false;
          stream.emit({ type: "heartbeat" });
          return;
        }
        const next = latest as T;
        latest = undefined;
        hasLatest = false;
        pendingHeartbeat = false;
        stream.emit(nextFrame(next));
      };
      const queueFrame = (snapshot: T) => {
        latest = snapshot;
        hasLatest = true;
        flush();
      };
      const queueHeartbeat = () => {
        if (!hasLatest) pendingHeartbeat = true;
        flush();
      };
      stream.onPull(flush);
      stream.onClose(() => {
        latest = undefined;
        hasLatest = false;
        pendingHeartbeat = false;
        controller.abort();
      });
      void runActivityLoop(options, signal, wake, queueFrame, queueHeartbeat, (error) =>
        stream.close(error),
      );
    },
  });
}

export function createAgentService({
  database,
  controller,
}: {
  database: ReturnType<typeof createDatabase>;
  controller: Pick<
    ReturnType<typeof createAgentController>,
    "get" | "start" | "stop" | "newConversation" | "prompt" | "subscribeActivity"
  >;
}) {
  const project = (value: Awaited<ReturnType<typeof controller.get>>, developer: boolean) =>
    ({ ...value, messages: navigationMessages(value.messages, developer) }) as AgentView;
  const authorize = async (userID: string, changeID: string, requireDeveloper: boolean) => {
    const { access } = await requireChangeAccessIn(database.db, userID, changeID);
    if (requireDeveloper && !access.develop)
      throw new CommandError("forbidden", "Developer access required");
    return access.develop;
  };
  const runProjected = async (
    userID: string,
    changeID: string,
    requireDeveloper: boolean,
    run: (developer: boolean) => Promise<Awaited<ReturnType<typeof controller.get>>>,
  ) => {
    const developer = await authorize(userID, changeID, requireDeveloper);
    return project(await run(developer), developer);
  };
  return {
    get: (userID: string, changeID: string, history = true) =>
      runProjected(userID, changeID, false, (dev) =>
        controller.get(changeID, undefined, history, dev),
      ),
    async activity(
      userID: string,
      changeID: string,
      signal: AbortSignal,
      currentSession: () => Promise<void>,
    ) {
      await currentSession();
      const developer = await authorize(userID, changeID, false);
      return agentActivityStream({
        signal,
        read: async () =>
          project(await controller.get(changeID, undefined, true, developer), developer),
        subscribe: async (notify) => controller.subscribeActivity(changeID, notify),
        diff: diffAgentView,
      });
    },
    start: (userID: string, changeID: string, input: z.output<typeof changeAgentStartInput>) =>
      runProjected(userID, changeID, true, () =>
        controller.start(changeID, userID, input.commandId, input.codingReasoning, input.contextId),
      ),
    stop: (userID: string, changeID: string) =>
      runProjected(userID, changeID, false, () => controller.stop(changeID)),
    async newConversation(
      userID: string,
      changeID: string,
      input: z.output<typeof newCodingConversationInput>,
    ) {
      await requireChangeAccessIn(database.db, userID, changeID);
      return {
        contextId: await controller.newConversation(
          changeID,
          userID,
          input.commandId,
          input.contextId,
        ),
      };
    },
    prompt: (userID: string, changeID: string, input: z.output<typeof changeAgentPromptInput>) =>
      runProjected(userID, changeID, true, () =>
        controller.prompt(changeID, input.text, userID, input.commandId, false, input.contextId),
      ),
  };
}
