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
  async function get(userID: string, changeID: string, history = true) {
    const projectID = await access.requireChange(userID, changeID);
    const [developer, view] = await Promise.all([
      access.canDevelop(userID, projectID),
      controller.get(changeID, undefined, history, true),
    ]);
    return projectView(view, developer);
  }
  async function sendPrompt(
    userID: string,
    changeID: string,
    input: z.output<typeof changeAgentPromptInput>,
    requireDeveloper: boolean,
  ) {
    const projectID = await access.requireChange(userID, changeID);
    if (requireDeveloper) await access.requireDevelopment(userID, projectID);
    const [developer, view] = await Promise.all([
      requireDeveloper ? Promise.resolve(true) : access.canDevelop(userID, projectID),
      controller.prompt(changeID, input.text, userID, input.commandId, false, input.contextId),
    ]);
    return projectView(view, developer);
  }
  return {
    get,
    async activity(
      userID: string,
      changeID: string,
      signal: AbortSignal,
      currentSession: () => Promise<void>,
    ) {
      await currentSession();
      const projectID = await access.requireChange(userID, changeID);
      const developer = await access.canDevelop(userID, projectID);
      return agentActivityStream({
        signal,
        read: async () =>
          projectView(await controller.get(changeID, undefined, true, developer), developer),
        subscribe: async (notify) => controller.subscribeActivity(changeID, notify),
      });
    },
    async start(userID: string, changeID: string, input: z.output<typeof changeAgentStartInput>) {
      const projectID = await access.requireChange(userID, changeID);
      await access.requireDevelopment(userID, projectID);
      return projectView(
        await controller.start(
          changeID,
          userID,
          input.commandId,
          input.codingReasoning,
          input.contextId,
        ),
        true,
      );
    },
    async stop(userID: string, changeID: string) {
      const projectID = await access.requireChange(userID, changeID);
      const [developer, view] = await Promise.all([
        access.canDevelop(userID, projectID),
        controller.stop(changeID),
      ]);
      return projectView(view, developer);
    },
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
