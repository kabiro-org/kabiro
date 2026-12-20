import { markSafeError } from "@solidjs/web";
import { APIRequestError } from "../../shared/api-client";
import { CommandError, plainErrorMessage } from "../../shared/command-error";
import { logFailure } from "../server/failure-log";
import {
  classifyCommandFailure,
  json,
  MAINTENANCE_MESSAGE,
  requireKabiroOrigin,
} from "../server/http";
import type { KabiroFunctionContext, KabiroServices } from "./context";

export function toSafeServerError(cause: unknown): APIRequestError {
  if (cause instanceof APIRequestError) return markSafeError(cause);
  const classified = classifyCommandFailure(cause);
  if (classified)
    return markSafeError(
      new APIRequestError(classified.status, plainErrorMessage(classified.message)),
    );
  logFailure("Kabiro server function failed", cause, { component: "server-functions" });
  return markSafeError(
    new APIRequestError(
      500,
      "Kabiro could not finish that action. Reload to see whether it was saved, then try again.",
    ),
  );
}

type FunctionHandler = (
  request: Request,
  options: { context: { kabiro: KabiroFunctionContext } },
) => Promise<Response>;
type KabiroSession = {
  user: { id: string };
  session?: { id: string };
  systemManager?: boolean;
} | null;
export type KabiroContextBuilderDependencies = {
  session(request: Request): Promise<KabiroSession>;
  services: KabiroServices;
  maintenance(): Promise<boolean>;
};

const NO_STORE = { "cache-control": "no-store" } as const;

export function createKabiroContextBuilder(dependencies: KabiroContextBuilderDependencies) {
  return async (request: Request): Promise<KabiroFunctionContext> => {
    const session = await dependencies.session(request);
    const requireAuth = () => {
      if (!session) throw new CommandError("unauthenticated", "Authentication required");
    };
    return {
      ...dependencies.services,
      get actorID() {
        requireAuth();
        return (session as NonNullable<KabiroSession>).user.id;
      },
      get sessionID() {
        if (!session?.session) throw new CommandError("unauthenticated", "Authentication required");
        return session.session.id;
      },
      ...(session?.systemManager !== undefined ? { systemManager: session.systemManager } : {}),
      readBootstrap: (route) => dependencies.services.bootstrap.get(session, route),
      signal: request.signal,
      requireAuth,
      async assertSession() {
        const current = await dependencies.session(request);
        if (!session || !current || current.user.id !== session.user.id)
          throw new CommandError("forbidden", "Session access ended");
      },
      toSafeError: toSafeServerError,
      async beforeWrite() {
        requireAuth();
        if (await dependencies.maintenance())
          throw new CommandError("unavailable", MAINTENANCE_MESSAGE);
      },
    };
  };
}

export function createServerFunctionEndpoint(
  dependencies: KabiroContextBuilderDependencies & {
    origin: string;
    functionIDs?: ReadonlySet<string>;
    handle: FunctionHandler;
  },
) {
  const buildKabiroContext = createKabiroContextBuilder(dependencies);
  return async (request: Request) => {
    if (request.method !== "POST") return json({ error: "Method not allowed" }, 405, NO_STORE);
    const invalidOrigin = requireKabiroOrigin(request, dependencies.origin, {
      exact: true,
      headers: NO_STORE,
    });
    if (invalidOrigin) return invalidOrigin;
    const target = new URL(request.url);
    const id = target.pathname.split("/").at(-1) ?? "";
    if (dependencies.functionIDs && !dependencies.functionIDs.has(id))
      return json({ error: "Kabiro was updated. Reload before continuing." }, 404, {
        ...NO_STORE,
        "x-server-function-unknown": "true",
      });
    const kabiro = await buildKabiroContext(request);
    const canonicalRequest = new Request(
      new URL(`${target.pathname}${target.search}`, dependencies.origin),
      request,
    );
    canonicalRequest.headers.set("sec-fetch-site", "same-origin");
    const response = await dependencies.handle(canonicalRequest, { context: { kabiro } });
    response.headers.set("cache-control", "no-store");
    response.headers.set("x-accel-buffering", "no");
    return response;
  };
}
