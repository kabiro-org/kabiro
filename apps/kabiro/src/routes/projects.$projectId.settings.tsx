import { createFileRoute } from "@tanstack/solid-router";

export const Route = createFileRoute("/projects/$projectId/settings")({
  staticData: { view: "settings" },
  head: () => ({ meta: [{ title: "Settings · Kabiro" }] }),
});
