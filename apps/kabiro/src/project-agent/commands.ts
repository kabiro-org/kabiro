import { z } from "zod";

export const conversationReadInput = z.strictObject({
  ticketId: z.uuid().optional(),
  contextId: z.union([z.uuid(), z.literal("original")]).optional(),
});

export const conversationObserveInput = z.strictObject({
  turnId: z.uuid(),
  ticketId: z.uuid().optional(),
  contextId: z.union([z.uuid(), z.literal("original")]).optional(),
});

export const conversationStopInput = z.strictObject({
  turnId: z.uuid(),
  ticketId: z.uuid().optional(),
  contextId: z.union([z.uuid(), z.literal("original")]).optional(),
});
