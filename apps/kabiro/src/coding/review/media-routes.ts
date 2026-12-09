import { z } from "zod";
import { json } from "../../platform/server/http";
import { CommandError } from "../../shared/command-error";
import type { createReviewMedia } from "./media";

export async function reviewRequestBody(request: Request, limit: number) {
  if (Number(request.headers.get("content-length")) > limit)
    throw new CommandError("conflict", "Review request exceeds its size limit");
  const reader = request.body?.getReader();
  if (!reader) throw new CommandError("conflict", "Review request body is required");
  const parts: Uint8Array[] = [];
  let bytes = 0,
    expired = false;
  const timer = setTimeout(() => {
    expired = true;
    void reader.cancel().catch(() => {});
  }, 5_000);
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > limit) {
        await reader.cancel();
        throw new CommandError("conflict", "Review request exceeds its size limit");
      }
      parts.push(chunk.value);
    }
    if (expired)
      throw new CommandError("conflict", "Review upload timed out. No correction was started.");
    return Buffer.concat(parts);
  } finally {
    clearTimeout(timer);
    reader.releaseLock();
  }
}

export function createReviewMediaRoutes(
  media: Pick<ReturnType<typeof createReviewMedia>, "read" | "still">,
) {
  return async (request: Request, userID: string): Promise<Response | undefined> => {
    const route = new URL(request.url).pathname.match(
      /^\/api\/changes\/([0-9a-f-]{36})\/review\/(stills|media\/([0-9a-f-]{36}))$/,
    );
    if (!route?.[1]) return undefined;
    const changeID = z.uuid().parse(route[1]);
    if (route[3] && request.method === "GET")
      return media.read(changeID, userID, z.uuid().parse(route[3]), request.headers.get("range"));
    if (route[2] === "stills" && request.method === "POST") {
      const form = await new Response(await reviewRequestBody(request, 2_162_688), {
        headers: { "content-type": request.headers.get("content-type") ?? "" },
      }).formData();
      const file = form.get("frame");
      if (!(file instanceof File) || file.size > 2_097_152)
        throw new CommandError("conflict", "Annotation frame exceeds the 2 MiB limit");
      let context: unknown;
      try {
        context = JSON.parse(String(form.get("context")));
      } catch {
        throw new CommandError("conflict", "Annotation context is not valid JSON");
      }
      return json(
        await media.still(
          changeID,
          userID,
          context,
          new Uint8Array(await file.arrayBuffer()),
          z.uuid().parse(form.get("id")),
        ),
        201,
      );
    }
    return new Response(null, { status: 405 });
  };
}
