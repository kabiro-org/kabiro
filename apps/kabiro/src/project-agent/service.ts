import type { z } from "zod";
import type {
  conversationMessageInput,
  interviewAnswerCommandInput,
  newConversationInput,
} from "#domain/conversation/conversation";
import type { confirmEpicProposalInput } from "#domain/conversation/epic-proposal";
import type { createAccessController } from "../access/api";
import { CommandError } from "../command-error";
import type {
  conversationObserveInput,
  conversationReadInput,
  conversationStopInput,
} from "./commands";
import { conversationViewSchema } from "./contracts";
import type { createProjectAgentController } from "./controller";
import { projectResponseStream } from "./response-stream";

export function createConversationService(options: {
  access: Pick<ReturnType<typeof createAccessController>, "requireProject">;
  controller: Pick<
    ReturnType<typeof createProjectAgentController>,
    "get" | "newConversation" | "message" | "observe" | "stop" | "answer" | "confirmEpic"
  >;
}) {
  const { access, controller } = options;
  const date = (value: unknown) => (value instanceof Date ? value.toISOString() : value);
  function dto(value: Awaited<ReturnType<typeof controller.get>>) {
    if (!value) return null;
    return conversationViewSchema.parse({
      ...value,
      contexts: value.contexts.map((context) => ({
        ...context,
        createdAt: date(context["createdAt"]),
      })),
      entries: value.entries.map((entry) => ({ ...entry, createdAt: date(entry["createdAt"]) })),
    });
  }
  function required(value: Awaited<ReturnType<typeof controller.get>>) {
    const result = dto(value);
    if (!result)
      throw new CommandError(
        "unavailable",
        "Conversation response is unconfirmed. Refresh its saved history before retrying.",
      );
    return result;
  }
  return {
    async get(userID: string, projectID: string, input: z.output<typeof conversationReadInput>) {
      await access.requireProject(userID, projectID);
      return dto(
        await controller.get(projectID, input.ticketId, userID, input.contextId, input.space),
      );
    },
    async newConversation(
      userID: string,
      projectID: string,
      input: z.output<typeof newConversationInput>,
    ) {
      await access.requireProject(userID, projectID);
      return required(
        await controller.newConversation(
          projectID,
          input.ticketId,
          userID,
          input.commandId,
          input.space,
        ),
      );
    },
    async message(
      userID: string,
      projectID: string,
      input: z.output<typeof conversationMessageInput>,
      signal: AbortSignal,
    ) {
      await access.requireProject(userID, projectID);
      return projectResponseStream(
        async (observer) =>
          required(
            await controller.message(
              projectID,
              input.ticketId,
              input.text,
              userID,
              input.commandId,
              input.intent,
              observer,
              input.contextId,
              input.space,
              input.studioFocus,
            ),
          ),
        signal,
      );
    },
    async observe(
      userID: string,
      projectID: string,
      input: z.output<typeof conversationObserveInput>,
      signal: AbortSignal,
    ) {
      await access.requireProject(userID, projectID);
      return projectResponseStream(
        async (observer) =>
          required(
            await controller.observe(
              projectID,
              input.turnId,
              input.ticketId,
              input.contextId,
              userID,
              observer,
              signal,
              input.space,
            ),
          ),
        signal,
      );
    },
    async answer(
      userID: string,
      projectID: string,
      input: z.output<typeof interviewAnswerCommandInput>,
    ) {
      await access.requireProject(userID, projectID);
      return required(
        await controller.answer(
          projectID,
          input.ticketId,
          input.questionEntryId,
          input.answer,
          userID,
          input.commandId,
          input.contextId,
          input.space,
        ),
      );
    },
    async confirmEpic(
      userID: string,
      projectID: string,
      entryID: string,
      input: z.output<typeof confirmEpicProposalInput>,
    ) {
      await access.requireProject(userID, projectID);
      return controller.confirmEpic(projectID, entryID, userID, input);
    },
    async stop(userID: string, projectID: string, input: z.output<typeof conversationStopInput>) {
      await access.requireProject(userID, projectID);
      return required(
        await controller.stop(
          projectID,
          input.turnId,
          input.ticketId,
          input.contextId,
          userID,
          input.space,
        ),
      );
    },
  };
}
