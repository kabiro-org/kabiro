import { useMatches, useRouter, useRouterState } from "@tanstack/solid-router";
import { createMemo, createSignal } from "solid-js";
import { createChangeEffect } from "../../shared/change-effect";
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
  fromDesktop?(): boolean;
  open(
    destination: KabiroDestination,
    replace?: boolean,
    options?: { fromDesktop?: boolean },
  ): void;
  retry(): void;
};

// Feature components also have isolated, non-routed browser fixtures.
export function useKabiroNavigation(): KabiroNavigation | undefined {
  let router: ReturnType<typeof useRouter> | undefined;
  try {
    router = useRouter({ warn: false });
  } catch {
    // Non-routed browser fixtures mount components without a RouterProvider.
    return undefined;
  }
  if (!router) return undefined;

  const activeRouter = router;
  const routeSnapshot = useRouterState({
    select: (state) => {
      const current = state.resolvedLocation ?? state.location;
      const navState = current.state as { fromDesktopNonce?: number } | undefined;
      return {
        pathname: current.pathname,
        fromDesktopNonce: navState?.fromDesktopNonce,
      };
    },
  });
  const pathname = () => routeSnapshot().pathname;
  const matches = useMatches();
  const location = createMemo(() => kabiroLocationFromMatches(matches(), pathname()), {
    equals: sameKabiroLocation,
  });
  const [hasFailure, setHasFailure] = createSignal(false);
  const failure = () => (hasFailure() ? t("common.navigationOpenLinkError") : "");
  let version = 0;
  let lastDesktopNonce = 0;
  let pendingDesktopNonce: number | undefined;
  let attempted:
    | { destination: KabiroDestination; replace: boolean; fromDesktop: boolean }
    | undefined;

  createChangeEffect(pathname, () => {
    version++;
    attempted = undefined;
    setHasFailure(false);
    if (
      pendingDesktopNonce !== undefined &&
      routeSnapshot().fromDesktopNonce !== pendingDesktopNonce
    ) {
      pendingDesktopNonce = undefined;
    }
  });

  function pathFor(destination: KabiroDestination): string {
    return activeRouter.buildLocation(kabiroRouteTarget(destination)).pathname;
  }

  function open(
    destination: KabiroDestination,
    replace = false,
    options?: { fromDesktop?: boolean },
  ) {
    const request = ++version;
    const target = kabiroRouteTarget(destination);
    const path = activeRouter.buildLocation(target).pathname;
    const fromDesktop = Boolean(options?.fromDesktop);
    setHasFailure(false);
    if (path === activeRouter.state.location.pathname) {
      attempted = undefined;
      return;
    }
    attempted = { destination, replace, fromDesktop };
    const nonce = fromDesktop ? ++lastDesktopNonce : undefined;
    pendingDesktopNonce = nonce;
    // The route tree supplies typed destinations; IDs are data, never URLs or access capabilities.
    void activeRouter
      .navigate({
        ...target,
        replace,
        ...(nonce !== undefined ? { state: { fromDesktopNonce: nonce } as never } : {}),
      })
      .catch(() => {
        if (request === version) setHasFailure(true);
      });
  }

  return {
    location,
    path: pathname,
    pathFor,
    failure,
    fromDesktop: () => {
      if (
        pendingDesktopNonce !== undefined &&
        routeSnapshot().fromDesktopNonce === pendingDesktopNonce
      ) {
        pendingDesktopNonce = undefined;
        return true;
      }
      return false;
    },
    open,
    retry() {
      if (attempted)
        open(attempted.destination, attempted.replace, { fromDesktop: attempted.fromDesktop });
    },
  };
}
