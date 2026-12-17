import { type Dirent, readdirSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { parseKabiroOrigin } from "./http";

// Preload the primary font with the document; module preloads queued ahead of bootstrap under HTTP/1.1.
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

type AssetVariant = {
  readonly file: ReturnType<typeof Bun.file>;
  readonly size: number;
  readonly etag: string;
};
type IndexedAsset = {
  readonly contentType: string;
  readonly cacheControl: string;
  readonly cacheable: boolean;
  readonly raw: AssetVariant;
  readonly br?: AssetVariant;
  readonly gzip?: AssetVariant;
};

const BR_ACCEPTED = /\bbr\b(?!\s*;\s*q\s*=\s*0(?:\.0+)?\b)/;
const GZIP_ACCEPTED = /\bgzip\b(?!\s*;\s*q\s*=\s*0(?:\.0+)?\b)/;

function makeVariant(filePath: string, encoding: string): AssetVariant | undefined {
  try {
    const info = statSync(filePath);
    if (!info.isFile()) return undefined;
    return {
      file: Bun.file(filePath),
      size: info.size,
      etag: `"${info.size.toString(16)}-${Math.trunc(info.mtimeMs).toString(16)}-${encoding}"`,
    };
  } catch {
    return undefined;
  }
}

function buildAssetEntry(
  fullPath: string,
  urlPath: string,
  name: string,
  files: ReadonlySet<string>,
): IndexedAsset | undefined {
  const raw = makeVariant(fullPath, "identity");
  if (!raw) return undefined;
  const br = files.has(`${name}.br`) ? makeVariant(`${fullPath}.br`, "br") : undefined;
  const gzip = files.has(`${name}.gz`) ? makeVariant(`${fullPath}.gz`, "gzip") : undefined;
  const immutable = /\/assets\/[^/]+-[\w-]{8,}\.[a-z0-9]+$/i.test(fullPath);
  const artwork = /^\/(?:art|font-licenses)\//.test(urlPath);
  return {
    contentType: raw.file.type || "application/octet-stream",
    cacheControl: immutable
      ? "public, max-age=31536000, immutable"
      : artwork
        ? "public, max-age=3600, stale-while-revalidate=86400"
        : "no-store",
    cacheable: immutable || artwork,
    raw,
    ...(br ? { br } : {}),
    ...(gzip ? { gzip } : {}),
  };
}

function indexStaticAssets(root: string): Map<string, IndexedAsset> {
  const index = new Map<string, IndexedAsset>();
  const walk = (dir: string, urlPrefix: string) => {
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    const files = new Set(entries.filter((e) => e.isFile()).map((e) => e.name));
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const fullPath = resolve(dir, entry.name);
      const urlPath = `${urlPrefix}/${entry.name}`;
      if (entry.isDirectory()) walk(fullPath, urlPath);
      else if (entry.isFile() && !/\.(?:br|gz)$/.test(entry.name)) {
        const asset = buildAssetEntry(fullPath, urlPath, entry.name, files);
        if (asset) index.set(urlPath, asset);
      }
    }
  };
  walk(root, "");
  return index;
}

const HTML_HEADERS: ReadonlyArray<readonly [string, string]> = [
  ["cache-control", "no-store, no-transform"],
  ["x-accel-buffering", "no"],
  ["x-content-type-options", "nosniff"],
  ["x-frame-options", "DENY"],
  ["referrer-policy", "strict-origin-when-cross-origin"],
  ["content-security-policy", "frame-ancestors 'none'; base-uri 'self'; object-src 'none'"],
];

function applyHtmlHeaders(response: Response, kabiroOrigin: string, pageHint?: string): Response {
  const headers = new Headers(response.headers);
  for (const [k, v] of HTML_HEADERS) headers.set(k, v);
  try {
    if (parseKabiroOrigin(kabiroOrigin).isHttps)
      headers.set("strict-transport-security", "max-age=31536000; includeSubDomains");
  } catch {
    /* Ignore malformed origins; never emit HSTS on non-HTTPS origins. */
  }
  if (pageHint) headers.append("link", pageHint);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function serveIndexedAsset(asset: IndexedAsset, request: Request): Response {
  const ae = request.headers.has("range")
    ? ""
    : (request.headers.get("accept-encoding") ?? "").toLowerCase();
  const [variant, encoding] =
    asset.br && BR_ACCEPTED.test(ae)
      ? ([asset.br, "br"] as const)
      : asset.gzip && GZIP_ACCEPTED.test(ae)
        ? ([asset.gzip, "gzip"] as const)
        : ([asset.raw, "identity"] as const);
  const headers = new Headers({
    "content-type": asset.contentType,
    "cache-control": asset.cacheControl,
    vary: "Accept-Encoding",
    "x-content-type-options": "nosniff",
  });
  if (encoding !== "identity") headers.set("content-encoding", encoding);
  if (asset.cacheable) {
    headers.set("etag", variant.etag);
    const inm = request.headers.get("if-none-match");
    if (
      inm?.split(",").some((v) => v.trim() === "*" || v.trim().replace(/^W\//, "") === variant.etag)
    )
      return new Response(null, { status: 304, headers });
  }
  headers.set("content-length", String(variant.size));
  return new Response(request.method === "HEAD" ? null : variant.file, { headers });
}

export function createStaticAssets(
  directory: string,
  renderPage: (request: Request) => Promise<Response>,
  securityHeaders?: { kabiroOrigin: string; pageHint?: string | undefined },
) {
  const assets = indexStaticAssets(resolve(directory));
  const renderHtml = securityHeaders
    ? async (req: Request) =>
        applyHtmlHeaders(
          await renderPage(req),
          securityHeaders.kabiroOrigin,
          securityHeaders.pageHint,
        )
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
    if (path.split("/").some((p) => p.startsWith(".")) || /\0|\.(?:br|gz)$/.test(path))
      return new Response(null, { status: 404 });
    if (path === "/") return renderHtml(request);
    const asset = assets.get(path);
    if (asset) return serveIndexedAsset(asset, request);
    const fallback =
      !/^\/(?:api|internal|_server|assets|src)(?:\/|$)/.test(path) &&
      !path.split("/").at(-1)?.includes(".") &&
      Boolean(request.headers.get("accept")?.includes("text/html"));
    return fallback ? renderHtml(request) : new Response(null, { status: 404 });
  };
}
