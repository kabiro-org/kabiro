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

function createFallbackServicesProxy(
  target: Record<string, unknown>,
  onUnmocked: () => void,
): Record<string, unknown> {
  const missing = (): unknown =>
    new Proxy(
      () => {
        onUnmocked();
        throw new APIRequestError(501, "Unmocked RPC service method");
      },
      { get: (_t, prop) => (prop === "then" ? undefined : missing()) },
    );
  return new Proxy(target, {
    get(obj, prop) {
      if (typeof prop !== "string" || prop === "then") return undefined;
      if (!(prop in obj) || obj[prop] === undefined) return missing();
      const val = Reflect.get(obj, prop, obj);
      return val && typeof val === "object"
        ? createFallbackServicesProxy(val as Record<string, unknown>, onUnmocked)
        : val;
    },
  });
}

export const kabiroRpcEndpoint = (
  options: Omit<Parameters<typeof createRpcEndpoint>[0], "procedures">,
) => createRpcEndpoint({ ...options, procedures: kabiroProcedures });

export async function mockKabiroRpc(page: Page, services: DeepPartial<KabiroServices>) {
  const handler = async (route: Route) => {
    const input = route.request();
    const target = new URL(input.url());
    const name = target.pathname.startsWith("/_rpc/") ? target.pathname.slice(6) : "";
    if (!name || !Object.hasOwn(kabiroProcedures, name)) return route.fallback();
    let unmocked = false;
    const endpoint = kabiroRpcEndpoint({
      origin: target.origin,
      services: createFallbackServicesProxy(services as Record<string, unknown>, () => {
        unmocked = true;
      }) as unknown as KabiroServices,
      session: FIXTURE_SESSION,
    });
    const body = input.postDataBuffer();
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
  return () => page.unroute("**/_rpc/**", handler);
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
    ...(data !== undefined && { body: JSON.stringify(data) }),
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
  const req = rpcRequest(new URL(page.url()).origin, name, data);
  const res = await page.request
    .fetch(req.url, {
      method: req.method,
      headers: Object.fromEntries(req.headers),
      ...(data !== undefined && { data: await req.text() }),
    })
    .catch(() => {
      throw new Error(`Kabiro RPC response is unconfirmed: ${name}`);
    });
  const result = await decodeRpcResponse<RpcOutput<N>>(
    new Response(new Uint8Array(await res.body()).buffer, {
      status: res.status(),
      headers: res.headers(),
    }),
  );
  if (result === undefined) throw new Error("Kabiro RPC returned no result");
  return result;
}

export async function decodeRpcResponse<T>(response: Response): Promise<RpcResult<T> | undefined> {
  if (response.headers.get("x-rpc-unknown") === "true")
    return {
      ok: false,
      status: 409,
      message:
        "Kabiro was updated. Reload before continuing. An unconfirmed command is not repeated.",
    };
  if (!response.ok) {
    const body = (await response.json().catch(() => undefined)) as { error?: string } | undefined;
    return {
      ok: false,
      status: response.status,
      message:
        response.status === 401 ? sessionExpiredMessage : plainErrorMessage(body?.error ?? ""),
    };
  }
  const payload = (await response.json().catch(() => undefined)) as { result?: T } | undefined;
  return payload !== undefined ? { ok: true, value: payload.result as T } : undefined;
}
