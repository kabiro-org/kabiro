import { createFileRoute } from "@tanstack/solid-router";
import { routeHead } from "../app/navigation/route-helpers";

export const Route = createFileRoute("/projects/$projectId/wiki/$pageId")({
  staticData: { view: "knowledge" },
  head: () => routeHead("Wiki"),
  component: () => null,
});
