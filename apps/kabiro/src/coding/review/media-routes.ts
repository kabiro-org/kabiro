import { z } from "zod";
import type { createReviewMedia } from "./media";

const ROUTE_RE = /^\/api\/changes\/([0-9a-f-]{36})\/review\/media\/([0-9a-f-]{36})$/;

export function createReviewMediaRoutes(media: Pick<ReturnType<typeof createReviewMedia>, "read">) {
  return async (request: Request, userID: string): Promise<Response | undefined> => {
    const url = new URL(request.url);
    const route = ROUTE_RE.exec(url.pathname);
    if (!route?.[1] || !route[2]) return undefined;
    if (request.method !== "GET") return new Response(null, { status: 405 });
    return media.read(
      z.uuid().parse(route[1]),
      userID,
      z.uuid().parse(route[2]),
      request.headers.get("range"),
      request.headers.get("if-none-match"),
      url.searchParams.get("thumb") === "1",
    );
  };
}
