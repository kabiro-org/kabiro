import { createFileRoute, Outlet } from "@tanstack/solid-router";
import { preloadProjectRoute, routeHead } from "../app/navigation/route-helpers";

export const Route = createFileRoute("/projects/$projectId")({
  staticData: { view: "project" },
  head: () => routeHead(),
  loader: ({ context, params }) => preloadProjectRoute(context, params.projectId),
  component: Outlet,
});
