import { Readable, type Transform } from "node:stream";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import { previewBridge } from "../review/api";

const BRIDGE_PATH_PATTERN =
  /^\/runtime\/[a-f0-9-]+\/(?:app|preview\/app(?:-[a-z][a-z0-9-]*)?)\/__kabiro\/review-bridge\.js$/;
const DECODABLE_ENCODINGS = new Set(["identity", "gzip", "deflate", "br"]);

const pipeWebStream = (body: NonNullable<Response["body"]>, transform: Transform) =>
  Readable.toWeb(
    Readable.fromWeb(body as unknown as Parameters<typeof Readable.fromWeb>[0]).pipe(transform),
  ) as unknown as NonNullable<Response["body"]>;

export function previewBridgeResponse(kabiroOrigin: string) {
  return new Response(previewBridge(kabiroOrigin), {
    headers: {
      "content-type": "text/javascript; charset=utf-8",
      "cache-control": "public, max-age=86400",
      "x-content-type-options": "nosniff",
    },
  });
}

function transformHTMLWithBridge(
  body: NonNullable<Response["body"]>,
  headers: Headers,
  bridgePath: string,
  encoding: string | undefined,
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
  return new HTMLRewriter()
    .onDocument({
      end(doc) {
        doc.append(`<script defer src="${bridgePath}"></script>`, { html: true });
      },
    })
    .transform(new Response(decoded)).body;
}

export function scopeRuntimeEmbedding(
  response: Response,
  kabiroOrigin: string,
  bridgePath?: string,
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
    body = transformHTMLWithBridge(body, headers, bridgePath, encoding);
  }
  return new Response(body, { status: response.status, statusText: response.statusText, headers });
}
