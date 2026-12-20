import { createFileRoute, Outlet } from "@tanstack/solid-router";
import { isUuid } from "../app/navigation/params";
import { prefetchIntoCache } from "../app/realtime/cache";
import { queryKeys } from "../app/realtime/query-keys";
import { getProjectLifecycle } from "../platform/server-functions/coding";
import { getPlanningBoard } from "../platform/server-functions/planning";

export const Route = createFileRoute("/projects/$projectId")({
  staticData: { view: "project" },
  staleTime: 10_000,
  head: () => ({ meta: [{ title: "Kabiro" }] }),
  loader: ({ context, params }) => {
    const userId = context.sessionUserId;
    if (!userId || !isUuid(params.projectId)) return;
    void prefetchIntoCache(
      context.queryCache,
      queryKeys.planningBoard(userId, params.projectId),
      (signal) =>
        getPlanningBoard({
          signal,
          data: { projectId: params.projectId, activeLimit: 201, historyLimit: 51 },
        }),
    );
    void prefetchIntoCache(context.queryCache, queryKeys.lifecycle(params.projectId), (signal) =>
      getProjectLifecycle({ signal, data: params.projectId }),
    );
  },
  component: Outlet,
});
