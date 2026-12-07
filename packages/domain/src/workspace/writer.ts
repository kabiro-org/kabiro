import { z } from "zod";

const writerPersonSchema = z.object({ id: z.uuid(), name: z.string() });

export const writerViewSchema = z.object({
  state: z.enum(["unassigned", "human", "agent-preparing", "agent", "handoff"]),
  epoch: z.number().int().positive(),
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
    .object({
      idle: z.boolean(),
      secondsSinceEdit: z.number().int().nonnegative().nullable(),
      connected: z.boolean(),
    })
    .nullable()
    .default(null),
  handoffKind: z.enum(["takeover", "release"]).default("takeover"),
  requests: z
    .array(
      z.object({
        id: z.uuid(),
        requester: writerPersonSchema,
        epoch: z.number().int().positive(),
      }),
    )
    .default([]),
});

export type WriterView = z.infer<typeof writerViewSchema>;
