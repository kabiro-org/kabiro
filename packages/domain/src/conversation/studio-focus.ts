import { z } from "zod";

export const conversationSpaces = ["project", "ticket", "system", "agents"] as const;
export const conversationSpaceInput = z.enum(conversationSpaces);
export type ConversationSpace = z.infer<typeof conversationSpaceInput>;

export const nonTicketConversationSpaces = ["project", "system", "agents"] as const;
export const nonTicketConversationSpaceInput = z.enum(nonTicketConversationSpaces);
export type NonTicketConversationSpace = z.infer<typeof nonTicketConversationSpaceInput>;

export const studioFocusKindInput = z.enum([
  // System Studio
  "topology",
  "service",
  "datastore",
  "release",
  "target",
  "incident",
  "branch",
  "blueprint",
  // Agents Studio
  "studio",
  "agent",
  "workflow",
  "step",
  "tool",
  "trace",
]);
export type StudioFocusKind = z.infer<typeof studioFocusKindInput>;

export const studioFocusInput = z
  .object({
    studio: z.enum(["system", "agents"]),
    kind: studioFocusKindInput,
    id: z.string().trim().min(1).max(160),
    label: z.string().trim().min(1).max(120),
    subtitle: z.string().trim().max(160).optional(),
    meta: z
      .record(z.string().min(1).max(40), z.string().max(240))
      .refine((obj) => Object.keys(obj).length <= 12, "Too many focus metadata entries")
      .optional(),
  })
  .strict();

export type StudioFocus = z.infer<typeof studioFocusInput>;

export function resolveConversationSpace(
  ticketID: string | null | undefined,
  space?: NonTicketConversationSpace | undefined,
): ConversationSpace {
  if (ticketID) return "ticket";
  return space ?? "project";
}
