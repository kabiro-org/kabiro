import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer as createViteServer, type ViteDevServer } from "vite";
import { appProxyContext } from "./proxy.ts";

const servers = new Map<string, Promise<ViteDevServer>>();
let servicesPromise: Promise<typeof import("./services.server.ts")> | undefined;
const OPTIMIZE_DEPS =
  "@better-auth/core/env @better-auth/core/error @better-auth/core/utils/string @better-auth/core/utils/url @better-fetch/fetch @tanstack/history @tanstack/router-core @tanstack/router-core/isServer @tanstack/router-core/scroll-restoration-script @tanstack/router-core/ssr/client defu nanostores".split(
    " ",
  );

function developmentServer(basePath: string) {
  const existing = servers.get(basePath);
  if (existing) return existing;
  if (servers.size >= 2) {
    const oldest = servers.keys().next().value;
    if (oldest !== undefined) {
      const evicted = servers.get(oldest);
      servers.delete(oldest);
      void evicted?.then((v) => v.close()).catch(() => {});
    }
  }
  const cacheDir = join(
    tmpdir(),
    "kabiro-vite-cache",
    createHash("sha256").update(basePath).digest("hex"),
  );
  const pending = createViteServer({
    root: fileURLToPath(new URL("../", import.meta.url)),
    configLoader: "native",
    base: `${basePath}/`,
    cacheDir,
    optimizeDeps: { include: OPTIMIZE_DEPS },
    server: { middlewareMode: true, ws: { server }, allowedHosts: true },
  });
  servers.set(basePath, pending);
  void pending.catch(() => {
    if (servers.get(basePath) === pending) servers.delete(basePath);
  });
  return pending;
}

const server = createServer(async (req, res) => {
  try {
    if (req.method === "GET" && (req.url ?? "/").split("?")[0] === "/health") {
      let ok = false;
      if (process.env.DATABASE_URL) {
        try {
          if (!servicesPromise) {
            const pending = import("./services.server.ts");
            servicesPromise = pending;
            void pending.catch(() => {
              if (servicesPromise === pending) servicesPromise = undefined;
            });
          }
          await (await servicesPromise).database.sql`SELECT 1`;
          ok = true;
        } catch {
          /* health check reports unavailable */
        }
      }
      res.writeHead(ok ? 200 : 503, {
        "content-type": "application/json",
        "cache-control": "no-store",
      });
      res.end(JSON.stringify({ status: ok ? "ok" : "unavailable" }));
      return;
    }
    const basePath = appProxyContext(req.headers)?.basePath ?? "";
    const vite = await developmentServer(basePath);
    req.url = basePath + (req.url ?? "/");
    vite.middlewares(req, res, () => res.writeHead(404).end());
  } catch (error) {
    console.error("Development request failed", error);
    if (!res.headersSent) res.writeHead(503);
    res.end();
  }
});

server.on("upgrade", (req) => {
  req.url = (appProxyContext(req.headers)?.basePath ?? "") + (req.url ?? "/");
});
server.listen(Number(process.env.PORT ?? 4300), "0.0.0.0");
for (const sig of ["SIGINT", "SIGTERM"] as const)
  process.once(sig, () => {
    void Promise.allSettled([
      ...[...servers.values()].map(async (v) => (await v).close()),
      ...(servicesPromise ? [servicesPromise.then((m) => m.database.sql.end({ timeout: 2 }))] : []),
    ]).then(() => server.close(() => process.exit()));
  });
