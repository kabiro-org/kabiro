import type { Page, Route } from "@playwright/test";
import {
  type KabiroProcedureName,
  type KabiroProcedures,
  kabiroProcedures,
} from "../../apps/kabiro/src/platform/rpc/procedures";
import {
  createRpcEndpoint,
  type KabiroServices,
  type ProcedureInput,
  type ProcedureResult,
} from "../../apps/kabiro/src/platform/rpc/server";
import { APIRequestError } from "../../apps/kabiro/src/shared/api-client";
import {
  plainErrorMessage,
  sessionExpiredMessage,
} from "../../apps/kabiro/src/shared/command-error";

type RpcResult<T> = { ok: true; value: T } | { ok: false; status: number; message: string };
type DeepPartial<T> = {
  [K in keyof T]?: T[K] extends (...args: never[]) => unknown
    ? T[K]
    : T[K] extends object
      ? DeepPartial<T[K]>
      : T[K];
};
type ServiceDoubles = DeepPartial<KabiroServices>;
type RpcOutput<N extends KabiroProcedureName> = ProcedureResult<KabiroProcedures[N]>;
type RpcInput<N extends KabiroProcedureName> = ProcedureInput<KabiroProcedures[N]>;

const FIXTURE_SESSION = async () => ({
  user: { id: "owned-browser-fixture" },
  session: { id: "owned-browser-session" },
});

export async function unwrapRpc<T>(call: Promise<RpcResult<T>>): Promise<T> {
  const result = await call;
  if (!result.ok) throw new APIRequestError(result.status, result.message);
  return result.value;
}

class UnmockedProcedureError extends Error {
  constructor() {
    super("Unmocked RPC service method");
  }
}

const SERVICE_KEYS: ReadonlyArray<keyof KabiroServices> = [
  "repositoryMirrors",
  "inbox",
  "planning",
  "releases",
  "usage",
  "models",
  "environments",
  "access",
  "bootstrap",
  "setup",
  "skills",
  "mcp",
  "monitoring",
  "review",
  "attachments",
  "workspaces",
  "knowledge",
  "tickets",
  "delivery",
  "runtime",
  "agent",
  "conversations",
  "systemTopology",
  "sshKeys",
  "sshGateway",
];

function createFallbackServicesProxy(
  target: Record<string, unknown>,
  onUnmocked: () => void,
  topLevel = false,
): Record<string, unknown> {
  const missingProxy = (): unknown =>
    new Proxy(
      () => {
        onUnmocked();
        throw new UnmockedProcedureError();
      },
      {
        get(_t, prop) {
          if (prop === "then") return undefined;
          return missingProxy();
        },
      },
    );
  const base: Record<string, unknown> = topLevel
    ? { ...Object.fromEntries(SERVICE_KEYS.map((k) => [k, undefined])), ...target }
    : target;
  return new Proxy(base, {
    get(obj, prop, receiver) {
      if (typeof prop !== "string" || prop === "then") return undefined;
      if (!(prop in obj) || obj[prop] === undefined) return missingProxy();
      const val = Reflect.get(obj, prop, receiver);
      return val && typeof val === "object"
        ? createFallbackServicesProxy(val as Record<string, unknown>, onUnmocked)
        : val;
    },
  });
}

export function kabiroRpcEndpoint(
  options: Omit<Parameters<typeof createRpcEndpoint>[0], "procedures">,
) {
  return createRpcEndpoint({ ...options, procedures: kabiroProcedures });
}

export async function mockKabiroRpc(page: Page, services: ServiceDoubles) {
  const handler = async (route: Route) => {
    const input = route.request();
    const target = new URL(input.url());
    const name = target.pathname.startsWith("/_rpc/") ? target.pathname.slice("/_rpc/".length) : "";
    if (!name || !Object.hasOwn(kabiroProcedures, name)) return route.fallback();
    const body = input.postDataBuffer();
    let unmocked = false;
    const proxiedServices = createFallbackServicesProxy(
      services as Record<string, unknown>,
      () => {
        unmocked = true;
      },
      true,
    ) as unknown as KabiroServices;
    const endpoint = kabiroRpcEndpoint({
      origin: target.origin,
      services: proxiedServices,
      session: FIXTURE_SESSION,
    });
    const response = await endpoint(
      new Request(target, {
        method: input.method(),
        headers: input.headers(),
        body: body ? new Uint8Array(body).buffer : null,
      }),
    );
    if (unmocked) return route.fallback();
    await route.fulfill({
      status: response.status,
      headers: Object.fromEntries(response.headers),
      body: Buffer.from(await response.arrayBuffer()),
    });
  };
  await page.route("**/_rpc/**", handler);
  return async () => {
    await page.unroute("**/_rpc/**", handler);
  };
}

export async function browserBootstrap(page: Page) {
  const value = await unwrapRpc(browserRpc(page, "getBootstrap", undefined));
  if (!value.session) throw new Error("Owned browser fixture requires an authenticated session");
  return { ...value, session: value.session };
}

export function rpcRequest(
  base: string,
  name: string,
  data?: unknown,
  headers: HeadersInit = {},
  signal?: AbortSignal,
) {
  const h = new Headers(headers);
  if (data !== undefined) h.set("content-type", "application/json");
  if (!h.has("origin")) h.set("origin", base);
  return new Request(`${base}/_rpc/${encodeURIComponent(name)}`, {
    method: "POST",
    headers: h,
    ...(data !== undefined ? { body: JSON.stringify(data) } : {}),
    ...(signal && { signal }),
  });
}

export async function callRpc<N extends KabiroProcedureName>(
  base: string,
  name: N,
  data?: RpcInput<N>,
  headers: HeadersInit = {},
  signal?: AbortSignal,
): Promise<RpcResult<RpcOutput<N>>> {
  const result = await decodeRpcResponse<RpcOutput<N>>(
    await fetch(rpcRequest(base, name, data, headers, signal)),
  );
  if (result === undefined) throw new Error(`Kabiro RPC returned no result: ${name}`);
  return result;
}

export async function browserRpc<N extends KabiroProcedureName>(
  page: Page,
  name: N,
  data?: RpcInput<N>,
): Promise<RpcResult<RpcOutput<N>>> {
  const request = rpcRequest(new URL(page.url()).origin, name, data);
  const body = data !== undefined ? await request.text() : undefined;
  const response = await page.request
    .fetch(request.url, {
      method: request.method,
      headers: Object.fromEntries(request.headers),
      ...(body !== undefined ? { data: body } : {}),
    })
    .catch(() => {
      throw new Error(`Kabiro RPC response is unconfirmed: ${name}`);
    });
  const result = await decodeRpcResponse<RpcOutput<N>>(
    new Response(new Uint8Array(await response.body()).buffer, {
      status: response.status(),
      headers: response.headers(),
    }),
  );
  if (result === undefined) throw new Error("Kabiro RPC returned no result");
  return result;
}

export async function decodeRpcResponse<T>(response: Response): Promise<RpcResult<T> | undefined> {
  if (response.headers.get("x-rpc-unknown") === "true") {
    return {
      ok: false,
      status: 409,
      message:
        "Kabiro was updated. Reload before continuing. An unconfirmed command is not repeated.",
    };
  }
  if (!response.ok) {
    const body = (await response.json().catch(() => undefined)) as { error?: string } | undefined;
    const message =
      response.status === 401 ? sessionExpiredMessage : plainErrorMessage(body?.error ?? "");
    return { ok: false, status: response.status, message };
  }
  const payload = (await response.json().catch(() => undefined)) as { result?: T } | undefined;
  return payload !== undefined ? { ok: true, value: payload.result as T } : undefined;
}
