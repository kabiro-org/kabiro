import { z } from "zod";

export const sessionSchema = z.object({
  user: z.object({
    id: z.string(),
    name: z.string(),
    email: z.string(),
    image: z.string().nullable().optional(),
  }),
  systemManager: z.boolean().default(false),
});

export type Session = z.infer<typeof sessionSchema>;
