import { statSync } from "node:fs";
import { resolve, sep } from "node:path";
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
  ["content-security-policy", "frame-ancestors 'none'; base-uri 'self'; object-src 'none'"],
];

const statFile = (path: string) => {
  const s = statSync(path, { throwIfNoEntry: false });
  return s?.isFile() ? { path, size: s.size, mtimeMs: s.mtimeMs } : undefined;
};

export function servePrecompressedFile(
  rootDir: string,
  rawSuffix: string,
  request: Request,
  options: {
    cacheControl: (fullPath: string, urlPath: string) => string;
    useEtag?: (fullPath: string, urlPath: string) => boolean;
    weakEtag?: boolean;
    skipCompression?: (fullPath: string) => boolean;
    transform?: (fullPath: string, response: Response) => Response;
  },
): Response | undefined {
  let rel: string;
  try {
    rel = decodeURIComponent(rawSuffix);
  } catch {
    return new Response(null, { status: 400 });
  }
  if (
    rel.includes("\0") ||
    rel.split("/").some((p) => p === ".." || p.startsWith(".")) ||
    /\.(?:br|gz)$/.test(rel)
  )
    return new Response(null, { status: 404 });
  const fullPath = resolve(rootDir, `.${rel}`);
  if (fullPath !== rootDir && !fullPath.startsWith(`${rootDir}${sep}`))
    return new Response(null, { status: 404 });
  const raw = statFile(fullPath);
  if (!raw) return undefined;
  const skipComp = Boolean(options.skipCompression?.(fullPath));
  const ae =
    skipComp || request.headers.has("range") ? null : request.headers.get("accept-encoding");
  const br = acceptsPrecompressed(ae, "br") ? statFile(`${fullPath}.br`) : undefined;
  const gz = !br && acceptsPrecompressed(ae, "gzip") ? statFile(`${fullPath}.gz`) : undefined;
  const [encoding, served] = br
    ? (["br", br] as const)
    : gz
      ? (["gzip", gz] as const)
      : (["identity", raw] as const);
  const headers = new Headers({
    "content-type": fullPath.endsWith(".html")
      ? "text/html; charset=utf-8"
      : Bun.file(fullPath).type || "application/octet-stream",
    "cache-control": options.cacheControl(fullPath, rel),
    vary: "Accept-Encoding",
    "x-content-type-options": "nosniff",
  });
  if (encoding !== "identity") headers.set("content-encoding", encoding);
  if (options.useEtag?.(fullPath, rel) ?? true) {
    const tag = `"${served.size.toString(16)}-${Math.trunc(served.mtimeMs).toString(16)}-${encoding}"`;
    const etag = options.weakEtag ? `W/${tag}` : tag;
    headers.set("etag", etag);
    const inm = request.headers.get("if-none-match");
    if (inm?.split(",").some((v) => v.trim() === "*" || v.trim().replace(/^W\//, "") === tag))
      return new Response(null, { status: 304, headers });
  }
  headers.set("content-length", String(served.size));
  const res = new Response(request.method === "HEAD" ? null : Bun.file(served.path), { headers });
  return options.transform ? options.transform(fullPath, res) : res;
}

const serveFile = (root: string, path: string, request: Request): Response | undefined =>
  servePrecompressedFile(root, path, request, {
    cacheControl: (fullPath, urlPath) =>
      /\/assets\/[^/]+-[\w-]{8,}\.[a-z0-9]+$/i.test(fullPath)
        ? "public, max-age=31536000, immutable"
        : /^\/(?:art|font-licenses)\//.test(urlPath) || urlPath === "/favicon.svg"
          ? "public, max-age=3600, stale-while-revalidate=86400"
          : "no-store",
    useEtag: (fullPath, urlPath) =>
      /\/assets\/[^/]+-[\w-]{8,}\.[a-z0-9]+$/i.test(fullPath) ||
      /^\/(?:art|font-licenses)\//.test(urlPath) ||
      urlPath === "/favicon.svg",
  });

export function createStaticAssets(directory: string, securityHeaders?: { kabiroOrigin: string }) {
  const root = resolve(directory);
  const indexPath = resolve(root, "index.html");
  let isHttps = false;
  if (securityHeaders) {
    try {
      isHttps = parseKabiroOrigin(securityHeaders.kabiroOrigin).isHttps;
    } catch {}
  }

  const serveIndex = (request: Request): Response => {
    const raw = statFile(indexPath);
    if (!raw) return new Response("Kabiro client build is missing", { status: 503 });
    const ae = request.headers.get("accept-encoding");
    const br = acceptsPrecompressed(ae, "br") ? statFile(`${indexPath}.br`) : undefined;
    const gz = !br && acceptsPrecompressed(ae, "gzip") ? statFile(`${indexPath}.gz`) : undefined;
    const [encoding, served] = br
      ? (["br", br] as const)
      : gz
        ? (["gzip", gz] as const)
        : (["identity", raw] as const);
    const headers = new Headers({
      "content-type": "text/html; charset=utf-8",
      vary: "Accept-Encoding",
      "content-length": String(served.size),
    });
    if (encoding !== "identity") headers.set("content-encoding", encoding);
    for (const [k, v] of HTML_HEADERS) headers.set(k, v);
    if (isHttps) headers.set("strict-transport-security", "max-age=31536000; includeSubDomains");
    return new Response(request.method === "HEAD" ? null : Bun.file(served.path), { headers });
  };

  return async (request: Request): Promise<Response> => {
    if (request.method !== "GET" && request.method !== "HEAD")
      return new Response(null, { status: 405, headers: { allow: "GET, HEAD" } });
    const rawPath = new URL(request.url).pathname;
    let path: string;
    try {
      path = decodeURIComponent(rawPath);
    } catch {
      return new Response(null, { status: 404 });
    }
    if (path === "/" || path === "/index.html") return serveIndex(request);
    const served = serveFile(root, rawPath, request);
    if (served) return served;
    const fallback =
      !/^\/(?:api|internal|_rpc|assets|src)(?:\/|$)/.test(path) &&
      !path.split("/").at(-1)?.includes(".") &&
      Boolean(request.headers.get("accept")?.includes("text/html"));
    return fallback ? serveIndex(request) : new Response(null, { status: 404 });
  };
}
