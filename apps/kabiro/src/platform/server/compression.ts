import { promisify } from "node:util";
import { brotliCompress, constants, createBrotliCompress, createGzip, gzip } from "node:zlib";

export type ContentEncoding = "zstd" | "br" | "gzip";

const INCOMPRESSIBLE_EXT_RE =
  /\.(?:png|jpe?g|webp|gif|avif|ico|wasm|zip|gz|br|zst|tgz|bz2|xz|pdf|mp4|webm|mov|mp3|ogg|woff2?|ttf|otf|eot)$/i;

export function acceptsEncoding(header: string | null, encoding: ContentEncoding): boolean {
  if (!header) return false;
  for (const part of header.toLowerCase().split(",")) {
    const [rawName, ...params] = part.trim().split(";");
    const name = rawName?.trim();
    if (name !== encoding && name !== "*") continue;
    let q = 1;
    for (const p of params) {
      const m = /^q\s*=\s*([0-9.]+)$/.exec(p.trim());
      if (m?.[1]) q = Number.parseFloat(m[1]);
    }
    if (q > 0) return true;
  }
  return false;
}

function isCompressibleSourceRead(request: Pick<Request, "headers">, response: Response): boolean {
  if (!response.headers.has("x-kabiro-source-version")) return false;
  const rawPath = request.headers.get("x-kabiro-source-path") ?? "";
  try {
    return !INCOMPRESSIBLE_EXT_RE.test(decodeURIComponent(rawPath));
  } catch {
    return false;
  }
}
const MIN_COMPRESS_BYTES = 1024;
const MAX_BUFFERED_COMPRESS_BYTES = 512 * 1024;
const brotliAsync = promisify(brotliCompress);
const gzipAsync = promisify(gzip);

const COMPRESSIBLE_EXACT = new Set([
  "application/json",
  "application/javascript",
  "application/x-javascript",
  "application/xml",
  "image/svg+xml",
  "application/wasm",
]);

function parseAcceptedEncodings(acceptEncoding: string | null): Map<string, number> {
  const accepted = new Map<string, number>();
  if (!acceptEncoding) return accepted;
  for (const part of acceptEncoding.split(",")) {
    const segments = part.split(";").map((s) => s.trim().toLowerCase());
    const token = segments[0];
    if (!token) continue;
    let q = 1;
    for (let i = 1; i < segments.length; i++) {
      const seg = segments[i] ?? "";
      if (seg.startsWith("q=")) {
        const parsed = Number(seg.slice(2));
        if (Number.isFinite(parsed)) q = parsed;
      }
    }
    accepted.set(token, q);
  }
  return accepted;
}

export function negotiateEncoding(
  acceptEncoding: string | null,
  allowZstd = true,
): ContentEncoding | undefined {
  const accepted = parseAcceptedEncodings(acceptEncoding);
  const candidates: readonly ContentEncoding[] = allowZstd
    ? ["zstd", "br", "gzip"]
    : ["br", "gzip"];
  for (const encoding of candidates) {
    if ((accepted.get(encoding) ?? 0) > 0) return encoding;
  }
  return undefined;
}

export function isCompressibleContentType(contentType: string | null): boolean {
  if (!contentType) return false;
  const mime = (contentType.split(";", 1)[0] ?? "").trim().toLowerCase();
  if (!mime || mime === "text/event-stream") return false;
  if (mime.startsWith("text/")) return true;
  if (COMPRESSIBLE_EXACT.has(mime)) return true;
  return mime.endsWith("+json") || mime.endsWith("+xml");
}

function appendVary(headers: Headers, value: string): void {
  const existing = headers.get("vary");
  if (!existing) {
    headers.set("vary", value);
    return;
  }
  const tokens = existing.split(",").map((v) => v.trim().toLowerCase());
  if (tokens.includes("*") || tokens.includes(value.toLowerCase())) return;
  headers.set("vary", `${existing}, ${value}`);
}

function weakenEtag(headers: Headers): void {
  const etag = headers.get("etag");
  if (etag && !etag.startsWith("W/")) headers.set("etag", `W/${etag}`);
}

