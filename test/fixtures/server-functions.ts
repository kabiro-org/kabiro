import { readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { APIRequestContext, APIResponse, Page, Route } from "@playwright/test";
import {
  configureServerFunctionsClient,
  decodeResponse as decodeNativeResponse,
  serializeString,
} from "@solidjs/web/server-functions/client";
import ts from "typescript";
import { kabiroBuildDirectory } from "../../apps/kabiro/src/platform/server/build-directory";
import type {
  KabiroFunctionContext,
  KabiroServices,
} from "../../apps/kabiro/src/platform/server-functions/context";
import { APIRequestError } from "../../apps/kabiro/src/shared/api-client";
import { createServerFunctionEndpoint } from "../../apps/kabiro/src/platform/server-functions/endpoint";
import { normalizeServerError } from "../../apps/kabiro/src/platform/server-functions/result";

configureServerFunctionsClient({
  codec: {
    plugins: [
      {
        tag: "$TSR/t/kabiro/APIRequestError",
        test: (v: unknown) => v instanceof APIRequestError,
        parse: {
          sync: (v: APIRequestError, ctx: { parse(x: unknown): unknown }) => ({
            v: ctx.parse({ status: v.status, message: v.message }),
          }),
          async: (v: APIRequestError, ctx: { parse(x: unknown): unknown }) => ({
            v: ctx.parse({ status: v.status, message: v.message }),
          }),
          stream: (v: APIRequestError, ctx: { parse(x: unknown): unknown }) => ({
            v: ctx.parse({ status: v.status, message: v.message }),
          }),
        },
        serialize: () => "",
        deserialize: (node: { v: unknown }, ctx: { deserialize(x: unknown): unknown }) => {
          const data = ctx.deserialize(node.v) as { status: number; message: string };
          return new APIRequestError(data.status, data.message);
        },
      },
      {
        tag: "$TSR/Error",
        test: (v: unknown) => v instanceof Error,
        parse: {
          sync: (v: Error, ctx: { parse(x: unknown): unknown }) =>
            ctx.parse({ message: v.message }),
          async: (v: Error, ctx: { parse(x: unknown): unknown }) =>
            ctx.parse({ message: v.message }),
          stream: (v: Error, ctx: { parse(x: unknown): unknown }) =>
            ctx.parse({ message: v.message }),
        },
        serialize: () => "",
        deserialize: (node: { message: unknown }, ctx: { deserialize(x: unknown): unknown }) =>
          new Error(String(ctx.deserialize(node.message))),
      },
    ] as never,
  },
});

export type TestServerResult<T> =
  { ok: true; value: T } | { ok: false; status: number; message: string };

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

function unwrapExpr(expr: ts.Expression): ts.Expression {
  let cur = expr;
  while (
    ts.isParenthesizedExpression(cur) ||
    ts.isAsExpression(cur) ||
    ts.isSatisfiesExpression(cur) ||
    ts.isNonNullExpression(cur)
  )
    cur = cur.expression;
  return cur;
}

function isServerFnChain(expr: ts.Expression): boolean {
  let cur = unwrapExpr(expr);
  while (ts.isCallExpression(cur)) {
    if (ts.isIdentifier(cur.expression) && cur.expression.text === "createServerFn") return true;
    if (!ts.isPropertyAccessExpression(cur.expression)) return false;
    cur = unwrapExpr(cur.expression.expression);
  }
  return false;
}

function isServiceRoot(expr: ts.Expression): boolean {
  const cur = unwrapExpr(expr);
  if (ts.isIdentifier(cur)) return cur.text === "context" || cur.text === "kabiro";
  return (
    ts.isPropertyAccessExpression(cur) &&
    cur.name.text === "kabiro" &&
    ts.isIdentifier(cur.expression) &&
    cur.expression.text === "context"
  );
}

function serviceFunctionsMap(): Record<string, Record<string, string>> {
  if (cachedServiceFunctions) return cachedServiceFunctions;
  const map: Record<string, Record<string, string>> = {};
  const record = (service: string, fnName: string, method: string) => {
    let entries = map[service];
    if (!entries) {
      entries = {};
      map[service] = entries;
    }
    entries[fnName] ??= method;
  };
  for (const file of readdirSync(serverFunctionsDir).sort()) {
    if (
      !file.endsWith(".ts") ||
      file.endsWith(".test.ts") ||
      /(?:context|entry|endpoint|result)\.ts$/.test(file)
    )
      continue;
    const source = readFileSync(resolve(serverFunctionsDir, file), "utf8");
    const syntax = ts.createSourceFile(
      file,
      source,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    );
    for (const stmt of syntax.statements) {
      if (
        !ts.isVariableStatement(stmt) ||
        !ts.getModifiers(stmt)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
      )
        continue;
      for (const decl of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name) || !decl.initializer || !isServerFnChain(decl.initializer))
          continue;
        const fnName = decl.name.text;
        const walk = (node: ts.Node): void => {
          if (
            ts.isCallExpression(node) &&
            ts.isPropertyAccessExpression(node.expression) &&
            node.expression.name.text === "readBootstrap" &&
            isServiceRoot(node.expression.expression)
          ) {
            record("bootstrap", fnName, "get");
          }
          if (
            ts.isPropertyAccessExpression(node) &&
            ts.isPropertyAccessExpression(node.expression) &&
            isServiceRoot(node.expression.expression)
          ) {
            const service = node.expression.name.text;
            const method = node.name.text;
            if (service !== "kabiro") record(service, fnName, method);
          }
          ts.forEachChild(node, walk);
        };
        walk(decl.initializer);
      }
    }
  }
  cachedServiceFunctions = map;
  return map;
}

