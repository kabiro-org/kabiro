import { createSerializationAdapter, isRedirect } from "@tanstack/solid-router";
import { createMiddleware, createStart } from "@tanstack/solid-start";
import type { KabiroFunctionContext } from "./platform/server-functions/context";
import { normalizeServerError } from "./platform/server-functions/result";
import { APIRequestError } from "./shared/api-client";

declare module "@tanstack/solid-router" {
  interface Register {
    server: { requestContext: { kabiro?: KabiroFunctionContext } };
  }
}

export const apiRequestErrorAdapter = createSerializationAdapter({
  key: "kabiro/APIRequestError",
  test: (value): value is APIRequestError =>
    value instanceof Error &&
    value.name === "APIRequestError" &&
    "status" in value &&
    typeof (value as { status?: unknown }).status === "number",
  toSerializable: (error) => ({ status: error.status, message: error.message }),
  fromSerializable: ({ status, message }) => new APIRequestError(status, message),
});

const trustedHost = createMiddleware().server(async ({ context, next }) => {
  const host = context as { kabiro?: KabiroFunctionContext } | undefined;
  // This runs before parsing client function context. Publishing an explicit
  // null prevents a client from supplying a replacement when no host is bound.
  return next({ context: { kabiro: host?.kabiro ?? null } });
});

const kabiroRequest = createMiddleware({ type: "function" })
  .client(async ({ next }) => {
    try {
      return await next();
    } catch (cause) {
      if (isRedirect(cause)) throw cause;
      throw normalizeServerError(cause);
    }
  })
  .server(async ({ context, next }) => {
    // Authority comes from the existing host, never from serialized client context.
    const kabiro = (context as { kabiro?: KabiroFunctionContext } | undefined)?.kabiro;
    if (!kabiro) throw new Response("Kabiro host unavailable", { status: 503 });
    try {
      return await next({ context: { kabiro } });
    } catch (cause) {
      if (isRedirect(cause) || cause instanceof Response) throw cause;
      throw kabiro.toSafeError(cause);
    }
  });

export const startInstance = createStart(() => ({
  serializationAdapters: [apiRequestErrorAdapter],
  requestMiddleware: [trustedHost],
  functionMiddleware: [kabiroRequest],
}));
