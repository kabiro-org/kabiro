import { createFileRoute, Outlet } from "@tanstack/solid-router";

export const Route = createFileRoute("/projects/$projectId/wiki")({
  staticData: { view: "knowledge" },
  component: Outlet,
});
