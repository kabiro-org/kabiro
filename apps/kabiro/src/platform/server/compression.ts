import { promisify } from "node:util";
import { brotliCompress, constants, gzip } from "node:zlib";

const brotliAsync = promisify(brotliCompress);
const gzipAsync = promisify(gzip);

export type ContentEncoding = "zstd" | "br" | "gzip";

const INCOMPRESSIBLE_EXT_RE =
  /\.(?:png|jpe?g|webp|gif|avif|ico|wasm|zip|gz|br|zst|tgz|bz2|xz|pdf|mp4|webm|mov|mp3|ogg|woff2?|ttf|otf|eot)$/i;
const [MIN_BYTES, MAX_BUFFERED] = [1024, 512 * 1024];
const COMPRESSIBLE = new Set([
  "application/json",
  "application/javascript",
  "application/x-javascript",
  "application/xml",
  "image/svg+xml",
  "application/wasm",
]);

function parseAccepted(header: string | null): Map<string, number> {
  const accepted = new Map<string, number>();
  for (const part of (header ?? "").toLowerCase().split(",")) {
    const [rawName, ...params] = part.trim().split(";");
    const name = rawName?.trim();
    if (!name) continue;
    const qMatch = params.map((p) => /^q\s*=\s*([0-9.]+)$/.exec(p.trim())?.[1]).find(Boolean);
    const q = qMatch !== undefined && Number.isFinite(Number(qMatch)) ? Number(qMatch) : 1;
    accepted.set(name, q);
  }
  return accepted;
}

export function acceptsEncoding(header: string | null, encoding: ContentEncoding): boolean {
  const accepted = parseAccepted(header);
  return ((accepted.has(encoding) ? accepted.get(encoding) : accepted.get("*")) ?? 0) > 0;
}

export function negotiateEncoding(
  acceptEncoding: string | null,
  allowZstd = true,
): ContentEncoding | undefined {
  const accepted = parseAccepted(acceptEncoding);
  const candidates: readonly ContentEncoding[] = allowZstd
    ? ["zstd", "br", "gzip"]
    : ["br", "gzip"];
  return candidates.find((enc) => (accepted.get(enc) ?? 0) > 0);
}

export function isCompressibleContentType(contentType: string | null): boolean {
  const mime = (contentType?.split(";", 1)[0] ?? "").trim().toLowerCase();
  return Boolean(
    mime &&
      mime !== "text/event-stream" &&
      (mime.startsWith("text/") ||
        COMPRESSIBLE.has(mime) ||
        mime.endsWith("+json") ||
        mime.endsWith("+xml")),
  );
}

function isCompressibleSourceRead(request: Pick<Request, "headers">, response: Response): boolean {
  if (!response.headers.has("x-kabiro-source-version")) return false;
  try {
    return !INCOMPRESSIBLE_EXT_RE.test(
      decodeURIComponent(request.headers.get("x-kabiro-source-path") ?? ""),
    );
  } catch {
    return false;
  }
}

function withCompressionHeaders(
  response: Response,
  encoding?: ContentEncoding,
  byteLength?: number,
): Headers {
  const headers = new Headers(response.headers);
  const vary = headers.get("vary");
  if (!vary) headers.set("vary", "Accept-Encoding");
  else if (!vary.split(",").some((v) => ["*", "accept-encoding"].includes(v.trim().toLowerCase())))
    headers.set("vary", `${vary}, Accept-Encoding`);
  if (encoding) {
    headers.set("content-encoding", encoding);
    if (byteLength === undefined) headers.delete("content-length");
    else headers.set("content-length", String(byteLength));
    const etag = headers.get("etag");
    if (etag && !etag.startsWith("W/")) headers.set("etag", `W/${etag}`);
  }
  return headers;
}

export async function compressResponse(
  request: Pick<Request, "method" | "headers">,
  response: Response,
  options?: { readonly streaming?: boolean },
): Promise<Response> {
  if (
    response.status < 200 ||
    [204, 205, 206, 304].includes(response.status) ||
    response.headers.has("content-encoding") ||
    request.headers.has("range") ||
    (!isCompressibleContentType(response.headers.get("content-type")) &&
      !isCompressibleSourceRead(request, response))
  )
    return response;

  const init = { status: response.status, statusText: response.statusText };
  const varyOnly = (body: BodyInit | null = response.body) =>
    new Response(body, { ...init, headers: withCompressionHeaders(response) });
  if (request.method === "HEAD" || !response.body) return varyOnly();

  const rawLen = response.headers.get("content-length");
  const declared = rawLen !== null && Number(rawLen) >= 0 ? Number(rawLen) : null;
  if (
    (declared !== null && (declared < MIN_BYTES || declared > MAX_BUFFERED)) ||
    options?.streaming === true ||
    response.headers.get("x-server-function-format") === "0"
  )
    return varyOnly();

  const enc = negotiateEncoding(request.headers.get("accept-encoding"), true);
  if (!enc) return varyOnly();
  const raw = new Uint8Array(await response.arrayBuffer());
  if (raw.byteLength < MIN_BYTES || raw.byteLength > MAX_BUFFERED) return varyOnly(raw);

  const compressed =
    enc === "zstd"
      ? new Uint8Array(await Bun.zstdCompress(raw, { level: 3 }))
      : enc === "br"
        ? new Uint8Array(
            await brotliAsync(raw, {
              params: {
                [constants.BROTLI_PARAM_QUALITY]: 4,
                [constants.BROTLI_PARAM_SIZE_HINT]: raw.byteLength,
              },
            }),
          )
        : new Uint8Array(await gzipAsync(raw, { level: 6 }));

  return compressed.byteLength >= raw.byteLength
    ? varyOnly(raw)
    : new Response(compressed, {
        ...init,
        headers: withCompressionHeaders(response, enc, compressed.byteLength),
      });
}
