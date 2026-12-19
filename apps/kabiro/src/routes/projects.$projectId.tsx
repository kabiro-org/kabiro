import { createFileRoute, Outlet } from "@tanstack/solid-router";
import { z } from "zod";
import { prefetchIntoCache } from "../app/realtime/cache";
import { getProjectLifecycle } from "../platform/server-functions/coding";
import { getPlanningBoard } from "../platform/server-functions/planning";

const uuidSchema = z.uuid();

export const Route = createFileRoute("/projects/$projectId")({
  staticData: { view: "project" },
  loader: ({ context, params }) => {
    const userId = context.sessionUserId;
    if (!userId || !uuidSchema.safeParse(params.projectId).success) return;
    void prefetchIntoCache(
      context.queryCache,
      `planning:board:${userId}:${params.projectId}`,
      (signal) =>
        getPlanningBoard({
          signal,
          data: { projectId: params.projectId, activeLimit: 201, historyLimit: 51 },
        }),
    );
    void prefetchIntoCache(context.queryCache, `lifecycle:${params.projectId}`, (signal) =>
      getProjectLifecycle({ signal, data: params.projectId }),
    );
  },
  component: Outlet,
});
