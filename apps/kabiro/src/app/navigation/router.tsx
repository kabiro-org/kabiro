import { useMatches, useNavigate, useRouter, useRouterState } from "@tanstack/solid-router";
import { createMemo, createSignal, onCleanup, untrack } from "solid-js";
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
  onFailureChange?(listener: (failure: string) => void): () => void;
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
  const navigate = useNavigate();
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
  const failureListeners = new Set<(failure: string) => void>();
  const publishFailure = (failed: boolean) => {
    setHasFailure(failed);
    const msg = failed ? t("common.navigationOpenLinkError") : "";
    for (const listener of failureListeners) listener(msg);
  };
  onCleanup(
    activeRouter.subscribe("onResolved", () => {
      if (untrack(hasFailure)) publishFailure(false);
    }),
  );
  let attempted: { destination: KabiroDestination; replace: boolean } | undefined;

  const pathFor = (destination: KabiroDestination) =>
    activeRouter.buildLocation(kabiroRouteTarget(destination)).pathname;

  function open(destination: KabiroDestination, replace = false) {
    const target = kabiroRouteTarget(destination);
    publishFailure(false);
    if (pathFor(destination) === activeRouter.state.location.pathname) {
      attempted = undefined;
      return;
    }
    attempted = { destination, replace };
    void navigate({ ...target, replace }).catch(() => {
      if (attempted?.destination === destination) publishFailure(true);
    });
  }

  return {
    location,
    path: pathname,
    pathFor,
    failure: () => (hasFailure() ? t("common.navigationOpenLinkError") : ""),
    onFailureChange: (listener: (failure: string) => void) => {
      failureListeners.add(listener);
      if (untrack(hasFailure)) listener(t("common.navigationOpenLinkError"));
      return () => {
        failureListeners.delete(listener);
      };
    },
    open,
    retry: () => {
      if (attempted) open(attempted.destination, attempted.replace);
    },
  };
}
