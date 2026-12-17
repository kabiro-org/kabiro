import { z } from "zod";
import { skillContentInput } from "#domain/skills-and-mcp";

export const skillImportInput = z
  .object({
    files: z
      .array(
        z
          .object({
            path: z.string(),
            body: z.string(),
            encoding: z.enum(["utf8", "base64"]),
            executable: z.boolean().optional(),
          })
          .strict(),
      )
      .min(1)
      .max(65),
    origin: skillContentInput.shape.origin.optional(),
  })
  .strict();
