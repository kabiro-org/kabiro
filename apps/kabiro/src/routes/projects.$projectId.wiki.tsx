import { createFileRoute, Outlet } from "@tanstack/solid-router";

export const Route = createFileRoute("/projects/$projectId/wiki")({
  staticData: { view: "knowledge" },
  head: () => ({ meta: [{ title: "Wiki · Kabiro" }] }),
  component: Outlet,
});
