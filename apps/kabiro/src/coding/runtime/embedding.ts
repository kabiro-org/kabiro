import { Readable } from "node:stream";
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

function preferredEncoding(header: string | null | undefined): "br" | "gzip" | undefined {
  if (!header) return undefined;
  let brQ: number | undefined;
  let gzipQ: number | undefined;
  let wildcardQ: number | undefined;
  for (const part of header.split(",")) {
    const [rawEnc = "", ...params] = part.toLowerCase().split(";");
    const encoding = rawEnc.trim();
    if (encoding !== "br" && encoding !== "gzip" && encoding !== "*") continue;
    const qParam = params.map((p) => p.trim()).find((p) => p.startsWith("q="));
    const parsed = qParam ? Number(qParam.slice(2)) : 1;
    const q = Number.isFinite(parsed) && parsed >= 0 && parsed <= 1 ? parsed : 0;
    if (encoding === "br") brQ = q;
    else if (encoding === "gzip") gzipQ = q;
    else wildcardQ = q;
  }
  const effectiveBr = brQ ?? wildcardQ ?? 0;
  const effectiveGzip = gzipQ ?? wildcardQ ?? 0;
  if (effectiveBr <= 0 && effectiveGzip <= 0) return undefined;
  return effectiveBr >= effectiveGzip ? "br" : "gzip";
}

function appendVaryAcceptEncoding(headers: Headers) {
  const vary = headers.get("vary");
  if (!vary) {
    headers.set("vary", "Accept-Encoding");
    return;
  }
  const hasToken = vary.split(",").some((item) => {
    const token = item.trim().toLowerCase();
    return token === "accept-encoding" || token === "*";
  });
  if (!hasToken) headers.set("vary", `${vary}, Accept-Encoding`);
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
  let body: Uint8Array<ArrayBuffer> = asset.raw;
  let contentEncoding: "br" | "gzip" | undefined;
  if (encoding === "br") {
    asset.br ??= new Uint8Array(
      brotliCompressSync(asset.raw, {
        params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 6 },
      }),
    );
    if (asset.br.byteLength < asset.raw.byteLength) {
      body = asset.br;
      contentEncoding = "br";
    }
  } else if (encoding === "gzip") {
    asset.gzip ??= new Uint8Array(gzipSync(asset.raw));
    if (asset.gzip.byteLength < asset.raw.byteLength) {
      body = asset.gzip;
      contentEncoding = "gzip";
    }
  }
  const headers: Record<string, string> = {
    "content-type": "text/javascript; charset=utf-8",
    "cache-control": "public, max-age=86400",
    "x-content-type-options": "nosniff",
    vary: "Accept-Encoding",
    "content-length": String(body.byteLength),
  };
  if (contentEncoding) headers["content-encoding"] = contentEncoding;
  return new Response(body, { headers });
}

const BRIDGE_PATH_PATTERN =
  /^\/runtime\/[a-f0-9-]+\/(?:app|preview\/app(?:-[a-z][a-z0-9-]*)?)\/__kabiro\/review-bridge\.js$/;
const DECODABLE_ENCODINGS = new Set(["identity", "gzip", "deflate", "br"]);

function decompressHTMLBody(
  body: NonNullable<Response["body"]>,
  encoding: string | undefined,
  headers: Headers,
): NonNullable<Response["body"]> {
  if (!encoding || encoding === "identity") return body;
  const decoder =
    encoding === "br"
      ? createBrotliDecompress()
      : encoding === "gzip"
        ? createGunzip()
        : createInflate();
  const source = Readable.fromWeb(body as unknown as Parameters<typeof Readable.fromWeb>[0]);
  headers.delete("content-encoding");
  return Readable.toWeb(source.pipe(decoder)) as unknown as NonNullable<Response["body"]>;
}

function recompressHTMLBody(
  body: Response["body"],
  headers: Headers,
  request: Request | undefined,
): Response["body"] {
  if (!body || !request || request.method === "HEAD") return body;
  const noTransform =
    headers
      .get("cache-control")
      ?.split(",")
      .some((d) => d.trim().toLowerCase() === "no-transform") ?? false;
  if (noTransform) return body;
  const outEncoding = preferredEncoding(request.headers.get("accept-encoding"));
  if (outEncoding === "br") {
    const source = Readable.fromWeb(body as unknown as Parameters<typeof Readable.fromWeb>[0]);
    const encoder = createBrotliCompress({
      params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 },
    });
    headers.set("content-encoding", "br");
    appendVaryAcceptEncoding(headers);
    return Readable.toWeb(source.pipe(encoder)) as unknown as NonNullable<Response["body"]>;
  }
  if (outEncoding === "gzip") {
    headers.set("content-encoding", "gzip");
    appendVaryAcceptEncoding(headers);
    return body.pipeThrough(new CompressionStream("gzip"));
  }
  return body;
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
  const script = `<script defer src="${bridgePath}"></script>`;
  // Do not weaken the App's script CSP. Strict policies may disable element
  // selection. General feedback remains available without App-side scripting.
  headers.delete("content-length");
  headers.delete("etag");
  const decoded = decompressHTMLBody(body, encoding, headers);
  const rewritten = new HTMLRewriter()
    .onDocument({
      end(document) {
        document.append(script, { html: true });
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
  if (!["http:", "https:"].includes(origin.protocol) || origin.origin !== kabiroOrigin) {
    throw new Error("Kabiro embedding requires its configured HTTP origin");
  }
  const headers = new Headers(response.headers);
  const ancestors = `frame-ancestors 'self' ${kabiroOrigin}`;
  const policy = headers.get("content-security-policy");
  const directive = /(^|[;,])\s*frame-ancestors(?:\s+[^;,]*)?/gi;
  headers.set(
    "content-security-policy",
    policy
      ? directive.test(policy)
        ? policy.replace(directive, `$1 ${ancestors}`)
        : `${policy}; ${ancestors}`
      : ancestors,
  );
  // A report-only policy cannot block, but a conflicting frame-ancestors directive
  // still logs a violation and sends a report for every legitimate Kabiro embedding.
  const reportOnly = headers.get("content-security-policy-report-only");
  if (reportOnly && new RegExp(directive).test(reportOnly))
    headers.set(
      "content-security-policy-report-only",
      reportOnly.replace(new RegExp(directive), `$1 ${ancestors}`),
    );
  // Kabiro is the authorized embedding shell. Keep App script/style policies, but
  // replace conflicting ancestor restrictions with this exact configured origin.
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
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
