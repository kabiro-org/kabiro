import { existsSync, readdirSync, statSync } from "node:fs";
import { resolve, sep } from "node:path";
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

const ENCODINGS = [
  ["br", /\bbr\b(?!\s*;\s*q\s*=\s*0(?:\.0+)?\b)/, ".br"],
  ["gzip", /\bgzip\b(?!\s*;\s*q\s*=\s*0(?:\.0+)?\b)/, ".gz"],
] as const;

const HTML_HEADERS: ReadonlyArray<readonly [string, string]> = [
  ["cache-control", "no-store, no-transform"],
  ["x-accel-buffering", "no"],
  ["x-content-type-options", "nosniff"],
  ["x-frame-options", "DENY"],
  ["referrer-policy", "strict-origin-when-cross-origin"],
  ["content-security-policy", "frame-ancestors 'none'; base-uri 'self'; object-src 'none'"],
];

type StaticMeta = {
  readonly isFile: boolean;
  readonly br: { path: string; size: number; mtimeMs: number } | null;
  readonly gz: { path: string; size: number; mtimeMs: number } | null;
  readonly raw: { size: number; mtimeMs: number };
};
const staticMetaCache = new Map<string, StaticMeta>();

function statStaticMeta(fullPath: string, cacheable: boolean): StaticMeta | undefined {
  if (cacheable) {
    const hit = staticMetaCache.get(fullPath);
    if (hit) return hit;
  }
  let info: ReturnType<typeof statSync>;
  try {
    info = statSync(fullPath);
    if (!info.isFile()) return undefined;
  } catch {
    return undefined;
  }
  const probe = (ext: string) => {
    const p = `${fullPath}${ext}`;
    if (!existsSync(p)) return null;
    try {
      const s = statSync(p);
      return s.isFile() ? { path: p, size: s.size, mtimeMs: s.mtimeMs } : null;
    } catch {
      return null;
    }
  };
  const meta: StaticMeta = {
    isFile: true,
    raw: { size: info.size, mtimeMs: info.mtimeMs },
    br: probe(".br"),
    gz: probe(".gz"),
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
  const ae = request.headers.has("range")
    ? ""
    : (request.headers.get("accept-encoding") ?? "").toLowerCase();
  const matched = ENCODINGS.find(([key, re]) => re.test(ae) && (key === "br" ? meta.br : meta.gz));
  const encoding = matched ? matched[0] : "identity";
  const variant = encoding === "br" ? meta.br : encoding === "gzip" ? meta.gz : null;
  const servedPath = variant ? variant.path : fullPath;
  const servedSize = variant ? variant.size : meta.raw.size;
  const servedMtime = variant ? variant.mtimeMs : meta.raw.mtimeMs;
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
    const etag = `"${servedSize.toString(16)}-${Math.trunc(servedMtime).toString(16)}-${encoding}"`;
    headers.set("etag", etag);
    const inm = request.headers.get("if-none-match");
    if (inm?.split(",").some((v) => v.trim() === "*" || v.trim().replace(/^W\//, "") === etag))
      return new Response(null, { status: 304, headers });
  }
  headers.set("content-length", String(servedSize));
  return new Response(request.method === "HEAD" ? null : Bun.file(servedPath), { headers });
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
    } catch {
      /* Ignore malformed origins; never emit HSTS on non-HTTPS origins. */
    }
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
    if (fullPath.startsWith(`${root}${sep}`)) {
      const served = serveFile(fullPath, path, request);
      if (served) return served;
    }
    const fallback =
      !/^\/(?:api|internal|_server|assets|src)(?:\/|$)/.test(path) &&
      !path.split("/").at(-1)?.includes(".") &&
      Boolean(request.headers.get("accept")?.includes("text/html"));
    return fallback ? renderHtml(request) : new Response(null, { status: 404 });
  };
}
