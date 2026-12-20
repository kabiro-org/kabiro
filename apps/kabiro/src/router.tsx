import { createRouter } from "@tanstack/solid-router";
import type { KabiroRouteView } from "./app/navigation/params";
import { createPreloadStore } from "./app/realtime/reads";
import { routeTree } from "./routeTree.gen";

const ROUTE_STALE_TIME_MS = 10_000;

export function getRouter() {
  return createRouter({
    routeTree,
    context: {
      preloads: createPreloadStore(),
      sessionUserId: undefined as string | undefined,
    },
    defaultStaleTime: ROUTE_STALE_TIME_MS,
    defaultPreload: "intent",
    defaultPreloadStaleTime: ROUTE_STALE_TIME_MS,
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
