import { configureServerErrors } from "@solidjs/web";
import { configureServerFunctionsServer } from "@solidjs/web/server-functions/server";
import { createStartHandler, defaultStreamHandler } from "@tanstack/solid-start/server";
import { createServerEntry } from "@tanstack/solid-start/server-entry";
import { trustedAppOrigins } from "./auth.ts";
import { applicationBase, scopedAsset } from "./base.ts";
import { exportOtelSpan } from "./otel.ts";
import { appProxyContext } from "./proxy.ts";

configureServerFunctionsServer({ bodySizeLimit: 1_048_576 });
configureServerErrors({
  onError(error, ctx) {
    if (ctx.kind !== "server-function") return;
    const now = Date.now();
    exportOtelSpan({
      name: `server-function ${ctx.functionId ?? "unknown"}`,
      startMs: now,
      endMs: now,
      errorMessage: error instanceof Error ? error.message : String(error),
      attributes: {
        "solid.error.kind": ctx.kind,
        "solid.error.handling": ctx.handling,
        "solid.function.id": ctx.functionId,
      },
    });
  },
});

const handler = createStartHandler({
  handler: defaultStreamHandler,
  transformAssets: { cache: false, transform: ({ url }) => scopedAsset(url, applicationBase()) },
});

function withNoStore(res: Response): Response {
  const apply = (h: Headers) => {
    h.set("cache-control", "no-store, no-transform");
    h.set("x-accel-buffering", "no");
    h.set("x-content-type-options", "nosniff");
    h.set("referrer-policy", "strict-origin-when-cross-origin");
  };
  try {
    apply(res.headers);
    return res;
  } catch {
    const headers = new Headers(res.headers);
    apply(headers);
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  }
}

export default createServerEntry({
  async fetch(request) {
    const proxy = appProxyContext(request.headers);
    const baseURL = process.env.BETTER_AUTH_URL ?? `http://localhost:${process.env.PORT ?? 4300}`;
    const incoming = new URL(request.url);
    const origin = request.headers.get("origin");
    const target =
      proxy?.origin ?? (origin && trustedAppOrigins(baseURL).includes(origin) ? origin : baseURL);
    const url = new URL(target);
    const prefix = proxy?.basePath ?? "";
    const path =
      prefix && incoming.pathname.startsWith(`${prefix}/`)
        ? incoming.pathname.slice(prefix.length)
        : incoming.pathname;
    url.pathname = path.startsWith("/_server/") ? path : prefix + path;
    url.search = incoming.search;
    const startedAt = Date.now();
    const requestId = request.headers.get("x-request-id") ?? crypto.randomUUID();
    const recordErr = (errorMessage: string, status: number) =>
      exportOtelSpan({
        name: `${request.method} ${path}`,
        startMs: startedAt,
        endMs: Date.now(),
        errorMessage,
        attributes: { "http.route": path, "http.response.status_code": status },
      });
    try {
      const res = withNoStore(
        await handler(new Request(url, request), { context: { basePath: prefix, requestId } }),
      );
      if (res.status >= 500) recordErr(`HTTP ${res.status}`, res.status);
      return res;
    } catch (cause) {
      recordErr(cause instanceof Error ? cause.message : String(cause), 500);
      throw cause;
    }
  },
});
