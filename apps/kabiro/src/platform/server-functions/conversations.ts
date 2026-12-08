import { createServerFn } from "@tanstack/solid-start";
import { z } from "zod";
import {
  conversationMessageInput,
  interviewAnswerCommandInput,
} from "#domain/conversation/conversation";
import { confirmEpicProposalInput } from "#domain/conversation/epic-proposal";
import {
  conversationObserveInput,
  conversationReadInput,
  conversationStopInput,
} from "../../agents/project-agent/commands";
import { kabiroRead, kabiroWrite } from "./context";
import { registerSharedReads } from "./shared-reads";

export const getConversation = createServerFn({ method: "POST", strict: { output: false } })
  .validator((args: [projectID: string, input?: z.input<typeof conversationReadInput>]) => args)
  .handler(async ({ data: [projectID, input = {}] }) =>
    kabiroRead((context) =>
      context.conversations.get(
        context.actorID,
        z.uuid().parse(projectID),
        conversationReadInput.parse(input),
      ),
    ),
  );
export const sendConversationMessage = createServerFn({ method: "POST", strict: { output: false } })
  .validator((args: [projectID: string, input: z.input<typeof conversationMessageInput>]) => args)
  .handler(async ({ data: [projectID, input] }) =>
    kabiroWrite((context) =>
      context.conversations.message(
        context.actorID,
        z.uuid().parse(projectID),
        conversationMessageInput.parse(input),
        context.signal,
      ),
    ),
  );
export const answerConversationQuestion = createServerFn({
  method: "POST",
  strict: { output: false },
})
  .validator(
    (args: [projectID: string, input: z.input<typeof interviewAnswerCommandInput>]) => args,
  )
  .handler(async ({ data: [projectID, input] }) =>
    kabiroWrite((context) =>
      context.conversations.answer(
        context.actorID,
        z.uuid().parse(projectID),
        interviewAnswerCommandInput.parse(input),
      ),
    ),
  );
export const confirmEpicProposal = createServerFn({ method: "POST" })
  .validator(
    (args: [projectID: string, entryID: string, input: z.input<typeof confirmEpicProposalInput>]) =>
      args,
  )
  .handler(async ({ data: [projectID, entryID, input] }) =>
    kabiroWrite((context) =>
      context.conversations.confirmEpic(
        context.actorID,
        z.uuid().parse(projectID),
        z.uuid().parse(entryID),
        confirmEpicProposalInput.parse(input),
      ),
    ),
  );

export const observeConversationTurn = createServerFn({ method: "POST", strict: { output: false } })
  .validator((args: [projectID: string, input: z.input<typeof conversationObserveInput>]) => args)
  .handler(async ({ data: [projectID, input] }) =>
    kabiroRead((context) =>
      context.conversations.observe(
        context.actorID,
        z.uuid().parse(projectID),
        conversationObserveInput.parse(input),
        context.signal,
      ),
    ),
  );

export const stopConversationTurn = createServerFn({ method: "POST", strict: { output: false } })
  .validator((args: [projectID: string, input: z.input<typeof conversationStopInput>]) => args)
  .handler(async ({ data: [projectID, input] }) =>
    kabiroWrite((context) =>
      context.conversations.stop(
        context.actorID,
        z.uuid().parse(projectID),
        conversationStopInput.parse(input),
      ),
    ),
  );

registerSharedReads(getConversation);