const defaultEntryPath = () => resolve(kabiroBuildDirectory(), "server/entry.js");

async function loadCompiledEntry(entrypoint = defaultEntryPath()) {
  const entry: ServerEntry = await import(pathToFileURL(entrypoint).href);
  const functions = Object.entries(entry.kabiroFunctions).map(([name, fn]) => ({
    name,
    id: entry.compiledFunctionID(fn),
  }));
  return { entry, manifest: { functions } };
}

type Manifest = Awaited<ReturnType<typeof loadCompiledEntry>>["manifest"];

function functionName(url: URL, manifest: Manifest) {
  const id = url.pathname.split("/").at(-1) ?? "";
  const compiled = manifest.functions.find((item) => item.id === id);
  if (compiled) return compiled.name;
  try {
    const dev = JSON.parse(Buffer.from(id, "base64url").toString("utf8"));
    const name =
      typeof dev.export === "string"
        ? dev.export.replace(/_createServerFn_handler$/, "")
        : undefined;
    if (manifest.functions.some((item) => item.name === name)) return name;
  } catch {
    /* An unknown ID must remain unknown. */
  }
  return undefined;
}

function resolveCompiledId(manifest: Manifest, name: string) {
  const found = manifest.functions.find((item) => item.name === name);
  if (!found) throw new Error(`Compiled Kabiro function is missing: ${name}`);
  return found.id;
}

export async function compiledKabiroEndpoint(
  options: Omit<Parameters<typeof createServerFunctionEndpoint>[0], "handle">,
  entrypoint = defaultEntryPath(),
) {
  const { entry, manifest } = await loadCompiledEntry(entrypoint);
  const appEntry = defaultEntryPath();
  const callerManifest =
    entrypoint === appEntry ? manifest : (await loadCompiledEntry(appEntry)).manifest;
  const endpoint = createServerFunctionEndpoint({
    ...options,
    handle: async (request, opts) => entry.default.fetch(request, opts),
    functionIDs: entry.functionIDs,
  });
  return (request: Request) => {
    const target = new URL(request.url);
    const name = functionName(target, manifest) ?? functionName(target, callerManifest);
    const found = manifest.functions.find((item) => item.name === name);
    if (found) target.pathname = `/_server/data/${found.id}`;
    const fixtureRequest = new Request(target, request);
    fixtureRequest.headers.delete("x-single-flight");
    return endpoint(fixtureRequest);
  };
}

function controlledFunctionNames(services: ServiceDoubles) {
  const serviceFunctions = serviceFunctionsMap();
  for (const [service, double] of Object.entries(services)) {
    const mapped = new Set<string>(Object.values(serviceFunctions[service] ?? {}));
    const missing = Object.keys(double ?? {}).find((method) => !mapped.has(method));
    if (missing)
      throw new Error(`Controlled fixture has no native function mapping: ${service}.${missing}`);
  }
  return Object.entries(serviceFunctions).flatMap(([service, functions]) =>
    Object.entries(functions).flatMap(([name, method]) => {
      const double = services[service as keyof KabiroServices];
      return double && method in double ? [name] : [];
    }),
  );
}

