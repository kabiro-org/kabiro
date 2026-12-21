import type { Plugin, ProxyOptions } from "vite";

function loopbackURL(value: string | undefined): URL {
  const u = new URL(value ?? "");
  const okHost = ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname);
  if (u.protocol !== "http:" || !okHost || u.username || u.password || u.search || u.hash)
    throw new Error("Kabiro development services must use credential-free loopback HTTP URLs");
  return u;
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
      return {
        server: {
          host: "127.0.0.1",
          proxy: {
            "/api": api,
            "/_rpc": api,
            "/health": api,
          },
        },
      };
    },
  };
}
