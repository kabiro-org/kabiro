import { readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Page, Route } from "@playwright/test";
import {
  configureServerFunctionsClient,
  decodeResponse as decodeNativeResponse,
  serializeString,
} from "@solidjs/web/server-functions/client";
import { kabiroBuildDirectory } from "../../apps/kabiro/src/platform/server/build-directory";
import type { KabiroServices } from "../../apps/kabiro/src/platform/server-functions/context";
import { createServerFunctionEndpoint } from "../../apps/kabiro/src/platform/server-functions/endpoint";
import { normalizeServerError } from "../../apps/kabiro/src/platform/server-functions/result";
import { APIRequestError } from "../../apps/kabiro/src/shared/api-client";

const codecParse = <T>(fn: (v: T, ctx: { parse(x: unknown): unknown }) => unknown) => ({
  sync: fn,
  async: fn,
  stream: fn,
});

configureServerFunctionsClient({
  codec: {
    plugins: [
      {
        tag: "$TSR/t/kabiro/APIRequestError",
        test: (v: unknown) => v instanceof APIRequestError,
        parse: codecParse((v: APIRequestError, ctx) => ({
          v: ctx.parse({ status: v.status, message: v.message }),
        })),
        serialize: () => "",
        deserialize: (node: { v: unknown }, ctx: { deserialize(x: unknown): unknown }) => {
          const data = ctx.deserialize(node.v) as { status: number; message: string };
          return new APIRequestError(data.status, data.message);
        },
      },
      {
        tag: "$TSR/Error",
        test: (v: unknown) => v instanceof Error,
        parse: codecParse((v: Error, ctx) => ctx.parse({ message: v.message })),
        serialize: () => "",
        deserialize: (node: { message: unknown }, ctx: { deserialize(x: unknown): unknown }) =>
          new Error(String(ctx.deserialize(node.message))),
      },
    ] as never,
  },
});

type TestServerResult<T> = { ok: true; value: T } | { ok: false; status: number; message: string };

export async function serverCall<T>(call: Promise<TestServerResult<T>>): Promise<T> {
  const result = await call;
  if (!result.ok) throw new APIRequestError(result.status, result.message);
  return result.value;
}

type ServerEntry = typeof import("../../apps/kabiro/src/start-server");
type ServiceDoubles = { [K in keyof KabiroServices]?: Partial<KabiroServices[K]> };
type Functions =
  typeof import("../../apps/kabiro/src/platform/server-functions/entry").kabiroFunctions;
type FunctionName = {
  [K in keyof Functions]: Functions[K] extends (...args: never[]) => unknown ? K : never;
}[keyof Functions];
type BufferedFunctionName = Exclude<
  FunctionName,
  "getAgentActivity" | "sendConversationMessage" | "observeConversationTurn"
>;
type FunctionResult<N extends FunctionName> = TestServerResult<Awaited<ReturnType<Functions[N]>>>;
type FunctionInput<N extends FunctionName> = Parameters<Functions[N]>[0] extends
  | { data?: infer D }
  | undefined
  ? D
  : undefined;

const STREAMING_FUNCTIONS = new Set([
  "getAgentActivity",
  "sendConversationMessage",
  "observeConversationTurn",
]);
const FIXTURE_SESSION = async () => ({
  user: { id: "owned-browser-fixture" },
  session: { id: "owned-browser-session" },
});
const serverFunctionsDir = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../apps/kabiro/src/platform/server-functions",
);
let cachedServiceFunctions: Record<string, Record<string, string>> | undefined;

