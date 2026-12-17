import { createHash } from "node:crypto";
import { Readable, type Transform } from "node:stream";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import { json } from "../../platform/server/http";
import { previewBridge } from "../review/api";
import { runtimeDocumentRequest } from "./demand";

export function appRequestFailureResponse(request: Request, cause: unknown) {
  if (
    !(cause instanceof Error) ||
    !["Runtime request timed out", "channel request failed"].includes(cause.message) ||
    !/^\/runtime\/[0-9a-f-]{36}\/(?:app|preview\/app(?:-[a-z][a-z0-9-]{0,26})?)(?:\/|$)/.test(
      new URL(request.url).pathname,
    )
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

// Only Kabiro's own failed App navigation is replaced. App responses, JSON
// API calls and mutations keep their native status/body and are never replayed.
export function previewAttachmentFailure(
  request: Request,
  kabiroOrigin: string,
  response: Response,
) {
  if (
    response.ok ||
    !runtimeDocumentRequest(request) ||
    !/^\/runtime\/[0-9a-f-]{36}\/(?:app|preview\/app(?:-[a-z][a-z0-9-]{0,26})?)(?:\/|$)/.test(
      new URL(request.url).pathname,
    )
  )
    return response;
  const origin = new URL(kabiroOrigin);
  if (!["http:", "https:"].includes(origin.protocol) || origin.origin !== kabiroOrigin)
    throw new Error("Preview attachment requires its configured Kabiro origin");
  const message = {
    type: "kabiro-preview-document-failed",
    retryable: response.status === 502 || response.status === 503 || response.status === 504,
  };
  const script = `window.parent.postMessage(${JSON.stringify(message)},${JSON.stringify(kabiroOrigin)})`;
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
