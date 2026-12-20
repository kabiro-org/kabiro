import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { Plugin, ProxyOptions } from "vite";
import { kabiroBuildDirectory } from "../../apps/kabiro/src/platform/server/build-directory.js";

function loopbackURL(value: string | undefined): URL {
  const u = new URL(value ?? "");
  const okHost = ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname);
  if (u.protocol !== "http:" || !okHost || u.username || u.password || u.search || u.hash)
    throw new Error("Kabiro development services must use credential-free loopback HTTP URLs");
  return u;
}

function devFnPath(path: string, functions: ReadonlyMap<string, string>) {
  const m = path.match(/^\/_server\/data\/([^/?#]+)(.*)$/);
  if (!m?.[1]) return path;
  try {
    const id: unknown = JSON.parse(Buffer.from(m[1], "base64url").toString("utf8"));
    if (!id || typeof id !== "object" || !("export" in id) || typeof id.export !== "string")
      return path;
    const name = id.export.replace(/_createServerFn_handler$/, "");
    return `${functions.get(name) ?? "/_server/data/unknown-development-function"}${m[2] ?? ""}`;
  } catch {
    return path;
  }
}

export function kabiroDevelopmentProxy(): Plugin {
  return {
    name: "kabiro-local-development",
    apply: "serve",
    async config() {
      const backend = loopbackURL(process.env["KABIRO_DEV_BACKEND_URL"] ?? "http://127.0.0.1:3000");
      try {
        const res = await fetch(new URL("/health/ready", backend), {
          signal: AbortSignal.timeout(3000),
          redirect: "error",
        });
        await res.body?.cancel();
        if (!res.ok) throw new Error("Backend not ready");
      } catch {
        throw new Error(
          "Kabiro development backend is unavailable. Set KABIRO_DEV_BACKEND_URL to its loopback URL.",
        );
      }
      const api: ProxyOptions = {
        target: backend.origin,
        changeOrigin: true,
        configure(proxy) {
          proxy.on("proxyReq", (out, inc) => {
            try {
              if (
                typeof inc.headers.origin === "string" &&
                new URL(inc.headers.origin).origin ===
                  loopbackURL(`http://${inc.headers.host}`).origin
              )
                out.setHeader("origin", backend.origin);
            } catch {
              /* foreign or malformed origin keeps its identity for CSRF rejection */
            }
          });
        },
      };
      const entry: typeof import("../../apps/kabiro/src/start-server") = await import(
        pathToFileURL(resolve(kabiroBuildDirectory(), "server/entry.js")).href
      );
      const fns = new Map(
        Object.entries(entry.kabiroFunctions).map(([n, fn]) => [
          n,
          `/_server/data/${entry.compiledFunctionID(fn)}`,
        ]),
      );
      return {
        server: {
          host: "127.0.0.1",
          proxy: {
            "/api": api,
            "/_server": { ...api, rewrite: (p) => devFnPath(p, fns) },
            "/health": api,
          },
        },
      };
    },
  };
}
