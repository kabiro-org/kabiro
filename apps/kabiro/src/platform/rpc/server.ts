import { z } from "zod";
import type { Bootstrap, BootstrapRouteContext } from "../../app/bootstrap/contracts";
import { APIRequestError } from "../../shared/api-client";
import { CommandError, plainErrorMessage } from "../../shared/command-error";
import type { KabiroServices } from "../server/application";
import { logFailure } from "../server/failure-log";
import {
  classifyCommandFailure,
  json,
  readBoundedRequestBody,
  requireKabiroOrigin,
} from "../server/http";

export type { KabiroServices };

export type KabiroRpcContext = KabiroServices & {
  actorID: string;
  sessionID: string;
  signal: AbortSignal;
  requireAuth(): void;
  assertSession(): Promise<void>;
  readBootstrap(route?: BootstrapRouteContext): Promise<Bootstrap>;
};

// Reject non-JSON values (e.g. raw Drizzle Date/bigint/Map/Set) in RPC return types at compile time.
type NonJsonLeaf = Date | bigint | RegExp | symbol | ((...args: never[]) => unknown);
type JsonSafe<T> = [T] extends [NonJsonLeaf]
  ? never
  : T extends Map<unknown, unknown> | Set<unknown> | Uint8Array
    ? never
    : T extends readonly (infer U)[]
      ? readonly JsonSafe<U>[]
      : T extends object
        ? { [K in keyof T]: JsonSafe<T[K]> }
        : T;

type RpcValidator<TIn, TOut> = (input: TIn) => TOut;

type RpcProcedure<
  TIn = unknown,
  TOut = unknown,
  TRes = unknown,
  TKind extends "call" | "stream" = "call" | "stream",
> = {
  readonly kind: TKind;
  readonly auth: "required" | "none";
  readonly validate: RpcValidator<TIn, TOut>;
  readonly run: (ctx: KabiroRpcContext, data: TOut) => TRes;
};

export type ProcedureInput<P> = P extends { readonly validate: (input: infer TIn) => unknown }
  ? TIn
  : never;
export type ProcedureResult<P> = P extends {
  readonly kind: "stream";
  readonly run: (...args: never[]) => infer TRes;
}
  ? Awaited<TRes> extends ReadableStream<infer C> | AsyncIterable<infer C>
    ? ReadableStream<C>
    : never
  : P extends { readonly run: (...args: never[]) => infer TRes }
    ? Awaited<TRes>
    : never;

type AnyRpcProcedure = {
  readonly kind: "call" | "stream";
  readonly auth: "required" | "none";
  readonly validate: (input: never) => unknown;
  readonly run: (ctx: KabiroRpcContext, data: never) => unknown;
};

// Environment commands have a 2 MiB input limit, plus the JSON envelope.
const MAX_RPC_BODY_BYTES = 2_097_152 + 8192;
const RPC_BODY_TIMEOUT_MS = 30_000;
const NO_STORE = { "cache-control": "no-store" } as const;
const RPC_HEADERS = { "cache-control": "no-store", "x-accel-buffering": "no" } as const;

const emptyInput = z.undefined().optional();
const uuidSchema = z.uuid();

export const schemaInput =
  <T extends z.ZodType>(schema: T): RpcValidator<z.input<T>, z.output<T>> =>
  (input) =>
    schema.parse(input);
export const noInput: RpcValidator<undefined, undefined> = (input) => emptyInput.parse(input);
export const idInput: RpcValidator<string, string> = (input) => uuidSchema.parse(input);
export const twoIdsInput = schemaInput(z.strictObject({ projectId: uuidSchema, id: uuidSchema }));
export const optionalProjectInput = schemaInput(
  z.strictObject({ projectId: uuidSchema.optional() }).optional(),
);
export const idAndInput = <T extends z.ZodType>(schema: T) =>
  schemaInput(z.strictObject({ id: uuidSchema, input: schema }));
export const twoIdsAndInput = <T extends z.ZodType>(schema: T) =>
  schemaInput(z.strictObject({ projectId: uuidSchema, id: uuidSchema, input: schema }));