function serviceFunctionsMap(): Record<string, Record<string, string>> {
  if (cachedServiceFunctions) return cachedServiceFunctions;
  const map: Record<string, Record<string, string>> = {};
  const record = (service: string, fnName: string, method: string) => {
    map[service] ??= {};
    map[service][fnName] ??= method;
  };
  for (const file of readdirSync(serverFunctionsDir).sort()) {
    if (
      !file.endsWith(".ts") ||
      file.endsWith(".test.ts") ||
      /(?:context|entry|endpoint|result)\.ts$/.test(file)
    )
      continue;
    const source = readFileSync(resolve(serverFunctionsDir, file), "utf8");
    for (const block of source.split(/(?=^export const \w+\s*=\s*createServerFn\b)/m)) {
      const fnName = /^export const (\w+)\s*=\s*createServerFn\b/.exec(block)?.[1];
      if (!fnName) continue;
      if (/\bkabiro\.readBootstrap\b/.test(block)) record("bootstrap", fnName, "get");
      for (const [, service, method] of block.matchAll(/\bkabiro\.(\w+)\.(\w+)\b/g))
        if (service && method && service !== "kabiro") record(service, fnName, method);
    }
  }
  cachedServiceFunctions = map;
  return map;
}

const defaultEntryPath = () => resolve(kabiroBuildDirectory(), "server/entry.js");

async function loadCompiledEntry(entrypoint = defaultEntryPath()) {
  const entry: ServerEntry = await import(pathToFileURL(entrypoint).href);
  const byName = new Map<string, string>();
  const byId = new Map<string, string>();
  for (const [name, fn] of Object.entries(entry.kabiroFunctions)) {
    const id = entry.compiledFunctionID(fn);
    byName.set(name, id);
    byId.set(id, name);
  }
  return { entry, byName, byId };
}

type LoadedEntry = Awaited<ReturnType<typeof loadCompiledEntry>>;

function functionName(url: URL, manifest: LoadedEntry): string | undefined {
  const id = url.pathname.split("/").at(-1) ?? "";
  const direct = manifest.byId.get(id);
  if (direct) return direct;
  try {
    const dev = JSON.parse(Buffer.from(id, "base64url").toString("utf8"));
    const name =
      typeof dev.export === "string" ? dev.export.replace(/_createServerFn_handler$/, "") : "";
    if (manifest.byName.has(name)) return name;
  } catch {
    /* An unknown ID must remain unknown. */
  }
  return undefined;
}

function resolveCompiledId(manifest: LoadedEntry, name: string) {
  const id = manifest.byName.get(name);
  if (!id) throw new Error(`Compiled Kabiro function is missing: ${name}`);
  return id;
}

export async function compiledKabiroEndpoint(
  options: Omit<Parameters<typeof createServerFunctionEndpoint>[0], "handle">,
  entrypoint = defaultEntryPath(),
) {
  const loaded = await loadCompiledEntry(entrypoint);
  const appEntry = defaultEntryPath();
  const callerLoaded = entrypoint === appEntry ? loaded : await loadCompiledEntry(appEntry);
  const endpoint = createServerFunctionEndpoint({
    ...options,
    handle: async (request, opts) => loaded.entry.default.fetch(request, opts),
    functionIDs: loaded.entry.functionIDs,
  });
  return (request: Request) => {
    const target = new URL(request.url);
    const name = functionName(target, loaded) ?? functionName(target, callerLoaded);
    const id = name ? loaded.byName.get(name) : undefined;
    if (id) target.pathname = `/_server/data/${id}`;
    const req = new Request(target, request);
    req.headers.delete("x-single-flight");
    return endpoint(req);
  };
}

function controlledFunctionNames(services: ServiceDoubles) {
  const sf = serviceFunctionsMap();
  for (const [service, double] of Object.entries(services)) {
    const mapped = new Set<string>(Object.values(sf[service] ?? {}));
    const missing = Object.keys(double ?? {}).find((m) => !mapped.has(m));
    if (missing)
      throw new Error(`Controlled fixture has no native function mapping: ${service}.${missing}`);
  }
  return new Set(
    Object.entries(sf).flatMap(([service, fns]) =>
      Object.entries(fns).flatMap(([name, method]) => {
        const double = services[service as keyof KabiroServices];
        return double && method in double ? [name] : [];
      }),
    ),
  );
}

