import { createFileRoute } from "@tanstack/solid-router";
import { isUuid } from "../app/navigation/params";
import { prefetchIntoCache } from "../app/realtime/cache";
import { queryKeys } from "../app/realtime/query-keys";
import { getPlanningKnowledgePage } from "../platform/server-functions/planning";

export const Route = createFileRoute("/projects/$projectId/wiki/$pageId")({
  staticData: { view: "knowledge" },
  head: () => ({ meta: [{ title: "Wiki · Kabiro" }] }),
  loader: ({ context, params }) => {
    const userId = context.sessionUserId;
    if (!userId || !isUuid(params.projectId) || !isUuid(params.pageId)) return;
    void prefetchIntoCache(
      context.queryCache,
      queryKeys.planningPage(userId, params.projectId, params.pageId),
      (signal) =>
        getPlanningKnowledgePage({
          signal,
          data: { projectId: params.projectId, id: params.pageId },
        }),
    );
  },
  component: () => null,
});
