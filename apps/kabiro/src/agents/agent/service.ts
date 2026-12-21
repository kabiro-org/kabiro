import type { z } from "zod";
import type { createDatabase } from "#db/client";
import type { changeAgentPromptInput, changeAgentStartInput } from "#domain/agent-execution";
import { requireChangeAccessIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";
import { waitAbortable } from "../../shared/event-stream";
import { createHeartbeatStream } from "../orchestrator/response-stream";
import type { ActivityEvent, AgentView } from "./contracts";
import type { createAgentController } from "./controller";
import { navigationMessages } from "./message-projection";
import { createActivityWake } from "./opencode-adapter";

type ActivityStreamOptions<T, A> = {
  signal: AbortSignal;
  authorize?(): Promise<A>;
  read(auth: A): Promise<T>;
  subscribe(notify: () => void): Promise<() => void>;
  reconcileMS?: number;
  coalesceMS?: number;
};

async function runActivityPump<T, A>(
  options: ActivityStreamOptions<T, A>,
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
export function agentActivityStream<T, A = void>(options: ActivityStreamOptions<T, A>) {
  const controller = new AbortController();
  const signal = AbortSignal.any([options.signal, controller.signal]);
  return createHeartbeatStream<ActivityEvent<T>>(signal, {
    heartbeatMs: 0,
    heartbeat: { type: "heartbeat" },
    highWaterMark: 1,
    start(stream) {
      const wake = createActivityWake(signal);
      let [latest, hasLatest, pendingHb, lastEncoded]: [
        T | undefined,
        boolean,
        boolean,
        string | undefined,
      ] = [undefined, false, false, undefined];
      const flush = () => {
        if (signal.aborted || stream.desiredSize() <= 0) return;
        if (!hasLatest) {
          if (!pendingHb) return;
          pendingHb = false;
          return stream.emit({ type: "heartbeat" });
        }
        const next = latest as T;
        [latest, hasLatest, pendingHb] = [undefined, false, false];
        const encoded = JSON.stringify(next);
        if (encoded === lastEncoded) return stream.emit({ type: "heartbeat" });
        lastEncoded = encoded;
        stream.emit({ type: "snapshot", view: next });
      };
      stream.onPull(flush);
      stream.onClose(() => {
        [latest, hasLatest, pendingHb] = [undefined, false, false];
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
  const project = (v: Awaited<ReturnType<typeof controller.get>>, dev: boolean) =>
    ({ ...v, messages: navigationMessages(v.messages, dev) }) as AgentView;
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
  ) => {
    const dev = await auth(userID, changeID, requireDev);
    return project(await fn(dev), dev);
  };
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
        read: async () => project(await controller.get(changeID, undefined, true, dev), dev),
        subscribe: async (notify) => controller.subscribeActivity(changeID, notify),
      });
    },
    start: (userID: string, changeID: string, input: z.output<typeof changeAgentStartInput>) =>
      run(userID, changeID, true, () =>
        controller.start(changeID, userID, input.commandId, input.codingReasoning),
      ),
    stop: (userID: string, changeID: string) =>
      run(userID, changeID, false, () => controller.stop(changeID)),
    prompt: (userID: string, changeID: string, input: z.output<typeof changeAgentPromptInput>) =>
      run(userID, changeID, true, () =>
        controller.prompt(changeID, input.text, userID, input.commandId, false),
      ),
  };
}