function createFlushingCompressionStream(
  source: ReadableStream<Uint8Array>,
  encoding: "br" | "gzip",
): ReadableStream<Uint8Array> {
  const compressor =
    encoding === "br"
      ? createBrotliCompress({ params: { [constants.BROTLI_PARAM_QUALITY]: 4 } })
      : createGzip({ level: 6 });
  const flushMode = encoding === "br" ? constants.BROTLI_OPERATION_FLUSH : constants.Z_SYNC_FLUSH;
  const reader = source.getReader();
  let [closed, readerDone] = [false, false];
  let settlePending: (() => void) | undefined;

  const failAndCleanup = (
    controller: ReadableStreamDefaultController<Uint8Array>,
    cause: unknown,
  ) => {
    if (closed) return;
    closed = true;
    settlePending?.();
    settlePending = undefined;
    compressor.destroy();
    void reader.cancel(cause).catch(() => {});
    try {
      controller.error(cause);
    } catch {}
  };

  return new ReadableStream<Uint8Array>({
    start(controller) {
      const safeClose = () => {
        if (closed) return;
        closed = true;
        settlePending?.();
        settlePending = undefined;
        try {
          controller.close();
        } catch {}
      };
      compressor.on("data", (chunk: Buffer) => {
        if (!closed && chunk.byteLength > 0) controller.enqueue(new Uint8Array(chunk));
      });
      compressor.on("end", safeClose);
      compressor.on("close", () => {
        settlePending?.();
        settlePending = undefined;
      });
      compressor.on("error", (cause) => failAndCleanup(controller, cause));
    },
    async pull(controller) {
      if (closed || readerDone) return;
      try {
        const { done, value } = await reader.read();
        if (closed) return;
        if (done) {
          readerDone = true;
          compressor.end();
          reader.releaseLock();
          return;
        }
        if (value.byteLength > 0) {
          await new Promise<void>((resolve, reject) => {
            if (closed) return resolve();
            let settled = false;
            const finish = (err?: Error | null) => {
              if (settled) return;
              settled = true;
              settlePending = undefined;
              if (err && !closed) reject(err);
              else resolve();
            };
            settlePending = () => finish();
            compressor.write(value, (err) => {
              if (err || closed) return finish(err);
              compressor.flush(flushMode, () => finish());
            });
          });
        }
      } catch (cause) {
        failAndCleanup(controller, cause);
        try {
          reader.releaseLock();
        } catch {}
      }
    },
    cancel(reason) {
      closed = true;
      settlePending?.();
      settlePending = undefined;
      compressor.destroy();
      return reader.cancel(reason).catch(() => {});
    },
  });
}

function parseContentLength(headers: Headers): number | null {
  const raw = headers.get("content-length");
  if (raw === null) return null;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function withVaryResponse(response: Response, body?: BodyInit | null): Response {
  const headers = new Headers(response.headers);
  appendVary(headers, "Accept-Encoding");
  return new Response(body === undefined ? response.body : body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export async function compressResponse(
  request: Pick<Request, "method" | "headers">,
  response: Response,
  options?: { readonly streaming?: boolean },
): Promise<Response> {
  if (
    response.status < 200 ||
    response.status === 204 ||
    response.status === 205 ||
    response.status === 206 ||
    response.status === 304 ||
    response.headers.has("content-encoding") ||
    request.headers.has("range") ||
    (!isCompressibleContentType(response.headers.get("content-type")) &&
      !isCompressibleSourceRead(request, response))
  )
    return response;

  if (request.method === "HEAD" || !response.body) return withVaryResponse(response);

  const declared = parseContentLength(response.headers);
  if (declared !== null && declared < MIN_COMPRESS_BYTES) return withVaryResponse(response);

  const acceptHeader = request.headers.get("accept-encoding");
  const isStreaming =
    options?.streaming === true ||
    response.headers.get("x-server-function-format") === "0" ||
    (declared !== null && declared > MAX_BUFFERED_COMPRESS_BYTES);

  if (isStreaming) {
    const streamEnc = negotiateEncoding(acceptHeader, false);
    if (!streamEnc || streamEnc === "zstd") return withVaryResponse(response);
    const headers = new Headers(response.headers);
    headers.set("content-encoding", streamEnc);
    headers.delete("content-length");
    appendVary(headers, "Accept-Encoding");
    weakenEtag(headers);
    return new Response(createFlushingCompressionStream(response.body, streamEnc), {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }

  const encoding = negotiateEncoding(acceptHeader, true);
  if (!encoding) return withVaryResponse(response);

  const raw = new Uint8Array(await response.arrayBuffer());
  if (raw.byteLength < MIN_COMPRESS_BYTES) return withVaryResponse(response, raw);

  const compressed =
    encoding === "zstd"
      ? new Uint8Array(await Bun.zstdCompress(raw, { level: 3 }))
      : encoding === "br"
        ? new Uint8Array(
            await brotliAsync(raw, {
              params: {
                [constants.BROTLI_PARAM_QUALITY]: 4,
                [constants.BROTLI_PARAM_SIZE_HINT]: raw.byteLength,
              },
            }),
          )
        : new Uint8Array(await gzipAsync(raw, { level: 6 }));

  if (compressed.byteLength >= raw.byteLength) return withVaryResponse(response, raw);

  const headers = new Headers(response.headers);
  headers.set("content-encoding", encoding);
  headers.set("content-length", String(compressed.byteLength));
  appendVary(headers, "Accept-Encoding");
  weakenEtag(headers);
  return new Response(compressed, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
