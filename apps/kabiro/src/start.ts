import { getRequestEvent } from "@solidjs/web";
import { createMiddleware, createStart } from "@tanstack/solid-start";
import type { KabiroProtocols } from "./platform/server/protocols";
import type { KabiroFunctionContext } from "./platform/server-functions/context";

declare module "@tanstack/solid-router" {
  interface Register {
    server: { requestContext: { kabiro?: KabiroFunctionContext; protocols?: KabiroProtocols } };
  }
}

const trustedHost = createMiddleware().server(async ({ context, next }) => {
  const host = context as
    | {
        kabiro?: KabiroFunctionContext;
        protocols?: KabiroProtocols;
      }
    | undefined;
  // This runs before parsing client function context. Publishing an explicit
  // null prevents a client from supplying a replacement when no host is bound.
  return next({ context: { kabiro: host?.kabiro ?? null, protocols: host?.protocols } });
});

const kabiroRequest = createMiddleware({ type: "function" }).server(async ({ context, next }) => {
  // Authority comes from the existing host, never from serialized client context.
  const event = getRequestEvent();
  const kabiro = (context as { kabiro?: KabiroFunctionContext } | undefined)?.kabiro;
  if (!kabiro) throw new Response("Kabiro host unavailable", { status: 503 });
  if (event && kabiro) event.locals["kabiro"] = kabiro;
  return next();
});

export const startInstance = createStart(() => ({
  requestMiddleware: [trustedHost],
  functionMiddleware: [kabiroRequest],
}));
