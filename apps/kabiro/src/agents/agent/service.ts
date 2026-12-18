import type { z } from "zod";
import type {
  changeAgentPromptInput,
  changeAgentStartInput,
  newCodingConversationInput,
} from "#domain/agent-execution";
import type { createAccessController } from "../../platform/access/api";
import { CommandError } from "../../shared/command-error";
import { createManagedEventStream, waitAbortable } from "../../shared/event-stream";
import type { ActivityEvent, AgentView } from "./contracts";
import type { createAgentController } from "./controller";
import { navigationMessages } from "./message-projection";
import { createActivityWake } from "./opencode-adapter";

// The browser observes an admitted Build. Detaching never interrupts or repeats
// it. Full replacement snapshots also reconcile gaps in OpenCode's live-only SSE.
export function agentActivityStream<T, A = void>(options: {
  signal: AbortSignal;
  authorize?(): Promise<A>;
  read(auth: A): Promise<T>;
  subscribe(notify: () => void): Promise<() => void>;
  reconcileMS?: number;
  coalesceMS?: number;
}) {
  const controller = new AbortController();
  const signal = AbortSignal.any([options.signal, controller.signal]);
  return createManagedEventStream<ActivityEvent<T>>(
    signal,
    (stream) => {
      const wake = createActivityWake(signal);
      let pending: ActivityEvent<T> | undefined;
      let previous = "";
      let detach: (() => void) | undefined;

      const flush = () => {
        if (!pending || signal.aborted || stream.desiredSize() <= 0) return;
        const frame = pending;
        pending = undefined;
        stream.enqueue(frame);
      };
      const emitSnapshot = async (auth: A) => {
        const snapshot = await options.read(auth);
        if (signal.aborted) return false;
        const encoded = JSON.stringify({ type: "snapshot", view: snapshot });
        if (encoded !== previous) {
          previous = encoded;
          pending = { type: "snapshot", view: snapshot };
        } else if (!pending) {
          pending = { type: "heartbeat" };
        }
        flush();
        return true;
      };
      const streamFrames = async (auth: A) => {
        while (!signal.aborted) {
          const revision = wake.revision();
          if (!(await emitSnapshot(auth))) break;
          await wake.wait(revision, options.reconcileMS ?? 15_000);
          if (!signal.aborted) await waitAbortable(signal, options.coalesceMS ?? 100);
        }
      };
      const pump = async () => {
        try {
          const auth = (options.authorize ? await options.authorize() : undefined) as A;
          if (signal.aborted) return;
          detach = await options.subscribe(wake.notify);
          await streamFrames(auth);
        } catch (cause) {
          if (!signal.aborted) {
            stream.close(
              cause instanceof CommandError ? cause : new Error("Build activity disconnected"),
            );
          }
        } finally {
          detach?.();
          wake.dispose();
          stream.close();
        }
      };
      stream.onPull(flush);
      stream.onClose(() => {
        pending = undefined;
        controller.abort();
      });
      void pump();
    },
    1,
  );
}

export function createAgentService(options: {
  access: Pick<
    ReturnType<typeof createAccessController>,
    "requireChange" | "canDevelop" | "requireDevelopment"
  >;
  controller: Pick<
    ReturnType<typeof createAgentController>,
    "get" | "start" | "stop" | "newConversation" | "prompt" | "subscribeActivity"
  >;
}) {
  const { access, controller } = options;
  function projectView(
    value: Awaited<ReturnType<typeof controller.get>>,
    developer: boolean,
  ): AgentView {
    return {
      ...value,
      messages: navigationMessages(value.messages, developer),
    } as AgentView;
  }
  async function authorizeChange(userID: string, changeID: string, requireDeveloper: boolean) {
    const projectID = await access.requireChange(userID, changeID);
    if (requireDeveloper) {
      await access.requireDevelopment(userID, projectID);
      return true;
    }
    return access.canDevelop(userID, projectID);
  }
  async function runProjected(
    userID: string,
    changeID: string,
    requireDeveloper: boolean,
    run: (developer: boolean) => Promise<Awaited<ReturnType<typeof controller.get>>>,
  ) {
    const developer = await authorizeChange(userID, changeID, requireDeveloper);
    return projectView(await run(developer), developer);
  }
  const sendPrompt = (
    userID: string,
    changeID: string,
    input: z.output<typeof changeAgentPromptInput>,
    requireDeveloper: boolean,
  ) =>
    runProjected(userID, changeID, requireDeveloper, () =>
      controller.prompt(changeID, input.text, userID, input.commandId, false, input.contextId),
    );
  return {
    get: (userID: string, changeID: string, history = true) =>
      runProjected(userID, changeID, false, (developer) =>
        controller.get(changeID, undefined, history, developer),
      ),
    async activity(
      userID: string,
      changeID: string,
      signal: AbortSignal,
      currentSession: () => Promise<void>,
    ) {
      await currentSession();
      const developer = await authorizeChange(userID, changeID, false);
      return agentActivityStream({
        signal,
        read: async () =>
          projectView(await controller.get(changeID, undefined, true, developer), developer),
        subscribe: async (notify) => controller.subscribeActivity(changeID, notify),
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
      await access.requireChange(userID, changeID);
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
      sendPrompt(userID, changeID, input, true),
    requestChanges: (
      userID: string,
      changeID: string,
      input: z.output<typeof changeAgentPromptInput>,
    ) => sendPrompt(userID, changeID, input, false),
  };
}
