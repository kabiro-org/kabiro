import { z } from "zod";
import { nonNegInt, posInt } from "../schema-primitives";

const writerPersonSchema = z.object({ id: z.uuid(), name: z.string() });

export const writerViewSchema = z.object({
  state: z.enum(["unassigned", "human", "agent-preparing", "agent", "handoff"]),
  epoch: posInt,
  canWrite: z.boolean(),
  stopPending: z.boolean().optional(),
  yours: z.boolean(),
  commandID: z.uuid().nullable(),
  actor: z
    .object({
      kind: z.enum(["human", "agent"]),
      user: writerPersonSchema.nullable(),
      delegated: z.boolean(),
      workState: z.string().nullable(),
    })
    .nullable(),
  requester: writerPersonSchema.nullable(),
  presence: z
    .object({ idle: z.boolean(), secondsSinceEdit: nonNegInt.nullable(), connected: z.boolean() })
    .nullable()
    .default(null),
  handoffKind: z.enum(["takeover", "release"]).default("takeover"),
});
export type WriterView = z.infer<typeof writerViewSchema>;
