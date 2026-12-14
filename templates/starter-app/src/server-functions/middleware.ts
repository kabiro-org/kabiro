import { markSafeError } from "@solidjs/web";
import { createMiddleware } from "@tanstack/solid-start";
import { getRequest } from "@tanstack/solid-start/server";
import { database, requestAuth } from "../services.server.ts";

export function safeError(message: string): Error {
  return markSafeError(new Error(message));
}

export const sessionMiddleware = createMiddleware({ type: "function" }).server(async ({ next }) => {
  const request = getRequest();
  const auth = requestAuth(request);
  const session = await auth.api.getSession({ headers: request.headers });
  return next({ context: { auth, session, db: database.db } });
});

export const requireAuthMiddleware = createMiddleware({ type: "function" })
  .middleware([sessionMiddleware])
  .server(async ({ context, next }) => {
    if (!context.session) throw safeError("Sign in to continue.");
    return next({ context: { session: context.session } });
  });
