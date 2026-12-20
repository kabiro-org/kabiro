import { json, readBoundedRequestBody } from "../../platform/server/http";
import { CommandError } from "../../shared/command-error";
import type { createAttachmentStore } from "./store";

async function boundedBody(request: Request, limit: number) {
  const result = await readBoundedRequestBody(request, { maxBytes: limit, timeoutMs: 30_000 });
  if (!result.ok) {
    if (result.reason === "too-large")
      throw new CommandError("conflict", "The upload exceeds its size limit.");
    if (result.reason === "timeout")
      throw new CommandError("conflict", "The upload timed out. Retry it explicitly.");
    throw new CommandError("conflict", "The upload body is missing.");
  }
  return result.bytes;
}

export function createAttachmentRoutes(store: ReturnType<typeof createAttachmentStore>) {
  // Raw file upload and protected downloads are HTTP byte protocols. Metadata,
  // upload intent and private draft retention use named Server Functions.
  return async (request: Request, userID: string): Promise<Response | undefined> => {
    const url = new URL(request.url);
    const attachment = /^\/api\/attachments\/([a-f0-9-]{36})(?:\/(previews\/(\d+)))?$/.exec(
      url.pathname,
    );
    const id = attachment?.[1];
    if (!attachment || !id) return undefined;
    if (request.method === "GET") {
      const page = attachment[3] === undefined ? undefined : Number(attachment[3]);
      const inm = request.headers.get("if-none-match");
      return inm !== null ? store.read(userID, id, page, inm) : store.read(userID, id, page);
    }
    if (request.method === "PUT" && !attachment[2]) {
      const metadata = await store.metadata(userID, id);
      return json(
        await store.upload(
          userID,
          id,
          await boundedBody(request, Math.min(metadata.bytes, store.limits.fileBytes)),
        ),
      );
    }
    return new Response(null, { status: 405 });
  };
}
