import { CommandError } from "../../shared/command-error";
import { logFailure } from "../server/failure-log";
import { classifyCommandFailure, json } from "../server/http";
import type { KabiroFunctionContext, KabiroServices } from "./context";
import type { ServerResult } from "./result";

async function run<T>(execute: () => Promise<T>): Promise<ServerResult<T>> {
  try {
    return { ok: true, value: await execute() };
  } catch (cause) {
    const classified = classifyCommandFailure(cause);
    if (classified) return { ok: false, status: classified.status, message: classified.message };
    logFailure("Kabiro server function failed", cause, { component: "server-functions" });
    return {
      ok: false,
      status: 500,
      message:
        "Kabiro could not finish that action. Reload to see whether it was saved, then try again.",
    };
  }
}

type FunctionHandler = (
  request: Request,
  options: {
    context: { kabiro: KabiroFunctionContext };
  },
) => Promise<Response>;

const FRESH_SESSION_WINDOW_MS = 5 * 60_000;

export function createServerFunctionEndpoint(dependencies: {
  origin: string;
  session(request: Request): Promise<{
    user: { id: string };
    session?: { id: string; authenticatedAt?: Date | string | null };
  } | null>;
  services: KabiroServices;
  maintenance(): Promise<boolean>;
  requireFresh(request: Request): Promise<unknown>;
  publicFunctionIDs?: ReadonlySet<string>;
  functionIDs?: ReadonlySet<string>;
  handle: FunctionHandler;
}) {
  return async (request: Request) => {
    if (request.method !== "POST")
      return json({ error: "Method not allowed" }, 405, { "cache-control": "no-store" });
    // Restore the configured public origin after TLS termination. Never trust forwarded headers.
    const origin = request.headers.get("origin");
    if (origin !== dependencies.origin || request.headers.get("sec-fetch-site") === "none")
      return json({ error: "Kabiro command origin is invalid" }, 403, {
        "cache-control": "no-store",
      });
    const target = new URL(request.url);
    const publicRead = [...(dependencies.publicFunctionIDs ?? [])].some(
      (id) => target.pathname === `/_server/data/${id}`,
    );
    const session = await dependencies.session(request);
    if (!session && !publicRead)
      return json({ error: "Authentication required" }, 401, { "cache-control": "no-store" });
    const id = target.pathname.split("/").at(-1) ?? "";
    if (dependencies.functionIDs && !dependencies.functionIDs.has(id))
      return json({ error: "Kabiro was updated. Reload before continuing." }, 404, {
        "cache-control": "no-store",
        "x-server-function-unknown": "true",
      });
    const authenticatedAt = session?.session?.authenticatedAt;
    const hasAuthenticatedAt = authenticatedAt !== undefined && authenticatedAt !== null;
    const authenticatedAtMs = hasAuthenticatedAt ? new Date(authenticatedAt).getTime() : undefined;
    const freshUntilMs =
      authenticatedAtMs !== undefined && Number.isFinite(authenticatedAtMs)
        ? authenticatedAtMs + FRESH_SESSION_WINDOW_MS
        : null;
    const kabiro: KabiroFunctionContext & { freshUntilMs?: number | null } = {
      ...dependencies.services,
      freshUntilMs,
      get actorID() {
        if (!session) throw new CommandError("forbidden", "Authentication required");
        return session.user.id;
      },
      get sessionID() {
        if (!session?.session) throw new CommandError("forbidden", "Authentication required");
        return session.session.id;
      },
      readBootstrap: () => dependencies.services.bootstrap.get(session),
      signal: request.signal,
      async assertSession() {
        const current = await dependencies.session(request);
        if (!session || !current || current.user.id !== session.user.id)
          throw new CommandError("forbidden", "Session access ended");
      },
      run,
      async isFresh() {
        if (hasAuthenticatedAt) return freshUntilMs !== null && Date.now() <= freshUntilMs;
        try {
          await dependencies.requireFresh(request);
          return true;
        } catch {
          return false;
        }
      },
      async beforeWrite(fresh) {
        if (!session) throw new CommandError("forbidden", "Authentication required");
        if (await dependencies.maintenance())
          throw new CommandError(
            "unavailable",
            "Kabiro is being updated. Your saved work is retained. Try again after maintenance.",
          );
        if (fresh) {
          if (hasAuthenticatedAt) {
            if (freshUntilMs === null || Date.now() > freshUntilMs)
              throw new CommandError(
                "forbidden",
                "Sign in again before changing protected settings",
              );
          } else {
            try {
              await dependencies.requireFresh(request);
            } catch {
              throw new CommandError(
                "forbidden",
                "Sign in again before changing protected settings",
              );
            }
          }
        }
      },
    };
    const canonical = new URL(`${target.pathname}${target.search}`, dependencies.origin);
    const canonicalRequest = new Request(canonical, request);
    // TLS termination can leave Fetch Metadata describing the proxy hop.
    // Only the exact public Origin accepted above may use the canonical host.
    canonicalRequest.headers.set("sec-fetch-site", "same-origin");
    const response = await dependencies.handle(canonicalRequest, {
      context: { kabiro },
    });
    // Native function bodies can carry long-lived typed streams even though
    // their content type is not SSE. Do not buffer or transform that wire.
    response.headers.set("cache-control", "no-store, no-transform");
    response.headers.set("x-accel-buffering", "no");
    return response;
  };
}
