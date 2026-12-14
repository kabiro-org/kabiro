import { readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { APIRequestContext, APIResponse, Page, Route } from "@playwright/test";
import {
  decodeResponse as decodeNativeResponse,
  serializeString,
} from "@solidjs/web/server-functions/client";
import { streamConversation } from "../../apps/kabiro/src/agents/conversations/client";
import { kabiroBuildDirectory } from "../../apps/kabiro/src/platform/server/build-directory";
import type {
  KabiroFunctionContext,
  KabiroServices,
} from "../../apps/kabiro/src/platform/server-functions/context";
import { createServerFunctionEndpoint } from "../../apps/kabiro/src/platform/server-functions/endpoint";
import {
  type ServerResult,
  serverCall,
} from "../../apps/kabiro/src/platform/server-functions/result";

const serverFunctionsDir = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../apps/kabiro/src/platform/server-functions",
);
let cachedServiceFunctions: Record<string, Record<string, string>> | undefined;

// Derive service-method -> server-function mapping directly from authored server-function modules.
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
      /(?:context|entry|endpoint|result|shared-reads|client-transport)\.ts$/.test(file)
    )
      continue;
    const source = readFileSync(resolve(serverFunctionsDir, file), "utf8");
    for (const block of source.split(/(?=^export const \w+\s*=\s*createServerFn)/m).slice(1)) {
      const fnName = /^export const (\w+)/.exec(block)?.[1];
      if (!fnName) continue;
      if (/\b(?:context|kabiro)\.readBootstrap\s*\(/.test(block))
        record("bootstrap", fnName, "get");
      for (const [, service, method] of block.matchAll(
        /\b(?:context|kabiro)\.(\w+)\??\.(\w+)\b/g,
      )) {
        if (service && method && service !== "kabiro") record(service, fnName, method);
      }
    }
  }
  cachedServiceFunctions = map;
  return map;
}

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
type FunctionResult<N extends FunctionName> = ServerResult<Awaited<ReturnType<Functions[N]>>>;

// Each build uses its compiler-produced entry and function identities.
// Development references resolve by name; opaque hashes are never guessed.
export async function compiledKabiroEndpoint(
  options: Omit<Parameters<typeof createServerFunctionEndpoint>[0], "handle" | "publicFunctionIDs">,
  entrypoint = resolve(kabiroBuildDirectory(), "server/entry.js"),
) {
  const entry: typeof import("../../apps/kabiro/src/start-server") = await import(
    pathToFileURL(entrypoint).href
  );
  const manifest = compiledManifest(entry);
  const applicationEntry = resolve(kabiroBuildDirectory(), "server/entry.js");
  const callerManifest =
    entrypoint === applicationEntry
      ? manifest
      : compiledManifest(await import(pathToFileURL(applicationEntry).href));
  const endpoint = createServerFunctionEndpoint({
    ...options,
    handle: async (request, options) => entry.default.fetch(request, options),
    publicFunctionIDs: entry.publicFunctionIDs,
    functionIDs: entry.functionIDs,
  });
  return (request: Request) => {
    const target = new URL(request.url);
    // Browser calls identify this component build; direct fixture calls identify
    // the application build. Both must name an actual compiler-produced function.
    const name = functionName(target, manifest) ?? functionName(target, callerManifest);
    const found = manifest.functions.find((item: { name: string }) => item.name === name);
    if (found) target.pathname = `/_server/data/${found.id}`;
    const fixtureRequest = new Request(target, request);
    // A component page has no Start Router to receive a route flight.
    // Keep the native function wire, as in mockKabiroFunctions below.
    fixtureRequest.headers.delete("x-single-flight");
    return endpoint(fixtureRequest);
  };
}

