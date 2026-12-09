import { readdirSync } from "node:fs";
import { resolve } from "node:path";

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

function encodingQuality(header: string | null, name: string) {
  const values = new Map(
    (header ?? "").split(",").map((entry) => {
      const [encoding, ...options] = entry.trim().toLowerCase().split(";");
      const quality = options.find((option) => option.trim().startsWith("q="));
      const parsed = quality ? Number(quality.trim().slice(2)) : 1;
      return [encoding, Number.isFinite(parsed) && parsed >= 0 && parsed <= 1 ? parsed : 0];
    }),
  );
  return values.get(name) ?? values.get("*") ?? (name === "identity" ? 1 : 0);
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

function buildAssetHeaders(
  file: ReturnType<typeof Bun.file>,
  immutable: boolean,
  artwork: boolean,
) {
  return new Headers({
    "content-type": file.type || "application/octet-stream",
    "cache-control": immutable
      ? "public, max-age=31536000, immutable"
      : artwork
        ? "public, max-age=3600, stale-while-revalidate=86400"
        : "no-store",
    vary: "Accept-Encoding",
    "x-content-type-options": "nosniff",
  });
}

async function negotiateCompressedAsset(
  filePath: string,
  file: ReturnType<typeof Bun.file>,
  request: Request,
  headers: Headers,
) {
  const accepted = request.headers.get("accept-encoding");
  if (request.headers.has("range")) return { file, encoding: "identity", accepted };
  const candidates = [
    { name: "br", suffix: ".br" },
    { name: "gzip", suffix: ".gz" },
  ].sort((a, b) => encodingQuality(accepted, b.name) - encodingQuality(accepted, a.name));
  for (const candidate of candidates) {
    if (encodingQuality(accepted, candidate.name) === 0) continue;
    const compressed = Bun.file(`${filePath}${candidate.suffix}`);
    if (!(await compressed.exists())) continue;
    headers.set("content-encoding", candidate.name);
    return { file: compressed, encoding: candidate.name, accepted };
  }
  return { file, encoding: "identity", accepted };
}

function matchesIfNoneMatch(request: Request, etag: string): boolean {
  return Boolean(
    request.headers
      .get("if-none-match")
      ?.split(",")
      .some((value) => value.trim() === "*" || value.trim().replace(/^W\//, "") === etag),
  );
}

export function createStaticAssets(
  directory: string,
  renderPage: (request: Request) => Promise<Response>,
) {
  const root = resolve(directory);
  return async (request: Request): Promise<Response> => {
    if (!["GET", "HEAD"].includes(request.method))
      return new Response(null, { status: 405, headers: { allow: "GET, HEAD" } });
    const path = decodeRequestPath(request.url);
    if (!path || isHiddenOrCompressedPath(path)) return new Response(null, { status: 404 });
    if (path === "/") return renderPage(request);
    const filePath = resolve(root, `.${path}`);
    if (!filePath.startsWith(`${root}/`)) return new Response(null, { status: 404 });
    const rawFile = Bun.file(filePath);
    if (!(await rawFile.exists())) {
      return shouldFallbackToShell(path, request)
        ? renderPage(request)
        : new Response(null, { status: 404 });
    }
    const immutable = /\/assets\/[^/]+-[\w-]{8,}\.[a-z0-9]+$/i.test(filePath);
    // Bundled artwork keeps stable names, so it revalidates daily instead of reloading 1-2 MB per visit.
    const artwork = /^\/(?:art|font-licenses)\//.test(path);
    const headers = buildAssetHeaders(rawFile, immutable, artwork);
    const { file, encoding, accepted } = await negotiateCompressedAsset(
      filePath,
      rawFile,
      request,
      headers,
    );
    if (encoding === "identity" && encodingQuality(accepted, "identity") === 0)
      return new Response(null, { status: 406, headers });
    const etag = `"${file.size.toString(16)}-${file.lastModified.toString(16)}-${encoding}"`;
    if (immutable || artwork) {
      headers.set("etag", etag);
      if (matchesIfNoneMatch(request, etag)) return new Response(null, { status: 304, headers });
    }
    headers.set("content-length", String(file.size));
    return new Response(request.method === "HEAD" ? null : file, { headers });
  };
}
