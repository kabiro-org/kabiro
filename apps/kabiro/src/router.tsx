import { createRouter } from "@tanstack/solid-router";
import type { KabiroRouteView } from "./app/navigation/location";
import { createLiveQueryCache } from "./app/realtime/cache";
import { routeTree } from "./routeTree.gen";

export function getRouter() {
  return createRouter({
    routeTree,
    context: {
      queryCache: createLiveQueryCache(),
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