// UI fixtures use the actual compiled functions and wire encoder, injecting
// only service doubles. Unspecified functions go to the real owned server.
function controlledFunctionNames(services: ServiceDoubles) {
  const serviceFunctions = serviceFunctionsMap();
  for (const [service, double] of Object.entries(services)) {
    const functions = serviceFunctions[service];
    const mapped = new Set<string>(Object.values(functions ?? {}));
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
  const names = controlledFunctionNames(services);
  const entryURL = pathToFileURL(resolve(kabiroBuildDirectory(), "server/entry.js")).href;
  const entry: typeof import("../../apps/kabiro/src/start-server") = await import(entryURL);
  const manifest = compiledManifest(entry);
  let network: ReturnType<typeof Bun.serve> | undefined;
  let networkOrigin: string | undefined;
  let networkOpening: Promise<ReturnType<typeof Bun.serve>> | undefined;
  page.once("close", () => {
    void network?.stop(true);
  });
  async function createStreamingEndpoint(origin: string) {
    if (network) {
      if (networkOrigin !== origin) throw new Error("Owned stream fixture changed browser origin");
      return network;
    }
    networkOrigin = origin;
    const endpoint = await compiledKabiroEndpoint({
      origin,
      services: services as KabiroServices,
      session: async () => ({
        user: { id: "owned-browser-fixture" },
        session: { id: "owned-browser-session" },
      }),
      maintenance: async () => false,
      requireFresh: async () => {},
    });
    network = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 180,
      async fetch(request) {
        const cors = {
          "access-control-allow-origin": origin,
          "access-control-allow-credentials": "true",
          "access-control-allow-private-network": "true",
          "access-control-allow-methods": "POST, OPTIONS",
          "access-control-allow-headers":
            "content-type, x-server-function-format, x-server-function-id",
        };
        if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
        const name = functionName(new URL(request.url), manifest);
        if (!name || !names.includes(name))
          return new Response(null, { status: 404, headers: cors });
        const compiled = manifest.functions.find((item) => item.name === name);
        if (!compiled) throw new Error("Compiled streaming function is missing");
        const target = new URL(request.url);
        target.pathname = `/_server/data/${compiled.id}`;
        const fixtureRequest = new Request(target, request);
        fixtureRequest.headers.delete("x-single-flight");
        const response = await endpoint(fixtureRequest);
        // This controlled failure is after the named service has admitted its
        // work, not a second dispatch or a JSON/SSE compatibility encoder.
        if (dropResponse?.(name)) {
          await response.body?.cancel().catch(() => {});
          return new Response(null, { status: 502, headers: cors });
        }
        const headers = new Headers(response.headers);
        for (const [key, value] of Object.entries(cors)) headers.set(key, value);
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
    const name = functionName(new URL(route.request().url()), manifest);
    if (!name || !names.includes(name)) return route.fallback();
    // Isolated Vite fixtures use another root and therefore another function
    // hash. Resolve the same named function in this proof's compiled manifest.
    const compiled = manifest.functions.find((item: { name: string }) => item.name === name);
    if (!compiled) throw new Error(`Compiled fixture function is missing: ${name}`);
    const input = route.request();
    if (
      name === "getAgentActivity" ||
      name === "sendConversationMessage" ||
      name === "observeConversationTurn"
    ) {
      // Playwright fulfilment buffers a body. Use a real native streaming
      // listener so provisional text, cancellation and reconnect remain real.
      const origin = new URL(input.url()).origin;
      const server = await streamingEndpoint(origin);
      const headers = await input.allHeaders();
      delete headers["host"];
      // DevTools URL overrides can otherwise taint Origin on the cross-port
      // hop. Preserve the authenticated native invocation's original origin.
      return route.continue({
        url: new URL(new URL(input.url()).pathname, server.url).href,
        headers: { ...headers, origin },
      });
    }
    const endpoint = createServerFunctionEndpoint({
      origin: new URL(input.url()).origin,
      services: services as KabiroServices,
      session: async () => ({
        user: { id: "owned-browser-fixture" },
        session: { id: "owned-browser-session" },
      }),
      maintenance: async () => false,
      requireFresh: async () => {},
      handle: async (request, options) => entry.default.fetch(request, options),
      publicFunctionIDs: entry.publicFunctionIDs,
    });
    const body = input.postDataBuffer();
    const target = new URL(input.url());
    target.pathname = `/_server/data/${compiled.id}`;
    // Component fixtures deliberately have no Start Router. Test the real
    // function wire without requesting a route refresh that cannot be consumed.
    // Full Kabiro browser journeys retain the native router flight protocol.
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

export function conversationCommand(
  base: string,
  projectID: string,
  input: NonNullable<Parameters<Functions["sendConversationMessage"]>[0]>["data"][1],
  headers: HeadersInit = {},
  signal?: AbortSignal,
) {
  return streamConversation(
    (wire) =>
      serverCall(
        callKabiroFunction(base, "sendConversationMessage", [projectID, input], headers, wire),
      ),
    { signal },
    () => {},
  );
}

export function mockUsageFunctions(
  page: Page,
  usage: KabiroFunctionContext["usage"],
  dropResponse?: () => boolean,
) {
  return mockKabiroFunctions(page, { usage }, dropResponse);
}

export async function browserBootstrap(page: Page) {
  const value = await serverCall(browserFunction(page, "getBootstrap", []));
  if (!value.session) throw new Error("Owned browser fixture requires an authenticated session");
  return { ...value, session: value.session };
}

export async function authenticatedBootstrap(base: string, headers: HeadersInit) {
  const value = await serverCall(callKabiroFunction(base, "getBootstrap", [], headers));
  if (!value.session) throw new Error("Owned Kabiro fixture requires an authenticated session");
  return { ...value, session: value.session };
}

// Use the compiler's manifest and native argument serializer in non-browser
// controller/live lanes too. IDs and the wire representation are not fixtures.
export async function kabiroFunctionRequest(
  base: string,
  name: string,
  args: unknown[],
  headers: HeadersInit = {},
  signal?: AbortSignal,
) {
  const compiled: typeof import("../../apps/kabiro/src/start-server") = await import(
    pathToFileURL(resolve(kabiroBuildDirectory(), "server/entry.js")).href
  );
  const manifest = compiledManifest(compiled);
  const entry = manifest.functions.find((value: { name: string }) => value.name === name);
  if (!entry) throw new Error(`Compiled Kabiro function is missing: ${name}`);
  const requestHeaders = new Headers(headers);
  requestHeaders.set("content-type", "text/plain");
  requestHeaders.set("x-server-function-format", "0");
  if (!requestHeaders.has("origin")) requestHeaders.set("origin", base);
  return new Request(`${base}/_server/data/${entry.id}`, {
    method: "POST",
    headers: requestHeaders,
    body: await serializeString([{ method: "POST", data: args }]),
    ...(signal ? { signal } : {}),
  });
}

export async function callKabiroFunction<N extends FunctionName>(
  base: string,
  name: N,
  args: NonNullable<Parameters<Functions[N]>[0]>["data"],
  headers: HeadersInit = {},
  signal?: AbortSignal,
): Promise<FunctionResult<N>> {
  const result = await decodeKabiroResponse<FunctionResult<N>>(
    await fetch(
      await kabiroFunctionRequest(base, name, args, headers, signal),
      // Native synchronous checkpoints can exceed Bun's five-minute socket
      // idle timer. Let the lifecycle owner finish; an explicit caller signal
      // still cancels transport, and an uncertain result is never redispatched.
      name === "stopRuntimeAttempt" ? { timeout: false } : undefined,
    ),
  );
  if (result === undefined) throw new Error(`Kabiro function returned no result: ${name}`);
  return result as FunctionResult<N>;
}

export function browserFunction<N extends BufferedFunctionName>(
  page: Page,
  name: N,
  args: NonNullable<Parameters<Functions[N]>[0]>["data"],
): Promise<FunctionResult<N>> {
  return requestFunction(page.request, name, args, new URL(page.url()).origin);
}

async function requestFunction<N extends BufferedFunctionName>(
  client: APIRequestContext,
  name: N,
  args: NonNullable<Parameters<Functions[N]>[0]>["data"],
  base = process.env["KABIRO_BROWSER_BASE_URL"] ?? "http://127.0.0.1:3000",
): Promise<FunctionResult<N>> {
  const request = await kabiroFunctionRequest(base, name, args);
  const response = await client
    .fetch(request.url, {
      method: request.method,
      headers: Object.fromEntries(request.headers),
      data: await request.text(),
    })
    .catch(() => {
      // Playwright transport errors include the complete request headers.
      // Retain the unconfirmed outcome without publishing session credentials.
      throw new Error(`Kabiro function response is unconfirmed: ${name}`);
    });
  return decodeBrowserFunction<FunctionResult<N>>(response);
}

async function decodeBrowserFunction<T>(
  response: Pick<APIResponse, "body" | "status" | "headers">,
): Promise<T> {
  const result = await decodeKabiroResponse<T>(
    new Response(new Uint8Array(await response.body()).buffer, {
      status: response.status(),
      headers: response.headers(),
    }),
  );
  if (result === undefined) throw new Error("Kabiro function returned no result");
  return result as T;
}

function compiledManifest(entry: typeof import("../../apps/kabiro/src/start-server")) {
  return {
    functions: Object.entries(entry.kabiroFunctions).map(([name, fn]) => ({
      name,
      id: entry.compiledFunctionID(fn),
    })),
  };
}
function functionName(url: URL, manifest: ReturnType<typeof compiledManifest>) {
  const id = url.pathname.split("/").at(-1) ?? "";
  const compiled = manifest.functions.find((item) => item.id === id);
  if (compiled) return compiled.name;
  // Start uses file/export identities in development, even in an isolated Vite root.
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
export async function decodeKabiroResponse<T>(response: Response): Promise<T | undefined> {
  const value = await decodeNativeResponse<{ result?: T; error?: unknown }>(response);
  if (value?.error) throw value.error;
  return value?.result;
}

export async function kabiroFunctionMatcher(name: string) {
  const entry: typeof import("../../apps/kabiro/src/start-server") = await import(
    pathToFileURL(resolve(kabiroBuildDirectory(), "server/entry.js")).href
  );
  const manifest = compiledManifest(entry);
  if (!manifest.functions.some((fn) => fn.name === name))
    throw new Error(`Compiled Kabiro function is missing: ${name}`);
  return (url: URL) => functionName(url, manifest) === name;
}

export async function kabiroFunctionMatches(url: string, name: string) {
  return (await kabiroFunctionMatcher(name))(new URL(url));
}

export async function createCompiledCaller(
  options: Omit<Parameters<typeof createServerFunctionEndpoint>[0], "handle" | "publicFunctionIDs">,
  entrypoint?: string,
) {
  const endpoint = await compiledKabiroEndpoint(options, entrypoint);
  return async <T = unknown>(
    name: string,
    args: unknown[],
    headers?: HeadersInit,
    signal?: AbortSignal,
  ) =>
    decodeKabiroResponse<T>(
      await endpoint(await kabiroFunctionRequest(options.origin, name, args, headers, signal)),
    );
}
