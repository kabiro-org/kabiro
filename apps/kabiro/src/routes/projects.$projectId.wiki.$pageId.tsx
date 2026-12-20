import { createFileRoute } from "@tanstack/solid-router";
import { preloadWikiPage, routeHead } from "../app/navigation/route-helpers";

export const Route = createFileRoute("/projects/$projectId/wiki/$pageId")({
  staticData: { view: "knowledge" },
  head: () => routeHead("Wiki"),
  loader: ({ context, params }) =>
    preloadWikiPage(context.preloads, context.sessionUserId, params.projectId, params.pageId),
  component: () => null,
});