export async function mockKabiroFunctions(
  page: Page,
  services: ServiceDoubles,
  dropResponse?: (name: string) => boolean,
) {
  const names = controlledFunctionNames(services);
  const loaded = await loadCompiledEntry();
  const baseOpts = (origin: string) => ({
    origin,
    services: services as KabiroServices,
    session: FIXTURE_SESSION,
    maintenance: async () => false,
  });

  let network: ReturnType<typeof Bun.serve> | undefined;
  let networkOrigin: string | undefined;
  let networkOpening: Promise<ReturnType<typeof Bun.serve>> | undefined;
  page.once("close", () => void network?.stop(true));

  function streamingEndpoint(origin: string) {
    if (networkOrigin && networkOrigin !== origin)
      throw new Error("Owned stream fixture changed browser origin");
    networkOrigin = origin;
    if (network) return Promise.resolve(network);
    if (!networkOpening)
      networkOpening = (async () => {
        const endpoint = await compiledKabiroEndpoint(baseOpts(origin));
        const cors = {
          "access-control-allow-origin": origin,
          "access-control-allow-credentials": "true",
          "access-control-allow-private-network": "true",
          "access-control-allow-methods": "POST, OPTIONS",
          "access-control-allow-headers":
            "content-type, x-server-function-format, x-server-function-id",
        };
        network = Bun.serve({
          hostname: "127.0.0.1",
          port: 0,
          idleTimeout: 180,
          async fetch(request) {
            if (request.method === "OPTIONS")
              return new Response(null, { status: 204, headers: cors });
            const name = functionName(new URL(request.url), loaded);
            if (!name || !names.has(name))
              return new Response(null, { status: 404, headers: cors });
            const target = new URL(request.url);
            target.pathname = `/_server/data/${resolveCompiledId(loaded, name)}`;
            const req = new Request(target, request);
            req.headers.delete("x-single-flight");
            const response = await endpoint(req);
            if (dropResponse?.(name)) {
              await response.body?.cancel().catch(() => {});
              return new Response(null, { status: 502, headers: cors });
            }
            const headers = new Headers(response.headers);
            for (const [k, v] of Object.entries(cors)) headers.set(k, v);
            return new Response(response.body, { status: response.status, headers });
          },
        });
        if (page.isClosed()) await network.stop(true);
        return network;
      })();
    return networkOpening;
  }

  const handler = async (route: Route) => {
    const input = route.request();
    const target = new URL(input.url());
    const name = functionName(target, loaded);
    if (!name || !names.has(name)) return route.fallback();
    if (STREAMING_FUNCTIONS.has(name)) {
      const server = await streamingEndpoint(target.origin);
      const headers = await input.allHeaders();
      delete headers["host"];
      return route.continue({
        url: new URL(target.pathname, server.url).href,
        headers: { ...headers, origin: target.origin },
      });
    }
    const endpoint = createServerFunctionEndpoint({
      ...baseOpts(target.origin),
      handle: async (request, opts) => loaded.entry.default.fetch(request, opts),
    });
    const body = input.postDataBuffer();
    target.pathname = `/_server/data/${resolveCompiledId(loaded, name)}`;
    const headers = new Headers(input.headers());
    headers.delete("x-single-flight");
    const response = await endpoint(
      new Request(target, {
        method: input.method(),
        headers,
        body: body ? new Uint8Array(body).buffer : null,
      }),
    );
    if (dropResponse?.(name)) return route.abort("failed");
    await route.fulfill({
      status: response.status,
      headers: Object.fromEntries(response.headers),
      body: Buffer.from(await response.arrayBuffer()),
    });
  };
  await page.route("**/_server/**", handler);
  return async () => {
    await page.unroute("**/_server/**", handler);
    await network?.stop(true);
  };
}

const requireBootstrapSession = async <T extends { session: unknown }>(
  result: Promise<TestServerResult<T>>,
  label: string,
) => {
  const value = await serverCall(result);
  if (!value.session) throw new Error(`Owned ${label} fixture requires an authenticated session`);
  return { ...value, session: value.session };
};

export const browserBootstrap = (page: Page) =>
  requireBootstrapSession(browserFunction(page, "getBootstrap", undefined), "browser");

