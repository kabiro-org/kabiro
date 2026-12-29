import { json, readBoundedRequestBody } from "../../platform/server/http";
import { CommandError } from "../../shared/command-error";
import type { createAttachmentStore } from "./store";

const BODY_ERRORS = {
  "too-large": "The upload exceeds its size limit.",
  timeout: "The upload timed out. Retry it explicitly.",
} as const;

function decodeFileName(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new CommandError("invalid", "Attachment file name encoding is invalid.");
  }
}

export function createAttachmentRoutes(store: ReturnType<typeof createAttachmentStore>) {
  async function handleUpload(request: Request, userID: string): Promise<Response> {
    if (request.method !== "POST") return new Response(null, { status: 405 });
    const projectId = request.headers.get("x-kabiro-project-id") ?? "";
    const name = decodeFileName(request.headers.get("x-kabiro-file-name") ?? "");
    const mediaType = (request.headers.get("content-type") ?? "").split(";")[0]?.trim() ?? "";
    return json(
      await store.create(userID, { projectId, name, mediaType }, async () => {
        const body = await readBoundedRequestBody(request, {
          maxBytes: store.limits.fileBytes,
          timeoutMs: 30_000,
        });
        if (!body.ok)
          throw new CommandError(
            "conflict",
            BODY_ERRORS[body.reason as keyof typeof BODY_ERRORS] ?? "The upload body is missing.",
          );
        return body.bytes;
      }),
      201,
    );
  }

  return async (request: Request, userID: string): Promise<Response | undefined> => {
    const pathname = new URL(request.url).pathname;
    if (pathname === "/api/attachments") return handleUpload(request, userID);
    const m = /^\/api\/attachments\/([a-f0-9-]{36})(?:\/(previews\/(\d+)))?$/.exec(pathname);
    const id = m?.[1];
    if (!m || !id) return undefined;
    if (request.method !== "GET") return new Response(null, { status: 405 });
    const page = m[3] === undefined ? undefined : Number(m[3]);
    const inm = request.headers.get("if-none-match");
    return inm !== null ? store.read(userID, id, page, inm) : store.read(userID, id, page);
  };
}
