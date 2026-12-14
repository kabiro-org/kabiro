import { isRedirect } from "@tanstack/solid-router";
import { createMiddleware, createStart } from "@tanstack/solid-start";
import type { KabiroProtocols } from "./platform/server/protocols";
import type { KabiroFunctionContext } from "./platform/server-functions/context";
import {
  isServerResult,
  normalizeServerError,
  unwrapServerResult,
} from "./platform/server-functions/result";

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

const kabiroRequest = createMiddleware({ type: "function" })
  .client(async ({ next }) => {
    try {
      const response = await next();
      const raw = (response as { result?: unknown }).result;
      if (isServerResult(raw)) {
        return Object.assign(response, { result: unwrapServerResult(raw) });
      }
      return response;
    } catch (cause) {
      if (isRedirect(cause)) throw cause;
      throw normalizeServerError(cause);
    }
  })
  .server(async ({ context, next }) => {
    // Authority comes from the existing host, never from serialized client context.
    const kabiro = (context as { kabiro?: KabiroFunctionContext } | undefined)?.kabiro;
    if (!kabiro) throw new Response("Kabiro host unavailable", { status: 503 });
    const callNext = () => next({ context: { kabiro } });
    let nextResult: Awaited<ReturnType<typeof callNext>> | undefined;
    let controlFlow: unknown;
    const envelope = await kabiro.run(async () => {
      try {
        nextResult = await callNext();
        return (nextResult as { result?: unknown }).result;
      } catch (cause) {
        if (isRedirect(cause) || cause instanceof Response) {
          controlFlow = cause;
          return undefined;
        }
        throw cause;
      }
    });
    if (controlFlow !== undefined) throw controlFlow;
    if (nextResult) return Object.assign(nextResult, { result: envelope });
    return { context: { kabiro }, result: envelope } as unknown as Awaited<
      ReturnType<typeof callNext>
    >;
  });

export const startInstance = createStart(() => ({
  requestMiddleware: [trustedHost],
  functionMiddleware: [kabiroRequest],
}));
