import { z } from "zod";

const optionalString = z.preprocess(
  (value) => (value === null ? undefined : value),
  z.string().optional(),
);

export const agentMessageSchema = z.object({
  id: z.string(),
  commandId: z.uuid().optional(),
  role: z.enum(["user", "assistant", "tool"]),
  text: z.string(),
  at: z.number(),
  truncated: z.boolean().optional(),
  activity: z
    .object({
      name: z.string(),
      status: z.enum(["pending", "streaming", "running", "completed", "error"]),
      detail: optionalString,
      truncated: z.boolean().optional(),
      navigation: z
        .object({
          path: z.string().min(1).max(1000),
          diff: z.string().max(64_000).optional(),
          truncated: z.boolean().optional(),
        })
        .optional(),
    })
    .optional(),
});

export type AgentMessage = z.infer<typeof agentMessageSchema>;
