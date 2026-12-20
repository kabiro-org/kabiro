import { createFileRoute } from "@tanstack/solid-router";

export const Route = createFileRoute("/")({
  staticData: { view: "home" },
  head: () => ({ meta: [{ title: "Kabiro" }] }),
  component: () => null,
});
