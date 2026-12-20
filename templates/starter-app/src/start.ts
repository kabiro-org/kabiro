import { createMiddleware, createStart } from "@tanstack/solid-start";
import { appProxyContext } from "./proxy.ts";

export interface AppRequestContext {
  basePath: string;
  requestId: string;
}

declare module "@tanstack/solid-router" {
  interface Register {
    server: { requestContext: AppRequestContext };
  }
}

const requestContextMiddleware = createMiddleware().server(async ({ request, context, next }) => {
  const init = context as Partial<AppRequestContext> | undefined;
  return next({
    context: {
      basePath: init?.basePath ?? appProxyContext(request.headers)?.basePath ?? "",
      requestId: init?.requestId ?? request.headers.get("x-request-id") ?? crypto.randomUUID(),
    },
  });
});

export const startInstance = createStart(() => ({
  requestMiddleware: [requestContextMiddleware],
  functionMiddleware: [
    createMiddleware({ type: "function" }).server(({ context, next }) => next({ context })),
  ],
}));
