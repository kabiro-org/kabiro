import { json, readBoundedRequestBody } from "../../platform/server/http";
import { CommandError } from "../../shared/command-error";
import type { createAttachmentStore } from "./store";

const BODY_ERRORS = {
  "too-large": "The upload exceeds its size limit.",
  timeout: "The upload timed out. Retry it explicitly.",
} as const;

export function createAttachmentRoutes(store: ReturnType<typeof createAttachmentStore>) {
  return async (request: Request, userID: string): Promise<Response | undefined> => {
    const m = /^\/api\/attachments\/([a-f0-9-]{36})(?:\/(previews\/(\d+)))?$/.exec(
      new URL(request.url).pathname,
    );
    const id = m?.[1];
    if (!m || !id) return undefined;
    if (request.method === "GET") {
      const page = m[3] === undefined ? undefined : Number(m[3]);
      const inm = request.headers.get("if-none-match");
      return inm !== null ? store.read(userID, id, page, inm) : store.read(userID, id, page);
    }
    if (request.method === "PUT" && !m[2]) {
      const meta = await store.metadata(userID, id);
      const body = await readBoundedRequestBody(request, {
        maxBytes: Math.min(meta.bytes, store.limits.fileBytes),
        timeoutMs: 30_000,
      });
      if (!body.ok)
        throw new CommandError(
          "conflict",
          BODY_ERRORS[body.reason as keyof typeof BODY_ERRORS] ?? "The upload body is missing.",
        );
      return json(await store.upload(userID, id, body.bytes));
    }
    return new Response(null, { status: 405 });
  };
}
