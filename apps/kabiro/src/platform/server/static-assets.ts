import { type Dirent, readdirSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { parseKabiroOrigin } from "./http";

// The primary font is otherwise discovered only after the desktop renders, so
// text swaps late. The Link header starts that download with the document.
// Module preloads were measured and rejected: under HTTP/1.1's six connections
// they queued ahead of the bootstrap call.
export function createPageHint(clientDirectory: string) {
  let files: string[] = [];
  try {
    files = readdirSync(resolve(clientDirectory, "assets"));
  } catch {
    return undefined;
  }
  const font = files.find((file) => /^inter-latin-wght-normal-[\w-]{8,}\.woff2$/.test(file));
  const link = font
    ? `</assets/${font}>; rel=preload; as=font; type="font/woff2"; crossorigin`
    : undefined;
  return link;
}

type AcceptedEncodings = {
  br: number;
  gzip: number;
  identity: number;
};

function parseEncodingQ(params: string): number {
  for (const option of params.split(";")) {
    const opt = option.trim();
    if (!opt.startsWith("q=")) continue;
    const parsed = Number(opt.slice(2));
    return Number.isFinite(parsed) && parsed >= 0 && parsed <= 1 ? parsed : 0;
  }
  return 1;
}

function parseAcceptEncoding(header: string | null): AcceptedEncodings {
  if (!header) return { br: 0, gzip: 0, identity: 1 };
  const weights: Partial<Record<"br" | "gzip" | "identity" | "*", number>> = {};
  for (const entry of header.split(",")) {
    const trimmed = entry.trim().toLowerCase();
    if (!trimmed) continue;
    const semi = trimmed.indexOf(";");
    const encoding = semi === -1 ? trimmed : trimmed.slice(0, semi).trim();
    if (encoding === "br" || encoding === "gzip" || encoding === "identity" || encoding === "*") {
      weights[encoding] = semi === -1 ? 1 : parseEncodingQ(trimmed.slice(semi + 1));
    }
  }
  return {
    br: weights.br ?? weights["*"] ?? 0,
    gzip: weights.gzip ?? weights["*"] ?? 0,
    identity: weights.identity ?? weights["*"] ?? 1,
  };
}

function decodeRequestPath(url: string): string | null {
  try {
    return decodeURIComponent(new URL(url).pathname);
  } catch {
    return null;
  }
}

function isHiddenOrCompressedPath(path: string): boolean {
  return path.split("/").some((part) => part.startsWith(".")) || /\0|\.(?:br|gz)$/.test(path);
}

// Only client navigation falls back to the shell, never an outdated asset or API.
function shouldFallbackToShell(path: string, request: Request): boolean {
  return (
    !/^\/(?:api|internal|_server|assets|src)(?:\/|$)/.test(path) &&
    !path.split("/").at(-1)?.includes(".") &&
    Boolean(request.headers.get("accept")?.includes("text/html"))
  );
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

function makeVariant(filePath: string, encoding: "identity" | "br" | "gzip"): AssetVariant | null {
  try {
    const info = statSync(filePath);
    if (!info.isFile()) return null;
    const file = Bun.file(filePath);
    return {
      file,
      size: info.size,
      etag: `"${info.size.toString(16)}-${Math.trunc(info.mtimeMs).toString(16)}-${encoding}"`,
    };
  } catch {
    return null;
  }
}

function indexStaticAssets(root: string): Map<string, IndexedAsset> {
  const index = new Map<string, IndexedAsset>();
  const allFiles = new Set<string>();
  const rawPaths: Array<{ urlPath: string; filePath: string }> = [];

  function walk(dir: string, urlPrefix: string) {
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const fullPath = resolve(dir, entry.name);
      const urlPath = `${urlPrefix}/${entry.name}`;
      if (entry.isDirectory()) {
        walk(fullPath, urlPath);
      } else if (entry.isFile()) {
        allFiles.add(fullPath);
        if (!/\.(?:br|gz)$/.test(entry.name)) {
          rawPaths.push({ urlPath, filePath: fullPath });
        }
      }
    }
  }

  walk(root, "");

  for (const { urlPath, filePath } of rawPaths) {
    const raw = makeVariant(filePath, "identity");
    if (!raw) continue;
    const br = allFiles.has(`${filePath}.br`) ? makeVariant(`${filePath}.br`, "br") : null;
    const gzip = allFiles.has(`${filePath}.gz`) ? makeVariant(`${filePath}.gz`, "gzip") : null;
    const immutable = /\/assets\/[^/]+-[\w-]{8,}\.[a-z0-9]+$/i.test(filePath);
    // Bundled artwork keeps stable names, so it revalidates daily instead of reloading 1-2 MB per visit.
    const artwork = /^\/(?:art|font-licenses)\//.test(urlPath);
    index.set(urlPath, {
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
    });
  }

  return index;
}

function selectVariant(
  asset: IndexedAsset,
  request: Request,
  accepted: AcceptedEncodings,
): { variant: AssetVariant; encoding: "identity" | "br" | "gzip" } {
  if (request.headers.has("range")) return { variant: asset.raw, encoding: "identity" };
  if (accepted.br >= accepted.gzip) {
    if (accepted.br > 0 && asset.br) return { variant: asset.br, encoding: "br" };
    if (accepted.gzip > 0 && asset.gzip) return { variant: asset.gzip, encoding: "gzip" };
  } else {
    if (accepted.gzip > 0 && asset.gzip) return { variant: asset.gzip, encoding: "gzip" };
    if (accepted.br > 0 && asset.br) return { variant: asset.br, encoding: "br" };
  }
  return { variant: asset.raw, encoding: "identity" };
}

function matchesIfNoneMatch(request: Request, etag: string): boolean {
  return Boolean(
    request.headers
      .get("if-none-match")
      ?.split(",")
      .some((value) => value.trim() === "*" || value.trim().replace(/^W\//, "") === etag),
  );
}

const HTML_DOCUMENT_CSP = "frame-ancestors 'none'; base-uri 'self'; object-src 'none'";

function applyHtmlDocumentSecurityHeaders(
  response: Response,
  kabiroOrigin: string,
  pageHint?: string,
): Response {
  const headers = new Headers(response.headers);
  for (const [k, v] of [
    ["cache-control", "no-store, no-transform"],
    ["x-accel-buffering", "no"],
    ["x-content-type-options", "nosniff"],
    ["x-frame-options", "DENY"],
    ["referrer-policy", "strict-origin-when-cross-origin"],
    ["content-security-policy", HTML_DOCUMENT_CSP],
  ] as const)
    headers.set(k, v);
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

export function createStaticAssets(
  directory: string,
  renderPage: (request: Request) => Promise<Response>,
  securityHeaders?: { kabiroOrigin: string; pageHint?: string | undefined },
) {
  const root = resolve(directory);
  const assets = indexStaticAssets(root);
  const renderHtml = securityHeaders
    ? async (request: Request) =>
        applyHtmlDocumentSecurityHeaders(
          await renderPage(request),
          securityHeaders.kabiroOrigin,
          securityHeaders.pageHint,
        )
    : renderPage;
  return async (request: Request): Promise<Response> => {
    if (!["GET", "HEAD"].includes(request.method))
      return new Response(null, { status: 405, headers: { allow: "GET, HEAD" } });
    const path = decodeRequestPath(request.url);
    if (!path || isHiddenOrCompressedPath(path)) return new Response(null, { status: 404 });
    if (path === "/") return renderHtml(request);
    const asset = assets.get(path);
    if (!asset) {
      return shouldFallbackToShell(path, request)
        ? renderHtml(request)
        : new Response(null, { status: 404 });
    }
    const headers = new Headers({
      "content-type": asset.contentType,
      "cache-control": asset.cacheControl,
      vary: "Accept-Encoding",
      "x-content-type-options": "nosniff",
    });
    const accepted = parseAcceptEncoding(request.headers.get("accept-encoding"));
    const { variant, encoding } = selectVariant(asset, request, accepted);
    if (encoding !== "identity") headers.set("content-encoding", encoding);
    else if (accepted.identity === 0) return new Response(null, { status: 406, headers });
    if (asset.cacheable) {
      headers.set("etag", variant.etag);
      if (matchesIfNoneMatch(request, variant.etag))
        return new Response(null, { status: 304, headers });
    }
    headers.set("content-length", String(variant.size));
    return new Response(request.method === "HEAD" ? null : variant.file, { headers });
  };
}
