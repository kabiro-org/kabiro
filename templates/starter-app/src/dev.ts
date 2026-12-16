import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import postgres from "postgres";
import { createServer as createViteServer, type ViteDevServer } from "vite";
import { appProxyContext } from "./proxy.ts";

// Vite compiles absolute development module/HMR URLs against its base. Each
// Kabiro mount needs its own module graph; Start owns all application routing.
// Boot lazily on the first real app request and handle /health directly so
// startup probes never spin up an unused root Vite server.
const MAX_VITE_SERVERS = 2;
const servers = new Map<string, Promise<ViteDevServer>>();
let healthSql: ReturnType<typeof postgres> | undefined;

async function checkHealth() {
  const url = process.env.DATABASE_URL;
  if (!url) return false;
  healthSql ??= postgres(url, { max: 1, idle_timeout: 30, onnotice: () => {} });
  try {
    await healthSql`SELECT 1`;
    return true;
  } catch {
    return false;
  }
}

const server = createServer(async (request, response) => {
  try {
    const pathname = (request.url ?? "/").split("?")[0];
    if (request.method === "GET" && pathname === "/health") {
      const ok = await checkHealth();
      response
        .writeHead(ok ? 200 : 503, {
          "content-type": "application/json",
          "cache-control": "no-store",
        })
        .end(JSON.stringify({ status: ok ? "ok" : "unavailable" }));
      return;
    }
    const basePath = appProxyContext(request.headers)?.basePath ?? "";
    const vite = await developmentServer(basePath);
    request.url = basePath + (request.url ?? "/");
    vite.middlewares(request, response, () => response.writeHead(404).end());
  } catch (error) {
    console.error("Development request failed", error);
    if (!response.headersSent) response.writeHead(503);
    response.end();
  }
});

function developmentServer(basePath: string) {
  let pending = servers.get(basePath);
  if (!pending) {
    if (servers.size >= MAX_VITE_SERVERS) {
      const oldestKey = servers.keys().next().value;
      if (oldestKey !== undefined) {
        const evicted = servers.get(oldestKey);
        servers.delete(oldestKey);
        void evicted?.then((vite) => vite.close()).catch(() => {});
      }
    }
    pending = createViteServer({
      root: fileURLToPath(new URL("../", import.meta.url)),
      configLoader: "native",
      base: `${basePath}/`,
      // Store Vite's pre-bundled cache in /tmp so symlinked pre-seeded
      // node_modules stays untouched and /workspace snapshots stay small.
      cacheDir: join(
        tmpdir(),
        "kabiro-vite-cache",
        createHash("sha256").update(basePath).digest("hex"),
      ),
      // These lazily reached auth/router entries otherwise invalidate the
      // decoder chunk during the first successful signup's session refresh.
      optimizeDeps: {
        include: [
          "@better-auth/core/env",
          "@better-auth/core/error",
          "@better-auth/core/utils/string",
          "@better-auth/core/utils/url",
          "@better-fetch/fetch",
          "@tanstack/history",
          "@tanstack/router-core",
          "@tanstack/router-core/isServer",
          "@tanstack/router-core/scroll-restoration-script",
          "@tanstack/router-core/ssr/client",
          "defu",
          "nanostores",
        ],
      },
      server: { middlewareMode: true, ws: { server }, allowedHosts: true },
    });
    servers.set(basePath, pending);
  }
  return pending;
}

server.on("upgrade", (request) => {
  request.url = (appProxyContext(request.headers)?.basePath ?? "") + (request.url ?? "/");
});
server.listen(Number(process.env.PORT ?? 4300), "0.0.0.0");
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.once(signal, () => {
    void Promise.allSettled([
      ...[...servers.values()].map(async (vite) => (await vite).close()),
      ...(healthSql ? [healthSql.end({ timeout: 2 })] : []),
    ]).then(() => server.close(() => process.exit()));
  });
