import type { z } from "zod";
import type { createDatabase } from "#db/client";
import type {
  confirmEpicProposalInput,
  conversationMessageInput,
  interviewAnswerCommandInput,
  newConversationInput,
} from "#domain/conversation";
import { projectAuthorityIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";
import type {
  ConversationView,
  conversationObserveInput,
  conversationReadInput,
} from "./contracts";
import type { createProjectAgentController, ProjectResponseObserver } from "./controller";
import { projectResponseStream } from "./response-stream";

export function createConversationService(options: {
  database?: ReturnType<typeof createDatabase>;
  requireProject?: (userId: string, projectId: string) => Promise<unknown>;
  controller: Pick<
    ReturnType<typeof createProjectAgentController>,
    "get" | "newConversation" | "message" | "observe" | "stop" | "answer" | "confirmEpic"
  >;
}) {
  const { database, controller } = options;
  const required = (value: ConversationView | null): ConversationView => {
    if (!value)
      throw new CommandError(
        "unavailable",
        "Conversation response is unconfirmed. Refresh its saved history before retrying.",
      );
    return value;
  };
  const stream = async (
    userId: string,
    projectId: string,
    signal: AbortSignal,
    run: (observer: ProjectResponseObserver) => Promise<ConversationView | null>,
  ) => {
    if (options.requireProject) await options.requireProject(userId, projectId);
    else if (database) await projectAuthorityIn(database.db, userId, projectId);
    else throw new Error("Conversation service requires a database");
    return projectResponseStream(async (observer) => required(await run(observer)), signal);
  };

  return {
    get: (userId: string, projectId: string, input: z.output<typeof conversationReadInput>) =>
      controller.get(projectId, input.ticketId, userId, input.contextId, input.space),
    newConversation: async (
      userId: string,
      projectId: string,
      input: z.output<typeof newConversationInput>,
    ) =>
      required(
        await controller.newConversation(
          projectId,
          input.ticketId,
          userId,
          input.commandId,
          input.space,
        ),
      ),
    message: (
      userId: string,
      projectId: string,
      input: z.output<typeof conversationMessageInput>,
      signal: AbortSignal,
    ) =>
      stream(userId, projectId, signal, (observer) =>
        controller.message({ ...input, projectId, userId, observer }),
      ),
    observe: (
      userId: string,
      projectId: string,
      input: z.output<typeof conversationObserveInput>,
      signal: AbortSignal,
    ) =>
      stream(userId, projectId, signal, (observer) =>
        controller.observe({ ...input, projectId, userId, observer, signal }),
      ),
    answer: async (
      userId: string,
      projectId: string,
      input: z.output<typeof interviewAnswerCommandInput>,
    ) => required(await controller.answer({ ...input, projectId, userId })),
    confirmEpic: (
      userId: string,
      projectId: string,
      entryId: string,
      input: z.output<typeof confirmEpicProposalInput>,
    ) => controller.confirmEpic(projectId, entryId, userId, input),
    stop: async (
      userId: string,
      projectId: string,
      input: z.output<typeof conversationObserveInput>,
    ) => required(await controller.stop({ ...input, projectId, userId })),
  };
}