export async function mockKabiroFunctions(
  page: Page,
  services: ServiceDoubles,
  dropResponse?: (name: string) => boolean,
) {
  const names = new Set(controlledFunctionNames(services));
  const { entry, manifest } = await loadCompiledEntry();
  const baseEndpointOpts = (origin: string) => ({
    origin,
    services: services as KabiroServices,
    session: FIXTURE_SESSION,
    maintenance: async () => false,
  });

  let network: ReturnType<typeof Bun.serve> | undefined;
  let networkOrigin: string | undefined;
  let networkOpening: Promise<ReturnType<typeof Bun.serve>> | undefined;
  page.once("close", () => void network?.stop(true));

  async function createStreamingEndpoint(origin: string) {
    if (network) {
      if (networkOrigin !== origin) throw new Error("Owned stream fixture changed browser origin");
      return network;
    }
    networkOrigin = origin;
    const endpoint = await compiledKabiroEndpoint(baseEndpointOpts(origin));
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
        if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
        const name = functionName(new URL(request.url), manifest);
        if (!name || !names.has(name)) return new Response(null, { status: 404, headers: cors });
        const target = new URL(request.url);
        target.pathname = `/_server/data/${resolveCompiledId(manifest, name)}`;
        const fixtureRequest = new Request(target, request);
        fixtureRequest.headers.delete("x-single-flight");
        const response = await endpoint(fixtureRequest);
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
  }

  function streamingEndpoint(origin: string) {
    if (networkOrigin && networkOrigin !== origin)
      throw new Error("Owned stream fixture changed browser origin");
    networkOrigin = origin;
    if (network) return Promise.resolve(network);
    networkOpening ??= createStreamingEndpoint(origin);
    return networkOpening;
  }

  const handler = async (route: Route) => {
    const input = route.request();
    const target = new URL(input.url());
    const name = functionName(target, manifest);
    if (!name || !names.has(name)) return route.fallback();
    const compiledId = resolveCompiledId(manifest, name);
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
      ...baseEndpointOpts(target.origin),
      handle: async (request, opts) => entry.default.fetch(request, opts),
    });
    const body = input.postDataBuffer();
    target.pathname = `/_server/data/${compiledId}`;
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

export const mockUsageFunctions = (
  page: Page,
  usage: KabiroFunctionContext["usage"],
  dropResponse?: () => boolean,
) => mockKabiroFunctions(page, { usage }, dropResponse);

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
  const { manifest } = await loadCompiledEntry();
  const id = resolveCompiledId(manifest, name);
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

export function browserFunction<N extends BufferedFunctionName>(
  page: Page,
  name: N,
  data?: FunctionInput<N>,
): Promise<FunctionResult<N>> {
  return requestFunction(page.request, name, data, new URL(page.url()).origin);
}

async function requestFunction<N extends BufferedFunctionName>(
  client: APIRequestContext,
  name: N,
  data: FunctionInput<N> | undefined,
  base = process.env["KABIRO_BROWSER_BASE_URL"] ?? "http://127.0.0.1:3000",
): Promise<FunctionResult<N>> {
  const request = await kabiroFunctionRequest(base, name, data);
  const response: Pick<APIResponse, "body" | "status" | "headers"> = await client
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
  if (
    response.status === 401 ||
    response.status === 403 ||
    response.status === 404 ||
    response.status === 405
  ) {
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
      const normalized = normalizeServerError(value.error);
      const status =
        normalized &&
        typeof normalized === "object" &&
        "status" in normalized &&
        typeof normalized.status === "number"
          ? normalized.status
          : 500;
      const message =
        normalized instanceof Error ? normalized.message : String(normalized ?? "Request failed");
      return { ok: false, status, message };
    }
    if (value !== undefined) return { ok: true, value: value.result as T };
    return undefined;
  } catch (cause) {
    const normalized = normalizeServerError(cause);
    if (normalized instanceof APIRequestError)
      return { ok: false, status: normalized.status, message: normalized.message };
    throw normalized;
  }
}

export async function kabiroFunctionMatcher(name: string) {
  const { manifest } = await loadCompiledEntry();
  resolveCompiledId(manifest, name);
  return (url: URL) => functionName(url, manifest) === name;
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
