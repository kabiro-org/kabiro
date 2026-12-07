import { z } from "zod";

export const mcpGrantInput = z
  .object({
    projectId: z.uuid(),
    enabled: z.boolean(),
    expectedVersion: z.number().int().nonnegative(),
  })
  .strict();
