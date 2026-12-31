import { z } from "zod";

export {
  type ConversationStreamEvent,
  type ConversationView,
  projectReadInput,
  projectSearchInput,
  researchSource,
} from "#domain/conversation";

export const conversationReadInput = z.strictObject({
  ticketId: z.uuid().optional(),
  conversationId: z.uuid().optional(),
  afterOrdinal: z.int().min(0).optional(),
});

export const conversationObserveInput = z.strictObject({
  turnId: z.uuid(),
  ticketId: z.uuid().optional(),
  conversationId: z.uuid().optional(),
});

export const conversationSettleInput = z.strictObject({
  conversationId: z.uuid(),
  settled: z.boolean(),
});
