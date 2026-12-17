import type { z } from "zod";
import type {
  confirmEpicProposalInput,
  conversationMessageInput,
  interviewAnswerCommandInput,
  newConversationInput,
} from "#domain/conversation";
import type { createAccessController } from "../../platform/access/api";
import { CommandError } from "../../shared/command-error";
import type {
  conversationObserveInput,
  conversationReadInput,
  conversationStopInput,
} from "./commands";
import type { ConversationView } from "./contracts";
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
  const date = (value: unknown) => (value instanceof Date ? value.toISOString() : String(value));
  function dto(value: Awaited<ReturnType<typeof controller.get>>): ConversationView | null {
    if (!value) return null;
    return {
      ...value,
      version: Number(value.version),
      ticketId: value.ticketId ?? undefined,
      contextId: value.contextId ?? null,
      activeCodingContextId: value.activeCodingContextId ?? null,
      isActiveCoding: value.isActiveCoding ?? true,
      codingHistory: (value.codingHistory ?? null) as ConversationView["codingHistory"],
      contexts: value.contexts.map((context) => ({
        ...context,
        ordinal: Number(context.ordinal),
        createdAt: date(context["createdAt"]),
      })),
      entries: value.entries.map((entry) => ({
        ...entry,
        ordinal: Number(entry.ordinal),
        inReplyToEntryId: entry.inReplyToEntryId ?? undefined,
        requirementRevisionId: entry.requirementRevisionId ?? undefined,
        createdAt: date(entry["createdAt"]),
      })),
    };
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
    get: async (userID: string, projectID: string, input: z.output<typeof conversationReadInput>) =>
      dto(await controller.get(projectID, input.ticketId, userID, input.contextId, input.space)),
    newConversation: async (
      userID: string,
      projectID: string,
      input: z.output<typeof newConversationInput>,
    ) =>
      required(
        await controller.newConversation(
          projectID,
          input.ticketId,
          userID,
          input.commandId,
          input.space,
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
                input.locale,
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
    answer: async (
      userID: string,
      projectID: string,
      input: z.output<typeof interviewAnswerCommandInput>,
    ) =>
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
          input.locale,
        ),
      ),
    confirmEpic: (
      userID: string,
      projectID: string,
      entryID: string,
      input: z.output<typeof confirmEpicProposalInput>,
    ) => controller.confirmEpic(projectID, entryID, userID, input),
    stop: async (
      userID: string,
      projectID: string,
      input: z.output<typeof conversationStopInput>,
    ) =>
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
  };
}
