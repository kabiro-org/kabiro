import { Readable, type Transform } from "node:stream";
import {
  brotliCompressSync,
  createBrotliCompress,
  createBrotliDecompress,
  createGunzip,
  createInflate,
  gzipSync,
  constants as zlibConstants,
} from "node:zlib";
import { previewBridge } from "../review/api";

type CachedBridgeAsset = {
  readonly raw: Uint8Array<ArrayBuffer>;
  br?: Uint8Array<ArrayBuffer>;
  gzip?: Uint8Array<ArrayBuffer>;
};

const bridgeResponseCache = new Map<string, CachedBridgeAsset>();
const textEncoder = new TextEncoder();
const BRIDGE_PATH_PATTERN =
  /^\/runtime\/[a-f0-9-]+\/(?:app|preview\/app(?:-[a-z][a-z0-9-]*)?)\/__kabiro\/review-bridge\.js$/;
const DECODABLE_ENCODINGS = new Set(["identity", "gzip", "deflate", "br"]);

const pipeWebStream = (body: NonNullable<Response["body"]>, transform: Transform) =>
  Readable.toWeb(
    Readable.fromWeb(body as unknown as Parameters<typeof Readable.fromWeb>[0]).pipe(transform),
  ) as unknown as NonNullable<Response["body"]>;

function preferredEncoding(header: string | null | undefined): "br" | "gzip" | undefined {
  if (!header) return undefined;
  let [brQ, gzipQ, wildcardQ]: (number | undefined)[] = [undefined, undefined, undefined];
  for (const part of header.split(",")) {
    const [rawEnc = "", ...params] = part.toLowerCase().split(";");
    const enc = rawEnc.trim();
    if (enc !== "br" && enc !== "gzip" && enc !== "*") continue;
    const qParam = params.map((p) => p.trim()).find((p) => p.startsWith("q="));
    const parsed = qParam ? Number(qParam.slice(2)) : 1;
    const q = Number.isFinite(parsed) && parsed >= 0 && parsed <= 1 ? parsed : 0;
    if (enc === "br") brQ = q;
    else if (enc === "gzip") gzipQ = q;
    else wildcardQ = q;
  }
  const [br, gzip] = [brQ ?? wildcardQ ?? 0, gzipQ ?? wildcardQ ?? 0];
  return br <= 0 && gzip <= 0 ? undefined : br >= gzip ? "br" : "gzip";
}

function appendVaryAcceptEncoding(headers: Headers) {
  const vary = headers.get("vary");
  if (!vary) return headers.set("vary", "Accept-Encoding");
  if (!vary.split(",").some((t) => ["accept-encoding", "*"].includes(t.trim().toLowerCase())))
    headers.set("vary", `${vary}, Accept-Encoding`);
}

function getBridgeAsset(kabiroOrigin: string): CachedBridgeAsset {
  let cached = bridgeResponseCache.get(kabiroOrigin);
  if (!cached) {
    cached = { raw: textEncoder.encode(previewBridge(kabiroOrigin)) };
    if (bridgeResponseCache.size >= 32) {
      const oldest = bridgeResponseCache.keys().next().value;
      if (oldest !== undefined) bridgeResponseCache.delete(oldest);
    }
    bridgeResponseCache.set(kabiroOrigin, cached);
  }
  return cached;
}

export function previewBridgeResponse(kabiroOrigin: string, request?: Request) {
  const asset = getBridgeAsset(kabiroOrigin);
  const encoding = preferredEncoding(request?.headers.get("accept-encoding"));
  let compressed: Uint8Array<ArrayBuffer> | undefined;
  if (encoding === "br") {
    asset.br ??= new Uint8Array(
      brotliCompressSync(asset.raw, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 6 } }),
    );
    compressed = asset.br;
  } else if (encoding === "gzip") {
    asset.gzip ??= new Uint8Array(gzipSync(asset.raw));
    compressed = asset.gzip;
  }
  const useCompressed = Boolean(compressed && compressed.byteLength < asset.raw.byteLength);
  const body = useCompressed && compressed ? compressed : asset.raw;
  return new Response(body, {
    headers: {
      "content-type": "text/javascript; charset=utf-8",
      "cache-control": "public, max-age=86400",
      "x-content-type-options": "nosniff",
      vary: "Accept-Encoding",
      "content-length": String(body.byteLength),
      ...(useCompressed && encoding ? { "content-encoding": encoding } : {}),
    },
  });
}

