import { createFileRoute } from "@tanstack/solid-router";
import { z } from "zod";
import { prefetchIntoCache } from "../app/realtime/cache";
import { getPlanningKnowledgePage } from "../platform/server-functions/planning";

const uuidSchema = z.uuid();

export const Route = createFileRoute("/projects/$projectId/wiki/$pageId")({
  staticData: { view: "knowledge" },
  loader: ({ context, params }) => {
    const userId = context.sessionUserId;
    if (
      !userId ||
      !uuidSchema.safeParse(params.projectId).success ||
      !uuidSchema.safeParse(params.pageId).success
    )
      return;
    void prefetchIntoCache(
      context.queryCache,
      `planning:page:${userId}:${params.projectId}:${params.pageId}`,
      (signal) =>
        getPlanningKnowledgePage({
          signal,
          data: { projectId: params.projectId, id: params.pageId },
        }),
    );
  },
});
