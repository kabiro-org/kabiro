import { createRouter } from "@tanstack/solid-router";
import type { KabiroRouteView } from "./app/navigation/params";
import { createPreloadStore } from "./app/realtime/reads";
import { routeTree } from "./routeTree.gen";

export function getRouter() {
  return createRouter({
    routeTree,
    context: {
      preloads: createPreloadStore(),
      sessionUserId: undefined as string | undefined,
    },
    defaultPreload: "intent",
    defaultPreloadStaleTime: 10_000,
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
