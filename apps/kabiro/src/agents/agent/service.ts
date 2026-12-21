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

async function pumpActivity<T, A>(
  options: ActivityStreamOptions<T, A>,
  signal: AbortSignal,
  wake: ReturnType<typeof createActivityWake>,
  onSnapshot: (s: T) => void,
  onHeartbeat: () => void,
  close: (error?: unknown) => void,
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
        onSnapshot(snapshot);
      } else {
        onHeartbeat();
      }
      await wake.wait(revision, options.reconcileMS ?? 15_000);
      readNeeded = wake.revision() !== revision;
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
      let [latest, hasLatest, pendingHeartbeat, lastEncoded]: [
        T | undefined,
        boolean,
        boolean,
        string | undefined,
      ] = [undefined, false, false, undefined];
      const flush = () => {
        if (signal.aborted || stream.desiredSize() <= 0) return;
        if (!hasLatest) {
          if (!pendingHeartbeat) return;
          pendingHeartbeat = false;
          stream.emit({ type: "heartbeat" });
          return;
        }
        const next = latest as T;
        [latest, hasLatest, pendingHeartbeat] = [undefined, false, false];
        const encoded = JSON.stringify(next);
        if (encoded === lastEncoded) {
          stream.emit({ type: "heartbeat" });
          return;
        }
        lastEncoded = encoded;
        stream.emit({ type: "snapshot", view: next });
      };
      stream.onPull(flush);
      stream.onClose(() => {
        [latest, hasLatest, pendingHeartbeat] = [undefined, false, false];
        controller.abort();
      });
      void pumpActivity(
        options,
        signal,
        wake,
        (snapshot) => {
          [latest, hasLatest] = [snapshot, true];
          flush();
        },
        () => {
          if (!hasLatest) pendingHeartbeat = true;
          flush();
        },
        (error) => stream.close(error),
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
      });
    },
    start: (userID: string, changeID: string, input: z.output<typeof changeAgentStartInput>) =>
      runProjected(userID, changeID, true, () =>
        controller.start(changeID, userID, input.commandId, input.codingReasoning),
      ),
    stop: (userID: string, changeID: string) =>
      runProjected(userID, changeID, false, () => controller.stop(changeID)),
    prompt: (userID: string, changeID: string, input: z.output<typeof changeAgentPromptInput>) =>
      runProjected(userID, changeID, true, () =>
        controller.prompt(changeID, input.text, userID, input.commandId, false),
      ),
  };
}
