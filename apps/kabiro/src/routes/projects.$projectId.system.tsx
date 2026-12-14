import { createFileRoute } from "@tanstack/solid-router";

export const Route = createFileRoute("/projects/$projectId/system")({
  staticData: { view: "system" },
  head: () => ({ meta: [{ title: "System · Kabiro" }] }),
});
