import { z } from "zod";
export {
  type ConversationEntry,
  type ConversationStreamEvent,
  type ConversationView,
  conversationViewSchema,
} from "../conversations/contracts";

export const researchSource = z.enum(["knowledge", "ticket", "epic"]);
export const projectSearchInput = z.strictObject({
  query: z.string().trim().min(1).max(500),
  source: researchSource.optional(),
});
export const projectReadInput = z.strictObject({
  source: researchSource,
  id: z.uuid(),
  offset: z.number().int().min(0).max(2_000_000).default(0),
  expectedVersion: z.number().int().nonnegative().optional(),
});
