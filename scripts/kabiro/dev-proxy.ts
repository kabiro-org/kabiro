import type { IncomingMessage } from "node:http";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { Plugin, ProxyOptions } from "vite";
import { kabiroBuildDirectory } from "../../apps/kabiro/src/platform/server/build-directory.js";

async function backendFunctionPaths() {
  const entry: typeof import("../../apps/kabiro/src/start-server") = await import(
    pathToFileURL(resolve(kabiroBuildDirectory(), "server/entry.js")).href
  );
  return new Map(
    Object.entries(entry.kabiroFunctions).map(([name, fn]) => [
      name,
      `/_server/data/${entry.compiledFunctionID(fn)}`,
    ]),
  );
}

// Start intentionally uses file/export IDs in dev and opaque compiled IDs in
// production. Forward to the existing host using its compiler-produced identity.
// Never import a path supplied in a request or derive a production function hash.
export function developmentFunctionPath(path: string, functions: ReadonlyMap<string, string>) {
  const match = path.match(/^\/_server\/data\/([^/?#]+)(.*)$/);
  if (!match?.[1]) return path;
  try {
    const identity: unknown = JSON.parse(Buffer.from(match[1], "base64url").toString("utf8"));
    if (!identity || typeof identity !== "object" || !("export" in identity)) return path;
    if (typeof identity.export !== "string") return path;
    const name = identity.export.replace(/_createServerFn_handler$/, "");
    const target = functions.get(name) ?? "/_server/data/unknown-development-function";
    return `${target}${match[2] ?? ""}`;
  } catch {
    return path;
  }
}

function loopbackURL(value: string) {
  const url = new URL(value);
  if (
    url.protocol !== "http:" ||
    !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new Error("Kabiro development services must use credential-free loopback HTTP URLs");
  return url;
}

function requestOrigin(request: IncomingMessage) {
  return loopbackURL(`http://${request.headers.host}`).origin;
}

function ownOrigin(request: IncomingMessage) {
  try {
    return (
      typeof request.headers.origin === "string" &&
      new URL(request.headers.origin).origin === requestOrigin(request)
    );
  } catch {
    return false;
  }
}

export function kabiroDevelopmentProxy(): Plugin {
  let backend: URL;
  const zeroPrefix = "/__kabiro_zero";
  return {
    name: "kabiro-local-development",
    apply: "serve",
    async config() {
      backend = loopbackURL(process.env["KABIRO_DEV_BACKEND_URL"] ?? "http://127.0.0.1:3000");
      let zero: URL;
      try {
        const response = await fetch(new URL("/health/ready", backend), {
          signal: AbortSignal.timeout(3000),
          redirect: "error",
        });
        const readiness: unknown = await response.json();
        if (
          !response.ok ||
          !readiness ||
          typeof readiness !== "object" ||
          !("planningCacheURL" in readiness) ||
          typeof readiness.planningCacheURL !== "string"
        )
          throw new Error("Missing planning service");
        zero = loopbackURL(readiness.planningCacheURL);
      } catch {
        throw new Error(
          "Kabiro development backend is unavailable. Run bun run connect before bun run dev, or set KABIRO_DEV_BACKEND_URL to its loopback URL.",
        );
      }
      const api: ProxyOptions = {
        target: backend.origin,
        changeOrigin: true,
        configure(proxy) {
          proxy.on("proxyReq", (outgoing, incoming) => {
            // Only translate requests from this frontend. Foreign origins keep
            // their identity and are rejected by Kabiro's existing CSRF fence.
            if (ownOrigin(incoming)) outgoing.setHeader("origin", backend.origin);
          });
        },
      };
      const functions = await backendFunctionPaths();
      const nativeFunctions: ProxyOptions = {
        ...api,
        rewrite: (path) => developmentFunctionPath(path, functions),
      };
      const planning: ProxyOptions = {
        target: zero.origin,
        ws: true,
        rewrite: (path) => path.slice(zeroPrefix.length) || "/",
        configure(proxy) {
          proxy.on("proxyReqWs", (outgoing, incoming, socket) => {
            if (!ownOrigin(incoming)) {
              outgoing.destroy();
              socket.destroy();
              return;
            }
            // Zero forwards the WebSocket origin to Kabiro's mutation hook.
            outgoing.setHeader("origin", backend.origin);
          });
        },
      };
      return {
        server: {
          host: "127.0.0.1",
          proxy: {
            "/api": api,
            "/_server": nativeFunctions,
            "/health": api,
            [zeroPrefix]: planning,
          },
        },
      };
    },
  };
}
