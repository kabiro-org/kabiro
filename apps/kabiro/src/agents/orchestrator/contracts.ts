import { z } from "zod";

export {
  type ConversationStreamEvent,
  type ConversationView,
  projectReadInput,
  projectSearchInput,
  researchSource,
} from "#domain/conversation";

export const conversationReadInput = z
  .strictObject({
    ticketId: z.uuid().optional(),
    conversationId: z.uuid().optional(),
    afterOrdinal: z.int().min(0).optional(),
    beforeOrdinal: z.int().min(1).optional(),
  })
  .refine((input) => input.beforeOrdinal === undefined || input.afterOrdinal === undefined, {
    message: "Choose older messages or live updates, not both.",
  });

export const conversationListInput = z.strictObject({
  projectId: z.uuid(),
  beforeUpdatedAt: z.iso.datetime().optional(),
  beforeId: z.uuid().optional(),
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
