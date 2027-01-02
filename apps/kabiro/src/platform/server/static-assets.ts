import { readFileSync, readdirSync, statSync } from "node:fs";
import { resolve, sep } from "node:path";
import { brotliCompressSync, gzipSync } from "node:zlib";
import { parseKabiroOrigin } from "./http";

function acceptsPrecompressed(header: string | null, enc: "br" | "gzip"): boolean {
  if (!header) return false;
  let wildcard = false;
  for (const part of header.toLowerCase().split(",")) {
    const [rawName, ...params] = part.trim().split(";");
    const name = rawName?.trim();
    if (name !== enc && name !== "*") continue;
    const qStr = params.map((p) => /^q\s*=\s*([0-9.]+)$/.exec(p.trim())?.[1]).find(Boolean);
    const q = qStr !== undefined && Number.isFinite(Number(qStr)) ? Number(qStr) : 1;
    if (name === enc) return q > 0;
    wildcard = q > 0;
  }
  return wildcard;
}

const HTML_HEADERS: ReadonlyArray<readonly [string, string]> = [
  ["cache-control", "no-store, no-transform"],
  ["x-accel-buffering", "no"],
  ["x-content-type-options", "nosniff"],
  ["x-frame-options", "DENY"],
  ["referrer-policy", "strict-origin-when-cross-origin"],
];
const HASHED_ASSET_RE = /\/assets\/[^/]+-[\w-]{8,}\.[a-z0-9]+$/i;
const PUBLIC_ASSET_RE = /^\/(?:art|font-licenses|icons)\//;
const PUBLIC_ROOT_FILES = new Set(["/favicon.svg", "/manifest.webmanifest"]);
const resolveStaticContentType = (fullPath: string, rel: string, isServiceWorker: boolean) => {
  if (fullPath.endsWith(".html")) return "text/html; charset=utf-8";
  if (rel.endsWith(".webmanifest")) return "application/manifest+json; charset=utf-8";
  if (isServiceWorker) return "text/javascript; charset=utf-8";
  return Bun.file(fullPath).type || "application/octet-stream";
};

const resolveCacheControl = (hashed: boolean, pub: boolean) =>
  hashed
    ? "public, max-age=31536000, immutable"
    : pub
      ? "public, max-age=3600, stale-while-revalidate=86400"
      : "no-store";
const documentSecurityHeaders = (path: string): Record<string, string> =>
  /\.(?:svg|html)$/i.test(path)
    ? {
        "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
        "x-frame-options": "DENY",
      }
    : {};

const statFile = (path: string) => {
  const s = statSync(path, { throwIfNoEntry: false });
  return s?.isFile() ? { path, size: s.size, mtimeMs: s.mtimeMs } : undefined;
};

function pickPrecompressed(fullPath: string, acceptEncoding: string | null) {
  const raw = statFile(fullPath);
  if (!raw) return undefined;
  const br = acceptsPrecompressed(acceptEncoding, "br") ? statFile(`${fullPath}.br`) : undefined;
  const gz =
    !br && acceptsPrecompressed(acceptEncoding, "gzip") ? statFile(`${fullPath}.gz`) : undefined;
  return br ? (["br", br] as const) : gz ? (["gzip", gz] as const) : (["identity", raw] as const);
}

