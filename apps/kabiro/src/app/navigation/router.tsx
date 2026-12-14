import { useMatches, useRouter, useRouterState } from "@tanstack/solid-router";
import { createMemo, createSignal } from "solid-js";
import { t } from "../i18n/client";
import {
  type KabiroDestination,
  type KabiroLocation,
  kabiroLocationFromMatches,
  kabiroRouteTarget,
  sameKabiroLocation,
} from "./location";

export type KabiroNavigation = {
  location(): KabiroLocation;
  path(): string;
  pathFor(destination: KabiroDestination): string;
  failure(): string;
  open(destination: KabiroDestination, replace?: boolean): void;
  retry(): void;
};

// Feature components also have isolated, non-routed browser fixtures.
export function useKabiroNavigation(): KabiroNavigation | undefined {
  let router: ReturnType<typeof useRouter> | undefined;
  try {
    router = useRouter({ warn: false });
  } catch {
    return undefined;
  }
  if (!router) return undefined;

  const activeRouter = router;
  const pathname = useRouterState({
    select: (state) => (state.resolvedLocation ?? state.location).pathname,
  });
  const matches = useMatches();
  const location = createMemo(() => kabiroLocationFromMatches(matches(), pathname()), {
    equals: sameKabiroLocation,
  });
  const [hasFailure, setHasFailure] = createSignal(() => {
    pathname();
    return false;
  });
  let attempted: { destination: KabiroDestination; replace: boolean } | undefined;

  const pathFor = (destination: KabiroDestination) =>
    activeRouter.buildLocation(kabiroRouteTarget(destination)).pathname;

  function open(destination: KabiroDestination, replace = false) {
    const target = kabiroRouteTarget(destination);
    const nextPath = activeRouter.buildLocation(target).pathname;
    setHasFailure(false);
    if (nextPath === activeRouter.state.location.pathname) {
      attempted = undefined;
      return;
    }
    attempted = { destination, replace };
    void activeRouter.navigate({ ...target, replace }).catch(() => {
      if (attempted?.destination === destination) setHasFailure(true);
    });
  }

  return {
    location,
    path: pathname,
    pathFor,
    failure: () => (hasFailure() ? t("common.navigationOpenLinkError") : ""),
    open,
    retry: () => {
      if (attempted) open(attempted.destination, attempted.replace);
    },
  };
}
