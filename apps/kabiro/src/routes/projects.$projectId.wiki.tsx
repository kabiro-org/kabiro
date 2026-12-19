import { createFileRoute, Outlet } from "@tanstack/solid-router";
import { z } from "zod";
import { prefetchIntoCache } from "../app/realtime/cache";
import { getPlanningKnowledgeOutline } from "../platform/server-functions/planning";

const uuidSchema = z.uuid();

export const Route = createFileRoute("/projects/$projectId/wiki")({
  staticData: { view: "knowledge" },
  head: () => ({ meta: [{ title: "Wiki · Kabiro" }] }),
  loader: ({ context, params }) => {
    const userId = context.sessionUserId;
    if (!userId || !uuidSchema.safeParse(params.projectId).success) return;
    void prefetchIntoCache(
      context.queryCache,
      `planning:outline:${userId}:${params.projectId}`,
      (signal) => getPlanningKnowledgeOutline({ signal, data: params.projectId }),
    );
  },
  component: Outlet,
});
