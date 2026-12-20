import { z } from "zod";
import { json, readBoundedRequestBody } from "../../platform/server/http";
import { CommandError } from "../../shared/command-error";
import type { createReviewMedia } from "./media";

async function parseStillUpload(request: Request) {
  const body = await readBoundedRequestBody(request, { maxBytes: 2_162_688, timeoutMs: 5_000 });
  if (!body.ok) {
    if (body.reason === "too-large")
      throw new CommandError("conflict", "Review request exceeds its size limit");
    if (body.reason === "timeout")
      throw new CommandError("conflict", "Review upload timed out. No correction was started.");
    throw new CommandError("conflict", "Review request body is required");
  }
  const form = await new Response(body.bytes, {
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
  return {
    id: z.uuid().parse(form.get("id")),
    context,
    bytes: new Uint8Array(await file.arrayBuffer()),
  };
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
      return media.read(
        changeID,
        userID,
        z.uuid().parse(route[3]),
        request.headers.get("range"),
        request.headers.get("if-none-match"),
      );
    if (route[2] === "stills" && request.method === "POST") {
      const upload = await parseStillUpload(request);
      return json(
        await media.still(changeID, userID, upload.context, upload.bytes, upload.id),
        201,
      );
    }
    return new Response(null, { status: 405 });
  };
}
