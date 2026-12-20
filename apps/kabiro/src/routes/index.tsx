import { createFileRoute } from "@tanstack/solid-router";
import { routeHead } from "../app/navigation/route-helpers";

export const Route = createFileRoute("/")({
  staticData: { view: "home" },
  head: () => routeHead(),
  component: () => null,
});
