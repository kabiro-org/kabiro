import { z } from "zod";
import { nonEmpty, trimmed, trimmedOpt } from "../schema-primitives";

export const nonTicketConversationSpaceInput = z.enum(["project", "system", "agents"]);
export type NonTicketConversationSpace = z.infer<typeof nonTicketConversationSpaceInput>;

const studioFocusKindInput = z.enum([
  "topology",
  "service",
  "datastore",
  "release",
  "target",
  "incident",
  "branch",
  "blueprint",
  "studio",
  "agent",
  "workflow",
  "step",
  "tool",
  "trace",
]);

export const studioFocusInput = z.strictObject({
  studio: z.enum(["system", "agents"]),
  kind: studioFocusKindInput,
  id: trimmed(160),
  label: trimmed(120),
  subtitle: trimmedOpt(160).optional(),
  meta: z
    .record(nonEmpty(40), z.string().max(240))
    .refine((obj) => Object.keys(obj).length <= 12, "Too many focus metadata entries")
    .optional(),
});
export type StudioFocus = z.infer<typeof studioFocusInput>;
