import { createServerFn } from "@tanstack/solid-start";
import { z } from "zod";
import { sessionMiddleware } from "./middleware.ts";

const emptyInputSchema = z.undefined().optional();

export const getSession = createServerFn({ method: "POST" })
  .middleware([sessionMiddleware])
  .validator(emptyInputSchema)
  .handler(async ({ context }) => (context.session ? { name: context.session.user.name } : null));
