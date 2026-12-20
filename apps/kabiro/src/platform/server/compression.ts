import { promisify } from "node:util";
import { brotliCompress, constants, createBrotliCompress, createGzip, gzip } from "node:zlib";

export type ContentEncoding = "zstd" | "br" | "gzip";

const INCOMPRESSIBLE_EXT_RE =
  /\.(?:png|jpe?g|webp|gif|avif|ico|wasm|zip|gz|br|zst|tgz|bz2|xz|pdf|mp4|webm|mov|mp3|ogg|woff2?|ttf|otf|eot)$/i;
const MIN_BYTES = 1024;
const MAX_BUFFERED = 512 * 1024;
const brotliAsync = promisify(brotliCompress);
const gzipAsync = promisify(gzip);
const COMPRESSIBLE = new Set([
  "application/json",
  "application/javascript",
  "application/x-javascript",
  "application/xml",
  "image/svg+xml",
  "application/wasm",
]);

function parseAcceptedEncodings(header: string | null): Map<string, number> {
  const accepted = new Map<string, number>();
  if (!header) return accepted;
  for (const part of header.toLowerCase().split(",")) {
    const [rawName, ...params] = part.trim().split(";");
    const name = rawName?.trim();
    if (!name) continue;
    let q = 1;
    for (const p of params) {
      const m = /^q\s*=\s*([0-9.]+)$/.exec(p.trim());
      if (m?.[1] && Number.isFinite(Number(m[1]))) q = Number(m[1]);
    }
    accepted.set(name, q);
  }
  return accepted;
}

export function acceptsEncoding(header: string | null, encoding: ContentEncoding): boolean {
  const accepted = parseAcceptedEncodings(header);
  return ((accepted.has(encoding) ? accepted.get(encoding) : accepted.get("*")) ?? 0) > 0;
}

export function negotiateEncoding(
  acceptEncoding: string | null,
  allowZstd = true,
): ContentEncoding | undefined {
  const accepted = parseAcceptedEncodings(acceptEncoding);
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
  const existing = headers.get("vary");
  if (!existing) headers.set("vary", "Accept-Encoding");
  else if (
    !existing.split(",").some((v) => ["*", "accept-encoding"].includes(v.trim().toLowerCase()))
  )
    headers.set("vary", `${existing}, Accept-Encoding`);
  if (encoding) {
    headers.set("content-encoding", encoding);
    if (byteLength === undefined) headers.delete("content-length");
    else headers.set("content-length", String(byteLength));
    const etag = headers.get("etag");
    if (etag && !etag.startsWith("W/")) headers.set("etag", `W/${etag}`);
  }
  return headers;
}

function createFlushingCompressionStream(
  source: ReadableStream<Uint8Array>,
  encoding: "br" | "gzip",
) {
  const comp =
    encoding === "br"
      ? createBrotliCompress({ params: { [constants.BROTLI_PARAM_QUALITY]: 4 } })
      : createGzip({ level: 6 });
  const flushMode = encoding === "br" ? constants.BROTLI_OPERATION_FLUSH : constants.Z_SYNC_FLUSH;
  const reader = source.getReader();
  let [closed, readerDone] = [false, false];
  let settle: (() => void) | undefined;
  const wake = () => {
    settle?.();
    settle = undefined;
  };
  const abort = (ctrl?: ReadableStreamDefaultController<Uint8Array>, cause?: unknown) => {
    if (closed) return;
    closed = true;
    wake();
    comp.destroy();
    void reader.cancel(cause).catch(() => {});
    try {
      if (ctrl) cause !== undefined ? ctrl.error(cause) : ctrl.close();
    } catch {}
  };

  return new ReadableStream<Uint8Array>({
    start(ctrl) {
      comp.on(
        "data",
        (chunk: Buffer) => !closed && chunk.byteLength > 0 && ctrl.enqueue(new Uint8Array(chunk)),
      );
      comp.on("end", () => abort(ctrl));
      comp.on("close", wake);
      comp.on("error", (cause) => abort(ctrl, cause));
    },
    async pull(ctrl) {
      if (closed || readerDone) return;
      try {
        const { done, value } = await reader.read();
        if (closed) return;
        if (done) {
          readerDone = true;
          comp.end();
          reader.releaseLock();
          return;
        }
        if (value.byteLength > 0) {
          await new Promise<void>((resolve, reject) => {
            if (closed) return resolve();
            let once = false;
            const finish = (err?: Error | null) => {
              if (once) return;
              once = true;
              settle = undefined;
              err && !closed ? reject(err) : resolve();
            };
            settle = () => finish();
            comp.write(value, (err) =>
              err || closed ? finish(err) : comp.flush(flushMode, () => finish()),
            );
          });
        }
      } catch (cause) {
        abort(ctrl, cause);
        try {
          reader.releaseLock();
        } catch {}
      }
    },
    cancel(reason) {
      abort(undefined, reason);
    },
  });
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
  const declared =
    rawLen !== null && Number.isFinite(Number(rawLen)) && Number(rawLen) >= 0
      ? Number(rawLen)
      : null;
  if (declared !== null && declared < MIN_BYTES) return varyOnly();

  const accept = request.headers.get("accept-encoding");
  const isStreaming =
    options?.streaming === true ||
    response.headers.get("x-server-function-format") === "0" ||
    (declared !== null && declared > MAX_BUFFERED);

  if (isStreaming) {
    const enc = negotiateEncoding(accept, false);
    return !enc || enc === "zstd"
      ? varyOnly()
      : new Response(createFlushingCompressionStream(response.body, enc), {
          ...init,
          headers: withCompressionHeaders(response, enc),
        });
  }

  const enc = negotiateEncoding(accept, true);
  if (!enc) return varyOnly();
  const raw = new Uint8Array(await response.arrayBuffer());
  if (raw.byteLength < MIN_BYTES) return varyOnly(raw);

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
