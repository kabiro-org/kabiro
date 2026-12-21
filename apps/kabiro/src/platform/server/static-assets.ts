import { statSync } from "node:fs";
import { resolve, sep } from "node:path";
import { parseKabiroOrigin } from "./http";

export function acceptsPrecompressed(header: string | null, enc: "br" | "gzip"): boolean {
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

function serveFile(fullPath: string, urlPath: string, request: Request): Response | undefined {
  const raw = statFile(fullPath);
  if (!raw) return undefined;
  const immutable = /\/assets\/[^/]+-[\w-]{8,}\.[a-z0-9]+$/i.test(fullPath);
  const artwork = /^\/(?:art|font-licenses)\//.test(urlPath) || urlPath === "/favicon.svg";
  const ae = request.headers.has("range") ? null : request.headers.get("accept-encoding");
  const br = acceptsPrecompressed(ae, "br") ? statFile(`${fullPath}.br`) : undefined;
  const gz = !br && acceptsPrecompressed(ae, "gzip") ? statFile(`${fullPath}.gz`) : undefined;
  const [encoding, served] = br
    ? (["br", br] as const)
    : gz
      ? (["gzip", gz] as const)
      : (["identity", raw] as const);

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
    if (path === "/" || path === "/index.html") return serveIndex(request);
    const fullPath = resolve(root, `.${path}`);
    const served = fullPath.startsWith(`${root}${sep}`)
      ? serveFile(fullPath, path, request)
      : undefined;
    if (served) return served;
    const fallback =
      !/^\/(?:api|internal|_rpc|assets|src)(?:\/|$)/.test(path) &&
      !path.split("/").at(-1)?.includes(".") &&
      Boolean(request.headers.get("accept")?.includes("text/html"));
    return fallback ? serveIndex(request) : new Response(null, { status: 404 });
  };
}