const matchesEtag = (request: Request, tag: string) =>
  request.headers
    .get("if-none-match")
    ?.split(",")
    .some((v) => v.trim() === "*" || v.trim().replace(/^W\//, "") === tag) ?? false;

export function createStaticAssets(directory: string, securityHeaders?: { kabiroOrigin: string }) {
  const root = resolve(directory);
  const indexPath = resolve(root, "index.html");
  let indexHtml = statFile(indexPath) ? readFileSync(indexPath, "utf8") : undefined;
  if (indexHtml !== undefined) {
    const assetsPath = resolve(root, "assets");
    const font = statSync(assetsPath, { throwIfNoEntry: false })?.isDirectory()
      ? readdirSync(assetsPath)
          .sort()
          .find((name) => /^inter-latin-wght-normal-[\w-]+\.woff2$/.test(name))
      : undefined;
    const fontPreloaded =
      font &&
      [...indexHtml.matchAll(/<link\b[^>]*>/gi)].some(
        ([link]) =>
          /\brel=["']preload["']/i.test(link) &&
          (link.includes(`href="/assets/${font}"`) || link.includes(`href='/assets/${font}'`)),
      );
    if (font && !fontPreloaded)
      indexHtml = indexHtml.replace(
        /<\/head\s*>/i,
        `<link rel="preload" as="font" type="font/woff2" href="/assets/${font}" crossorigin></head>`,
      );
  }
  // Cache all representations of the same HTML; build-time compressed files predate injection.
  const index = indexHtml !== undefined ? Buffer.from(indexHtml) : undefined;
  const compressedIndex = index
    ? { br: brotliCompressSync(index), gzip: gzipSync(index) }
    : undefined;
  const scriptHashes =
    indexHtml !== undefined
      ? [...indexHtml.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)]
          .filter((match) => !/\bsrc\s*=/i.test(match[1] ?? ""))
          .map(
            (match) =>
              `'sha256-${new Bun.CryptoHasher("sha256").update(match[2] ?? "").digest("base64")}'`,
          )
      : [];
  const csp = [
    "default-src 'self'",
    `script-src 'self' ${scriptHashes.join(" ")} 'wasm-unsafe-eval'`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "connect-src 'self' ws: wss:",
    "worker-src 'self' blob:",
    "frame-src 'self' https: http:",
    "form-action 'self'",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "object-src 'none'",
  ].join("; ");
  let isHttps = false;
  if (securityHeaders) {
    try {
      isHttps = parseKabiroOrigin(securityHeaders.kabiroOrigin).isHttps;
    } catch {}
  }

  const serveIndex = (request: Request): Response => {
    if (!index || !compressedIndex)
      return new Response("Kabiro client build is missing", { status: 503 });
    const acceptEncoding = request.headers.get("accept-encoding");
    const encoding = acceptsPrecompressed(acceptEncoding, "br")
      ? "br"
      : acceptsPrecompressed(acceptEncoding, "gzip")
        ? "gzip"
        : "identity";
    const served = encoding === "identity" ? index : compressedIndex[encoding];
    const headers = new Headers({
      "content-type": "text/html; charset=utf-8",
      vary: "Accept-Encoding",
      "content-length": String(served.byteLength),
    });
    if (encoding !== "identity") headers.set("content-encoding", encoding);
    for (const [k, v] of HTML_HEADERS) headers.set(k, v);
    headers.set("content-security-policy", csp);
    if (isHttps) headers.set("strict-transport-security", "max-age=31536000; includeSubDomains");
    return new Response(request.method === "HEAD" ? null : served, { headers });
  };

  const resolveSafeFile = (rel: string) => {
    if (
      rel.includes("\0") ||
      rel.split("/").some((p) => p === ".." || p.startsWith(".")) ||
      /\.(?:br|gz)$/.test(rel)
    )
      return null;
    const fullPath = resolve(root, `.${rel}`);
    return fullPath === root || fullPath.startsWith(`${root}${sep}`) ? fullPath : null;
  };

  const serveFile = (rel: string, request: Request): Response | undefined => {
    const fullPath = resolveSafeFile(rel);
    if (!fullPath) return new Response(null, { status: 404 });
    const picked = pickPrecompressed(
      fullPath,
      request.headers.has("range") ? null : request.headers.get("accept-encoding"),
    );
    if (!picked) return undefined;
    const [encoding, served] = picked;
    const hashed = HASHED_ASSET_RE.test(fullPath);
    const isServiceWorker = rel === "/sw.js";
    const pub = !isServiceWorker && (PUBLIC_ASSET_RE.test(rel) || PUBLIC_ROOT_FILES.has(rel));
    const headers = new Headers({
      "content-type": resolveStaticContentType(fullPath, rel, isServiceWorker),
      "cache-control": resolveCacheControl(hashed, pub),
      vary: "Accept-Encoding",
      "x-content-type-options": "nosniff",
      "referrer-policy": "strict-origin-when-cross-origin",
      ...(isServiceWorker ? { "service-worker-allowed": "/" } : {}),
      ...documentSecurityHeaders(fullPath),
    });
    if (encoding !== "identity") headers.set("content-encoding", encoding);
    if (hashed || pub) {
      const tag = `"${served.size.toString(16)}-${Math.trunc(served.mtimeMs).toString(16)}-${encoding}"`;
      headers.set("etag", tag);
      if (matchesEtag(request, tag)) return new Response(null, { status: 304, headers });
    }
    headers.set("content-length", String(served.size));
    return new Response(request.method === "HEAD" ? null : Bun.file(served.path), { headers });
  };

  return async (request: Request): Promise<Response> => {
    if (request.method !== "GET" && request.method !== "HEAD")
      return new Response(null, { status: 405, headers: { allow: "GET, HEAD" } });
    let path: string;
    try {
      path = decodeURIComponent(new URL(request.url).pathname);
    } catch {
      return new Response(null, { status: 404 });
    }
    if (path === "/" || path === "/index.html") return serveIndex(request);
    const served = serveFile(path, request);
    if (served) return served;
    const fallback =
      !/^\/(?:api|internal|_rpc|assets|src)(?:\/|$)/.test(path) &&
      !path.split("/").at(-1)?.includes(".") &&
      Boolean(request.headers.get("accept")?.includes("text/html"));
    return fallback ? serveIndex(request) : new Response(null, { status: 404 });
  };
}
