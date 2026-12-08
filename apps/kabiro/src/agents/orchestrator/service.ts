import type { z } from "zod";
import type {
  conversationMessageInput,
  interviewAnswerCommandInput,
  newConversationInput,
} from "#domain/conversation/conversation";
import type { confirmEpicProposalInput } from "#domain/conversation/epic-proposal";
import type { createAccessController } from "../../platform/access/api";
import { CommandError } from "../../shared/command-error";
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
  const withProject = async <T>(userID: string, projectID: string, fn: () => Promise<T>) => {
    await access.requireProject(userID, projectID);
    return fn();
  };
  return {
    get: (userID: string, projectID: string, input: z.output<typeof conversationReadInput>) =>
      withProject(userID, projectID, async () =>
        dto(await controller.get(projectID, input.ticketId, userID, input.contextId, input.space)),
      ),
    newConversation: (
      userID: string,
      projectID: string,
      input: z.output<typeof newConversationInput>,
    ) =>
      withProject(userID, projectID, async () =>
        required(
          await controller.newConversation(
            projectID,
            input.ticketId,
            userID,
            input.commandId,
            input.space,
          ),
        ),
      ),
    message: (
      userID: string,
      projectID: string,
      input: z.output<typeof conversationMessageInput>,
      signal: AbortSignal,
    ) =>
      withProject(userID, projectID, async () =>
        projectResponseStream(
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
        ),
      ),
    observe: (
      userID: string,
      projectID: string,
      input: z.output<typeof conversationObserveInput>,
      signal: AbortSignal,
    ) =>
      withProject(userID, projectID, async () =>
        projectResponseStream(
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
        ),
      ),
    answer: (
      userID: string,
      projectID: string,
      input: z.output<typeof interviewAnswerCommandInput>,
    ) =>
      withProject(userID, projectID, async () =>
        required(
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
        ),
      ),
    confirmEpic: (
      userID: string,
      projectID: string,
      entryID: string,
      input: z.output<typeof confirmEpicProposalInput>,
    ) =>
      withProject(userID, projectID, () =>
        controller.confirmEpic(projectID, entryID, userID, input),
      ),
    stop: (userID: string, projectID: string, input: z.output<typeof conversationStopInput>) =>
      withProject(userID, projectID, async () =>
        required(
          await controller.stop(
            projectID,
            input.turnId,
            input.ticketId,
            input.contextId,
            userID,
            input.space,
          ),
        ),
      ),
  };
}
