import { existsSync, readdirSync, statSync } from "node:fs";
import { resolve, sep } from "node:path";
import { acceptsEncoding, negotiateEncoding } from "./compression";
import { parseKabiroOrigin } from "./http";

export function createPageHint(clientDirectory: string) {
  try {
    const font = readdirSync(resolve(clientDirectory, "assets")).find((f) =>
      /^inter-latin-wght-normal-[\w-]{8,}\.woff2$/.test(f),
    );
    return font
      ? `</assets/${font}>; rel=preload; as=font; type="font/woff2"; crossorigin`
      : undefined;
  } catch {
    return undefined;
  }
}

const HTML_HEADERS: ReadonlyArray<readonly [string, string]> = [
  ["cache-control", "no-store, no-transform"],
  ["x-accel-buffering", "no"],
  ["x-content-type-options", "nosniff"],
  ["x-frame-options", "DENY"],
  ["referrer-policy", "strict-origin-when-cross-origin"],
  ["content-security-policy", "frame-ancestors 'none'; base-uri 'self'; object-src 'none'"],
];

type FileVariant = { path: string; size: number; mtimeMs: number };
type StaticMeta = { raw: FileVariant; br: FileVariant | null; gz: FileVariant | null };
const staticMetaCache = new Map<string, StaticMeta>();

function statVariant(path: string): FileVariant | null {
  if (!existsSync(path)) return null;
  try {
    const s = statSync(path);
    return s.isFile() ? { path, size: s.size, mtimeMs: s.mtimeMs } : null;
  } catch {
    return null;
  }
}

function statStaticMeta(fullPath: string, cacheable: boolean): StaticMeta | undefined {
  if (cacheable) {
    const hit = staticMetaCache.get(fullPath);
    if (hit) return hit;
  }
  const raw = statVariant(fullPath);
  if (!raw) return undefined;
  const meta: StaticMeta = {
    raw,
    br: statVariant(`${fullPath}.br`),
    gz: statVariant(`${fullPath}.gz`),
  };
  if (cacheable) {
    if (staticMetaCache.size >= 512) {
      const oldest = staticMetaCache.keys().next().value;
      if (oldest !== undefined) staticMetaCache.delete(oldest);
    }
    staticMetaCache.set(fullPath, meta);
  }
  return meta;
}

function serveFile(fullPath: string, urlPath: string, request: Request): Response | undefined {
  const immutable = /\/assets\/[^/]+-[\w-]{8,}\.[a-z0-9]+$/i.test(fullPath);
  const artwork = /^\/(?:art|font-licenses)\//.test(urlPath) || urlPath === "/favicon.svg";
  const meta = statStaticMeta(fullPath, immutable || artwork);
  if (!meta) return undefined;
  const ae = request.headers.has("range") ? null : request.headers.get("accept-encoding");
  const encoding =
    negotiateEncoding(ae, false) === "br" && meta.br
      ? "br"
      : acceptsEncoding(ae, "gzip") && meta.gz
        ? "gzip"
        : "identity";
  const served =
    encoding === "br"
      ? (meta.br as FileVariant)
      : encoding === "gzip"
        ? (meta.gz as FileVariant)
        : meta.raw;
  const headers = new Headers({
    "content-type": Bun.file(fullPath).type || "application/octet-stream",
    "cache-control": immutable
      ? "public, max-age=31536000, immutable"
      : artwork
        ? "public, max-age=3600, stale-while-revalidate=86400"
        : "no-store",
    vary: "Accept-Encoding",
    "x-content-type-options": "nosniff",
  });
  if (encoding !== "identity") headers.set("content-encoding", encoding);
  if (immutable || artwork) {
    const etag = `"${served.size.toString(16)}-${Math.trunc(served.mtimeMs).toString(16)}-${encoding}"`;
    headers.set("etag", etag);
    const inm = request.headers.get("if-none-match");
    if (inm?.split(",").some((v) => v.trim() === "*" || v.trim().replace(/^W\//, "") === etag))
      return new Response(null, { status: 304, headers });
  }
  headers.set("content-length", String(served.size));
  return new Response(request.method === "HEAD" ? null : Bun.file(served.path), { headers });
}

export function createStaticAssets(
  directory: string,
  renderPage: (request: Request) => Promise<Response>,
  securityHeaders?: { kabiroOrigin: string; pageHint?: string | undefined },
) {
  const root = resolve(directory);
  let isHttps = false;
  if (securityHeaders) {
    try {
      isHttps = parseKabiroOrigin(securityHeaders.kabiroOrigin).isHttps;
    } catch {}
  }
  const renderHtml = securityHeaders
    ? async (req: Request) => {
        const res = await renderPage(req);
        const headers = new Headers(res.headers);
        for (const [k, v] of HTML_HEADERS) headers.set(k, v);
        if (isHttps)
          headers.set("strict-transport-security", "max-age=31536000; includeSubDomains");
        if (securityHeaders.pageHint) headers.append("link", securityHeaders.pageHint);
        return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
      }
    : renderPage;

  return async (request: Request): Promise<Response> => {
    if (request.method !== "GET" && request.method !== "HEAD")
      return new Response(null, { status: 405, headers: { allow: "GET, HEAD" } });
    let path: string;
    try {
      path = decodeURIComponent(new URL(request.url).pathname);
    } catch {
      return new Response(null, { status: 404 });
    }
    if (
      path.split("/").some((p) => p === ".." || p.startsWith(".")) ||
      /\0|\.(?:br|gz)$/.test(path)
    )
      return new Response(null, { status: 404 });
    if (path === "/") return renderHtml(request);
    const fullPath = resolve(root, `.${path}`);
    const served = fullPath.startsWith(`${root}${sep}`)
      ? serveFile(fullPath, path, request)
      : undefined;
    if (served) return served;
    const fallback =
      !/^\/(?:api|internal|_server|assets|src)(?:\/|$)/.test(path) &&
      !path.split("/").at(-1)?.includes(".") &&
      Boolean(request.headers.get("accept")?.includes("text/html"));
    return fallback ? renderHtml(request) : new Response(null, { status: 404 });
  };
}