function recompressHTMLBody(
  body: Response["body"],
  headers: Headers,
  request: Request | undefined,
): Response["body"] {
  if (
    !body ||
    !request ||
    request.method === "HEAD" ||
    headers
      .get("cache-control")
      ?.split(",")
      .some((d) => d.trim().toLowerCase() === "no-transform")
  )
    return body;
  const out = preferredEncoding(request.headers.get("accept-encoding"));
  if (!out) return body;
  headers.set("content-encoding", out);
  appendVaryAcceptEncoding(headers);
  return out === "br"
    ? pipeWebStream(
        body,
        createBrotliCompress({ params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 } }),
      )
    : body.pipeThrough(new CompressionStream("gzip"));
}

function transformHTMLWithBridge(
  body: NonNullable<Response["body"]>,
  headers: Headers,
  bridgePath: string,
  encoding: string | undefined,
  request: Request | undefined,
): Response["body"] {
  if (!BRIDGE_PATH_PATTERN.test(bridgePath))
    throw new Error("Preview bridge needs its fixed runtime path");
  // Do not weaken the App's script CSP. General feedback remains available without scripting.
  headers.delete("content-length");
  headers.delete("etag");
  let decoded = body;
  if (encoding && encoding !== "identity") {
    headers.delete("content-encoding");
    decoded = pipeWebStream(
      body,
      encoding === "br"
        ? createBrotliDecompress()
        : encoding === "gzip"
          ? createGunzip()
          : createInflate(),
    );
  }
  const rewritten = new HTMLRewriter()
    .onDocument({
      end(doc) {
        doc.append(`<script defer src="${bridgePath}"></script>`, { html: true });
      },
    })
    .transform(new Response(decoded)).body;
  return recompressHTMLBody(rewritten, headers, request);
}

export function scopeRuntimeEmbedding(
  response: Response,
  kabiroOrigin: string,
  bridgePath?: string,
  request?: Request,
) {
  const origin = new URL(kabiroOrigin);
  if (!["http:", "https:"].includes(origin.protocol) || origin.origin !== kabiroOrigin)
    throw new Error("Kabiro embedding requires its configured HTTP origin");
  const headers = new Headers(response.headers);
  const ancestors = `frame-ancestors 'self' ${kabiroOrigin}`;
  const directive = /(^|[;,])\s*frame-ancestors(?:\s+[^;,]*)?/gi;
  const policy = headers.get("content-security-policy");
  headers.set(
    "content-security-policy",
    policy
      ? directive.test(policy)
        ? policy.replace(directive, `$1 ${ancestors}`)
        : `${policy}; ${ancestors}`
      : ancestors,
  );
  const reportOnly = headers.get("content-security-policy-report-only");
  if (reportOnly && new RegExp(directive).test(reportOnly))
    headers.set(
      "content-security-policy-report-only",
      reportOnly.replace(new RegExp(directive), `$1 ${ancestors}`),
    );
  headers.delete("x-frame-options");
  let body = response.body;
  const encoding = headers.get("content-encoding")?.trim().toLowerCase();
  if (
    body &&
    bridgePath &&
    !headers.has("x-kabiro-preview-failure") &&
    headers.get("content-type")?.includes("text/html") &&
    (!encoding || DECODABLE_ENCODINGS.has(encoding))
  ) {
    body = transformHTMLWithBridge(body, headers, bridgePath, encoding, request);
  }
  return new Response(body, { status: response.status, statusText: response.statusText, headers });
}
