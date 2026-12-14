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
  const initial = context as Partial<AppRequestContext> | undefined;
  const basePath = initial?.basePath ?? appProxyContext(request.headers)?.basePath ?? "";
  const requestId =
    initial?.requestId ?? request.headers.get("x-request-id") ?? crypto.randomUUID();
  return next({ context: { basePath, requestId } });
});

const serverFnContextMiddleware = createMiddleware({ type: "function" }).server(
  async ({ context, next }) => next({ context }),
);

export const startInstance = createStart(() => ({
  requestMiddleware: [requestContextMiddleware],
  functionMiddleware: [serverFnContextMiddleware],
}));
