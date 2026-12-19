import { createRouter } from "@tanstack/solid-router";
import type { KabiroRouteView } from "./app/navigation/location";
import { routeTree } from "./routeTree.gen";

export function getRouter() {
  return createRouter({
    routeTree,
    defaultNotFoundComponent: () => null,
  });
}

declare module "@tanstack/solid-router" {
  interface Register {
    router: ReturnType<typeof getRouter>;
  }
  interface StaticDataRouteOption {
    view?: KabiroRouteView;
  }
}
