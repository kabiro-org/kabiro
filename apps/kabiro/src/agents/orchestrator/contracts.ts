import { z } from "zod";
import { nonTicketConversationSpaceInput } from "#domain/conversation";

export {
  type ConversationStreamEvent,
  type ConversationView,
  projectReadInput,
  projectSearchInput,
  researchSource,
} from "#domain/conversation";

export const conversationReadInput = z.strictObject({
  ticketId: z.uuid().optional(),
  space: nonTicketConversationSpaceInput.optional(),
});

export const conversationObserveInput = z.strictObject({
  turnId: z.uuid(),
  ticketId: z.uuid().optional(),
  space: nonTicketConversationSpaceInput.optional(),
});
