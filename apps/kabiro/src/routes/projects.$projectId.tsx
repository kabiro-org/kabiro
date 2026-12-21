import { createFileRoute, Outlet } from "@tanstack/solid-router";
import { routeHead } from "../app/navigation/route-helpers";

export const Route = createFileRoute("/projects/$projectId")({
  staticData: { view: "project" },
  head: () => routeHead(),
  component: Outlet,
});