export function procedure<TIn, TOut, TRes>(
  validate: RpcValidator<TIn, TOut>,
  run: (
    kabiro: KabiroRpcContext,
    actor: string,
    data: TOut,
  ) => Promise<TRes & NoInfer<JsonSafe<TRes>>> | (TRes & NoInfer<JsonSafe<TRes>>),
): RpcProcedure<TIn, TOut, Promise<TRes> | TRes, "call"> {
  return {
    kind: "call",
    auth: "required",
    validate,
    run: (kabiro, data) => run(kabiro, kabiro.actorID, data),
  };
}

export function publicProcedure<TIn, TOut, TRes>(
  validate: RpcValidator<TIn, TOut>,
  run: (
    kabiro: KabiroRpcContext,
    data: TOut,
  ) => Promise<TRes & NoInfer<JsonSafe<TRes>>> | (TRes & NoInfer<JsonSafe<TRes>>),
): RpcProcedure<TIn, TOut, Promise<TRes> | TRes, "call"> {
  return { kind: "call", auth: "none", validate, run };
}

export function streamProcedure<
  TIn,
  TOut,
  TStream extends ReadableStream<unknown> | AsyncIterable<unknown>,
>(
  validate: RpcValidator<TIn, TOut>,
  run: (kabiro: KabiroRpcContext, actor: string, data: TOut) => Promise<TStream> | TStream,
): RpcProcedure<TIn, TOut, Promise<TStream> | TStream, "stream"> {
  return {
    kind: "stream",
    auth: "required",
    validate,
    run: (kabiro, data) => run(kabiro, kabiro.actorID, data),
  };
}

function toSafeServerError(cause: unknown): APIRequestError {
  if (cause instanceof APIRequestError) return cause;
  const classified = classifyCommandFailure(cause);
  if (classified)
    return new APIRequestError(classified.status, plainErrorMessage(classified.message));
  logFailure("Kabiro RPC failed", cause, { component: "rpc" });
  return new APIRequestError(
    500,
    "Kabiro could not finish that action. Reload to see whether it was saved, then try again.",
  );
}

type KabiroSession = {
  user: { id: string };
  session?: { id: string };
} | null;

type KabiroContextBuilderDependencies = {
  session(request: Request): Promise<KabiroSession>;
  services: KabiroServices;
};

function createKabiroContextBuilder(dependencies: KabiroContextBuilderDependencies) {
  return async (request: Request): Promise<KabiroRpcContext> => {
    const session = await dependencies.session(request);
    const requireAuth = () => {
      if (!session) throw new CommandError("unauthenticated", "Authentication required");
    };
    return Object.defineProperties(Object.create(dependencies.services) as KabiroRpcContext, {
      actorID: {
        get() {
          requireAuth();
          return (session as NonNullable<KabiroSession>).user.id;
        },
        enumerable: true,
      },
      sessionID: {
        get() {
          if (!session?.session)
            throw new CommandError("unauthenticated", "Authentication required");
          return session.session.id;
        },
        enumerable: true,
      },
      readBootstrap: {
        value: (route: Parameters<KabiroServices["bootstrap"]["get"]>[1]) =>
          dependencies.services.bootstrap.get(session, route),
        enumerable: true,
      },
      signal: { value: request.signal, enumerable: true },
      requireAuth: { value: requireAuth, enumerable: true },
      assertSession: {
        value: async () => {
          const current = await dependencies.session(request);
          if (!session || !current || current.user.id !== session.user.id)
            throw new CommandError("forbidden", "Session access ended");
        },
        enumerable: true,
      },
    });
  };
}

function streamResponse(source: AsyncIterable<unknown>, signal: AbortSignal): Response {
  const encoder = new TextEncoder();
  let iterator: AsyncIterator<unknown> | undefined;
  let closed = false;
  const stop = () => {
    if (closed) return;
    closed = true;
    void iterator?.return?.().catch(() => {});
  };
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      const onAbort = () => {
        stop();
        try {
          controller.close();
        } catch {}
      };
      if (signal.aborted) return onAbort();
      signal.addEventListener("abort", onAbort, { once: true });
      try {
        iterator = source[Symbol.asyncIterator]();
        while (!closed && !signal.aborted) {
          const next = await iterator.next();
          if (closed || signal.aborted || next.done) break;
          controller.enqueue(encoder.encode(`${JSON.stringify({ d: next.value })}\n`));
        }
      } catch (cause) {
        if (!closed && !signal.aborted) {
          const err = toSafeServerError(cause);
          try {
            controller.enqueue(
              encoder.encode(
                `${JSON.stringify({ e: { status: err.status, message: err.message } })}\n`,
              ),
            );
          } catch {}
        }
      } finally {
        signal.removeEventListener("abort", onAbort);
        stop();
        try {
          controller.close();
        } catch {}
      }
    },
    cancel: stop,
  });
  return new Response(body, {
    status: 200,
    headers: { ...RPC_HEADERS, "content-type": "application/x-ndjson; charset=utf-8" },
  });
}

