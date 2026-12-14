import { createFileRoute, Outlet } from "@tanstack/solid-router";

export const Route = createFileRoute("/projects/$projectId")({
  staticData: { view: "project" },
  component: Outlet,
});
