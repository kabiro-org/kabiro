import { createFileRoute } from "@tanstack/solid-router";
import { z } from "zod";
import { prefetchIntoCache } from "../app/realtime/cache";
import { getProjectSystemTopology } from "../platform/server-functions/coding";

const uuidSchema = z.uuid();
const systemSearchSchema = z.object({
  tab: z.enum(["topology", "releases", "signals"]).optional().catch(undefined),
});

export const Route = createFileRoute("/projects/$projectId/system")({
  staticData: { view: "system" },
  validateSearch: (search) => systemSearchSchema.parse(search),
  head: () => ({ meta: [{ title: "System · Kabiro" }] }),
  loader: ({ context, params }) => {
    if (!context.sessionUserId || !uuidSchema.safeParse(params.projectId).success) return;
    void prefetchIntoCache(context.queryCache, `system-studio:${params.projectId}`, (signal) =>
      getProjectSystemTopology({ signal, data: { projectId: params.projectId } }),
    );
  },
});
