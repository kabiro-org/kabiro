import { z } from "zod";

const nonTicketConversationSpaces = ["project", "system", "agents"] as const;
export const nonTicketConversationSpaceInput = z.enum(nonTicketConversationSpaces);
export type NonTicketConversationSpace = z.infer<typeof nonTicketConversationSpaceInput>;

const studioFocusKindInput = z.enum([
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
