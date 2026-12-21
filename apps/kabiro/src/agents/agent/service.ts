import type { z } from "zod";
import type { createDatabase } from "#db/client";
import type { changeAgentPromptInput, changeAgentStartInput } from "#domain/agent-execution";
import { requireChangeAccessIn } from "../../platform/access/authority";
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

async function runActivityPump<T, A, P>(
  options: ActivityStreamOptions<T, A, P>,
  signal: AbortSignal,
  wake: ReturnType<typeof createActivityWake>,
  onTick: (snapshot: T | null) => void,
  close: (error?: unknown) => void,
) {
  let detach: (() => void) | undefined;
  try {
    const auth = (options.authorize ? await options.authorize() : undefined) as A;
    if (signal.aborted) return;
    detach = await options.subscribe(wake.notify);
    for (let readNeeded = true; !signal.aborted; ) {
      const rev = wake.revision();
      const snapshot = readNeeded ? await options.read(auth) : null;
      if (signal.aborted) break;
      onTick(snapshot);
      await wake.wait(rev, options.reconcileMS ?? 15_000);
      readNeeded = wake.revision() !== rev;
      if (readNeeded && !signal.aborted) await waitAbortable(signal, options.coalesceMS ?? 100);
    }
  } catch (cause) {
    if (!signal.aborted)
      close(cause instanceof CommandError ? cause : new Error("Build activity disconnected"));
  } finally {
    detach?.();
    wake.dispose();
    close();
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
      let [latest, hasLatest, pendingHb, lastEncoded, lastView]: [
        T | undefined,
        boolean,
        boolean,
        string | undefined,
        T | undefined,
      ] = [undefined, false, false, undefined, undefined];
      const flush = () => {
        if (signal.aborted || stream.desiredSize() <= 0) return;
        if (!hasLatest) {
          if (!pendingHb) return;
          pendingHb = false;
          return stream.emit({ type: "heartbeat" });
        }
        const next = latest as T;
        [latest, hasLatest, pendingHb] = [undefined, false, false];
        if (options.diff && lastView !== undefined) {
          const patch = options.diff(lastView, next);
          if (patch === null) return stream.emit({ type: "heartbeat" });
          lastView = next;
          return stream.emit({ type: "patch", patch });
        }
        const encoded = JSON.stringify(next);
        if (encoded === lastEncoded) return stream.emit({ type: "heartbeat" });
        lastEncoded = encoded;
        lastView = next;
        stream.emit({ type: "snapshot", view: next });
      };
      stream.onPull(flush);
      stream.onClose(() => {
        [latest, hasLatest, pendingHb, lastView] = [undefined, false, false, undefined];
        controller.abort();
      });
      void runActivityPump(
        options,
        signal,
        wake,
        (snapshot) => {
          if (snapshot !== null) [latest, hasLatest] = [snapshot, true];
          else if (!hasLatest) pendingHb = true;
          flush();
        },
        (err) => stream.close(err),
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
    "get" | "start" | "stop" | "prompt" | "subscribeActivity"
  >;
}) {
  const auth = async (userID: string, changeID: string, requireDev = false) => {
    const { access } = await requireChangeAccessIn(database.db, userID, changeID);
    if (requireDev && !access.develop)
      throw new CommandError("forbidden", "Developer access required");
    return access.develop;
  };
  const run = async (
    userID: string,
    changeID: string,
    requireDev: boolean,
    fn: (dev: boolean) => Promise<Awaited<ReturnType<typeof controller.get>>>,
  ): Promise<AgentView> => (await fn(await auth(userID, changeID, requireDev))) as AgentView;
  return {
    get: (userID: string, changeID: string, history = true) =>
      run(userID, changeID, false, (d) => controller.get(changeID, undefined, history, d)),
    async activity(
      userID: string,
      changeID: string,
      signal: AbortSignal,
      currentSession: () => Promise<void>,
    ) {
      await currentSession();
      const dev = await auth(userID, changeID);
      return agentActivityStream({
        signal,
        read: async () => (await controller.get(changeID, undefined, true, dev)) as AgentView,
        subscribe: async (notify) => controller.subscribeActivity(changeID, notify),
        diff: diffAgentView,
      });
    },
    start: (userID: string, changeID: string, input: z.output<typeof changeAgentStartInput>) =>
      run(userID, changeID, true, () => controller.start(changeID, userID, input.codingReasoning)),
    stop: (userID: string, changeID: string) =>
      run(userID, changeID, false, (d) => controller.stop(changeID, d)),
    prompt: (userID: string, changeID: string, input: z.output<typeof changeAgentPromptInput>) =>
      run(userID, changeID, true, () =>
        controller.prompt(changeID, input.text, userID, input.commandId, false),
      ),
  };
}
