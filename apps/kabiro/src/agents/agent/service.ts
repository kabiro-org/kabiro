import type { z } from "zod";
import type {
  changeAgentPromptInput,
  changeAgentStartInput,
  changeAgentStopConfirmationInput,
} from "#domain/conversation/agent-turn";
import type { createAccessController } from "../../platform/access/api";
import { agentActivityStream } from "./activity-stream";
import type { newCodingConversationInput } from "./commands";
import { agentViewSchema } from "./contracts";
import type { createAgentController } from "./controller";
import { navigationMessages } from "./message-projection";

type ActivityAuthorization = { projectID: string; developer: boolean };

export function createAgentService(options: {
  access: Pick<
    ReturnType<typeof createAccessController>,
    "requireChange" | "canDevelop" | "requireDevelopment"
  >;
  controller: Pick<
    ReturnType<typeof createAgentController>,
    "get" | "start" | "stop" | "recheckStop" | "newConversation" | "prompt" | "subscribeActivity"
  >;
}) {
  const { access, controller } = options;
  async function navigation(
    userID: string,
    projectID: string,
    value: Awaited<ReturnType<typeof controller.get>>,
    developer?: boolean,
  ) {
    const canDevelop = developer ?? (await access.canDevelop(userID, projectID));
    return agentViewSchema.parse({
      ...value,
      messages: navigationMessages(value.messages, canDevelop),
    });
  }
  async function get(userID: string, changeID: string, history = true) {
    const projectID = await access.requireChange(userID, changeID);
    return navigation(userID, projectID, await controller.get(changeID, undefined, history, true));
  }
  async function sendPrompt(
    userID: string,
    changeID: string,
    input: z.output<typeof changeAgentPromptInput>,
    requireDeveloper: boolean,
  ) {
    const projectID = await access.requireChange(userID, changeID);
    if (requireDeveloper) await access.requireDevelopment(userID, projectID);
    return navigation(
      userID,
      projectID,
      await controller.prompt(
        changeID,
        input.text,
        userID,
        input.commandId,
        false,
        input.contextId,
      ),
    );
  }
  return {
    get,
    async activity(
      userID: string,
      changeID: string,
      signal: AbortSignal,
      currentSession: () => Promise<void>,
    ) {
      const verifyAccess = async () => {
        await currentSession();
        return access.requireChange(userID, changeID);
      };
      const authorize = async (): Promise<ActivityAuthorization> => {
        const projectID = await verifyAccess();
        const developer = await access.canDevelop(userID, projectID);
        return { projectID, developer };
      };
      let initialAuth: ActivityAuthorization | undefined = await authorize();
      return agentActivityStream({
        signal,
        authorize: async () => {
          if (initialAuth) {
            const verified = initialAuth;
            initialAuth = undefined;
            return verified;
          }
          return authorize();
        },
        reauthorize: async () => {
          await verifyAccess();
        },
        read: async ({ projectID, developer }) =>
          navigation(
            userID,
            projectID,
            await controller.get(changeID, undefined, true, true),
            developer,
          ),
        subscribe: async (notify) => controller.subscribeActivity(changeID, notify),
      });
    },
    async start(userID: string, changeID: string, input: z.output<typeof changeAgentStartInput>) {
      const projectID = await access.requireChange(userID, changeID);
      await access.requireDevelopment(userID, projectID);
      return navigation(
        userID,
        projectID,
        await controller.start(
          changeID,
          userID,
          input.commandId,
          input.codingReasoning,
          input.contextId,
        ),
      );
    },
    async stop(userID: string, changeID: string) {
      const projectID = await access.requireChange(userID, changeID);
      return navigation(userID, projectID, await controller.stop(changeID));
    },
    async checkStop(
      userID: string,
      changeID: string,
      input: z.output<typeof changeAgentStopConfirmationInput>,
    ) {
      const projectID = await access.requireChange(userID, changeID);
      return navigation(userID, projectID, await controller.recheckStop(changeID, input.stopId));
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
