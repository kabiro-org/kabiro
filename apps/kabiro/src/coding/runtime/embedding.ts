import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import { json } from "../../platform/server/http";
import { previewBridge } from "../review/preview-bridge";
import { runtimeDocumentRequest } from "./demand";

const APP_REQUEST_PATH_RE =
  /^\/runtime\/[0-9a-f-]{36}\/(?:app|preview\/app(?:-[a-z][a-z0-9-]{0,26})?)(?:\/|$)/;
const BRIDGE_PATH_PATTERN =
  /^\/runtime\/[a-f0-9-]+\/(?:app|preview\/app(?:-[a-z][a-z0-9-]*)?)\/__kabiro\/review-bridge\.js$/;
const DECODABLE_ENCODINGS = new Set(["identity", "gzip", "deflate", "br"]);

const assertHttpOrigin = (kabiroOrigin: string, message: string) => {
  const origin = new URL(kabiroOrigin);
  if (!["http:", "https:"].includes(origin.protocol) || origin.origin !== kabiroOrigin)
    throw new Error(message);
};

export function appRequestFailureResponse(request: Request, cause: unknown) {
  if (
    !(cause instanceof Error) ||
    !["Runtime request timed out", "channel request failed"].includes(cause.message) ||
    !APP_REQUEST_PATH_RE.test(new URL(request.url).pathname)
  )
    return undefined;
  const timedOut = cause.message === "Runtime request timed out";
  const readOnly = request.method === "GET" || request.method === "HEAD";
  return json(
    {
      error: readOnly
        ? timedOut
          ? "The App response timed out. Check runtime status and try again."
          : "The App could not be reached. Check runtime status before trying again."
        : "The App did not confirm whether this change finished. Check the App before submitting it again.",
    },
    timedOut ? 504 : 503,
    { "cache-control": "no-store" },
  );
}

export function previewAttachmentFailure(
  request: Request,
  kabiroOrigin: string,
  response: Response,
) {
  if (
    response.ok ||
    !runtimeDocumentRequest(request) ||
    !APP_REQUEST_PATH_RE.test(new URL(request.url).pathname)
  )
    return response;
  assertHttpOrigin(kabiroOrigin, "Preview attachment requires its configured Kabiro origin");
  const script = `window.parent.postMessage(${JSON.stringify({
    type: "kabiro-preview-document-failed",
    retryable: [502, 503, 504].includes(response.status),
  })},${JSON.stringify(kabiroOrigin)})`;
  const hash = createHash("sha256").update(script).digest("base64");
  return new Response(
    `<!doctype html><meta charset="utf-8"><title>Preview connection unavailable</title><p>Could not open Preview. Reload this view to retry.</p><script>${script}</script>`,
    {
      status: response.status,
      statusText: response.statusText,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "private, no-store",
        "x-content-type-options": "nosniff",
        "x-kabiro-preview-failure": "1",
        "content-security-policy": `default-src 'none'; script-src 'sha256-${hash}'; frame-ancestors 'self' ${kabiroOrigin}`,
      },
    },
  );
}

export const previewBridgeResponse = (kabiroOrigin: string) =>
  new Response(previewBridge(kabiroOrigin), {
    headers: {
      "content-type": "text/javascript; charset=utf-8",
      "cache-control": "public, max-age=86400",
      "x-content-type-options": "nosniff",
    },
  });

export function scopeRuntimeEmbedding(
  response: Response,
  kabiroOrigin: string,
  bridgePath?: string,
) {
  assertHttpOrigin(kabiroOrigin, "Kabiro embedding requires its configured HTTP origin");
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
    if (!BRIDGE_PATH_PATTERN.test(bridgePath))
      throw new Error("Preview bridge needs its fixed runtime path");
    headers.delete("content-length");
    headers.delete("etag");
    let decoded = body;
    if (encoding && encoding !== "identity") {
      headers.delete("content-encoding");
      const transform =
        encoding === "br"
          ? createBrotliDecompress()
          : encoding === "gzip"
            ? createGunzip()
            : createInflate();
      decoded = Readable.toWeb(
        Readable.fromWeb(body as unknown as Parameters<typeof Readable.fromWeb>[0]).pipe(transform),
      ) as unknown as NonNullable<Response["body"]>;
    }
    body = new HTMLRewriter()
      .onDocument({
        end(doc) {
          doc.append(`<script defer src="${bridgePath}"></script>`, { html: true });
        },
      })
      .transform(new Response(decoded)).body;
  }
  return new Response(body, { status: response.status, statusText: response.statusText, headers });
}