async function readRpcInput(
  request: Request,
): Promise<{ ok: true; data: unknown } | { ok: false; response: Response }> {
  const body = await readBoundedRequestBody(request, {
    maxBytes: MAX_RPC_BODY_BYTES,
    timeoutMs: RPC_BODY_TIMEOUT_MS,
    signal: request.signal,
  });
  if (!body.ok) {
    if (body.reason === "missing") return { ok: true, data: undefined };
    const status = body.reason === "too-large" ? 413 : 408;
    const message =
      body.reason === "too-large" ? "Request body is too large." : "Request body timed out.";
    return { ok: false, response: json({ error: message }, status, RPC_HEADERS) };
  }
  const text = new TextDecoder().decode(body.bytes).trim();
  if (!text) return { ok: true, data: undefined };
  try {
    return { ok: true, data: JSON.parse(text) };
  } catch {
    return { ok: false, response: json({ error: "Invalid JSON request body." }, 400, RPC_HEADERS) };
  }
}

const GZIP_MIN_BYTES = 1536;

function rpcJson(request: Request, value: unknown, status = 200): Response {
  const raw = JSON.stringify(value);
  const accept = request.headers.get("accept-encoding") ?? "";
  if (raw.length >= GZIP_MIN_BYTES && /\bgzip\b/i.test(accept)) {
    const compressed = Bun.gzipSync(new TextEncoder().encode(raw));
    if (compressed.byteLength < raw.length) {
      return new Response(compressed, {
        status,
        headers: {
          ...RPC_HEADERS,
          "content-type": "application/json; charset=utf-8",
          "content-encoding": "gzip",
          vary: "Accept-Encoding",
        },
      });
    }
  }
  return json(value, status, RPC_HEADERS);
}

export function createRpcEndpoint(
  dependencies: KabiroContextBuilderDependencies & {
    origin: string;
    procedures: Readonly<Record<string, AnyRpcProcedure>>;
  },
) {
  const buildKabiroContext = createKabiroContextBuilder(dependencies);
  return async (request: Request): Promise<Response> => {
    if (request.method !== "POST") return json({ error: "Method not allowed" }, 405, NO_STORE);
    const invalidOrigin = requireKabiroOrigin(request, dependencies.origin, {
      exact: true,
      headers: NO_STORE,
    });
    if (invalidOrigin) return invalidOrigin;
    const pathname = new URL(request.url).pathname;
    const name = pathname.startsWith("/_rpc/") ? pathname.slice("/_rpc/".length) : "";
    const proc =
      name && Object.hasOwn(dependencies.procedures, name)
        ? dependencies.procedures[name]
        : undefined;
    if (!proc)
      return json({ error: "Kabiro was updated. Reload before continuing." }, 404, {
        ...NO_STORE,
        "x-rpc-unknown": "true",
      });
    try {
      const kabiro = await buildKabiroContext(request);
      if (proc.auth !== "none") kabiro.requireAuth();
      const input = await readRpcInput(request);
      if (!input.ok) return input.response;
      const validated = (proc.validate as (input: unknown) => unknown)(input.data);
      const output = await (proc.run as (ctx: KabiroRpcContext, data: unknown) => unknown)(
        kabiro,
        validated,
      );
      if (proc.kind === "stream")
        return streamResponse(output as AsyncIterable<unknown>, kabiro.signal);
      return rpcJson(request, output === undefined ? {} : { result: output }, 200);
    } catch (cause) {
      const err = toSafeServerError(cause);
      return rpcJson(request, { error: err.message }, err.status);
    }
  };
}
