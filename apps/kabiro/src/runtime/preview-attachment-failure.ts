import { createHash } from "node:crypto";
import { runtimeDocumentRequest } from "./demand";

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
