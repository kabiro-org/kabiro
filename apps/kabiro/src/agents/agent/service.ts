import type { z } from "zod";
import type { changeAgentPromptInput, changeAgentStartInput } from "#domain/agent-execution";
import type { createAccessController } from "../../platform/access/api";
import { agentActivityStream } from "./activity-stream";
import type { newCodingConversationInput } from "#domain/agent-execution";
import type { AgentView } from "./contracts";
import type { createAgentController } from "./controller";
import { navigationMessages } from "./message-projection";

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