export const authenticatedBootstrap = (base: string, headers: HeadersInit) =>
  requireBootstrapSession(callKabiroFunction(base, "getBootstrap", undefined, headers), "Kabiro");

export async function kabiroFunctionRequest(
  base: string,
  name: string,
  data?: unknown,
  headers: HeadersInit = {},
  signal?: AbortSignal,
) {
  const id = resolveCompiledId(await loadCompiledEntry(), name);
  const requestHeaders = new Headers(headers);
  requestHeaders.set("content-type", "text/plain");
  requestHeaders.set("x-server-function-format", "0");
  if (!requestHeaders.has("origin")) requestHeaders.set("origin", base);
  return new Request(`${base}/_server/data/${id}`, {
    method: "POST",
    headers: requestHeaders,
    body: await serializeString([{ method: "POST", ...(data !== undefined ? { data } : {}) }]),
    ...(signal ? { signal } : {}),
  });
}

export async function callKabiroFunction<N extends FunctionName>(
  base: string,
  name: N,
  data?: FunctionInput<N>,
  headers: HeadersInit = {},
  signal?: AbortSignal,
): Promise<FunctionResult<N>> {
  const result = await decodeKabiroResponse<Awaited<ReturnType<Functions[N]>>>(
    await fetch(
      await kabiroFunctionRequest(base, name, data, headers, signal),
      name === "stopRuntimeAttempt" ? { timeout: false } : undefined,
    ),
  );
  if (result === undefined) throw new Error(`Kabiro function returned no result: ${name}`);
  return result;
}

export async function browserFunction<N extends BufferedFunctionName>(
  page: Page,
  name: N,
  data?: FunctionInput<N>,
): Promise<FunctionResult<N>> {
  const request = await kabiroFunctionRequest(new URL(page.url()).origin, name, data);
  const response = await page.request
    .fetch(request.url, {
      method: request.method,
      headers: Object.fromEntries(request.headers),
      data: await request.text(),
    })
    .catch(() => {
      throw new Error(`Kabiro function response is unconfirmed: ${name}`);
    });
  const result = await decodeKabiroResponse<Awaited<ReturnType<Functions[N]>>>(
    new Response(new Uint8Array(await response.body()).buffer, {
      status: response.status(),
      headers: response.headers(),
    }),
  );
  if (result === undefined) throw new Error("Kabiro function returned no result");
  return result;
}

export async function decodeKabiroResponse<T>(
  response: Response,
): Promise<TestServerResult<T> | undefined> {
  if ([401, 403, 404, 405].includes(response.status)) {
    const body = (await response.json().catch(() => undefined)) as { error?: string } | undefined;
    return {
      ok: false,
      status: response.status,
      message: body?.error ?? `HTTP ${response.status}`,
    };
  }
  try {
    const value = await decodeNativeResponse<{ result?: T; error?: unknown }>(response);
    if (value && "error" in value && value.error !== undefined) {
      const err = normalizeServerError(value.error);
      const status =
        err && typeof err === "object" && "status" in err && typeof err.status === "number"
          ? err.status
          : 500;
      return {
        ok: false,
        status,
        message: err instanceof Error ? err.message : String(err ?? "Request failed"),
      };
    }
    return value !== undefined ? { ok: true, value: value.result as T } : undefined;
  } catch (cause) {
    const normalized = normalizeServerError(cause);
    if (normalized instanceof APIRequestError)
      return { ok: false, status: normalized.status, message: normalized.message };
    throw normalized;
  }
}

export async function createCompiledCaller(
  options: Omit<Parameters<typeof createServerFunctionEndpoint>[0], "handle">,
  entrypoint?: string,
) {
  const endpoint = await compiledKabiroEndpoint(options, entrypoint);
  return async <T = unknown>(
    name: string,
    data?: unknown,
    headers?: HeadersInit,
    signal?: AbortSignal,
  ) =>
    decodeKabiroResponse<T>(
      await endpoint(await kabiroFunctionRequest(options.origin, name, data, headers, signal)),
    );
}
