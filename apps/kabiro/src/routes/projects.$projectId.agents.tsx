import { createFileRoute } from "@tanstack/solid-router";

export const Route = createFileRoute("/projects/$projectId/agents")({
  staticData: { view: "agents" },
  head: () => ({ meta: [{ title: "Agents · Kabiro" }] }),
});
