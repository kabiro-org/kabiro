import { useRouter, useRouterState } from "@tanstack/solid-router";
import {
  createContext,
  createEffect,
  createMemo,
  createSignal,
  type ParentProps,
  useContext,
} from "solid-js";
import { t } from "../i18n/client";
import { type KabiroLocation, kabiroLocation, kabiroPath } from "./location";

type Destination = Exclude<KabiroLocation, { view: "unavailable" }>;
export type KabiroNavigation = {
  location(): KabiroLocation;
  path(): string;
  failure(): string;
  open(destination: Destination, replace?: boolean): void;
  retry(): void;
};
const Navigation = createContext<KabiroNavigation | null>(null);

export function KabiroNavigationProvider(props: ParentProps) {
  const router = useRouter();
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const location = createMemo(() => kabiroLocation(pathname()));
  const [hasFailure, setHasFailure] = createSignal(false);
  const failure = () => (hasFailure() ? t("common.navigationOpenLinkError") : "");
  let version = 0;
  let attempted: { destination: Destination; replace: boolean } | undefined;
  createEffect(pathname, () => {
    version++;
    attempted = undefined;
    setHasFailure(false);
  });
  function navigate(destination: Destination, replace: boolean) {
    switch (destination.view) {
      case "home":
        return router.navigate({ to: "/", replace });
      case "inbox":
        return router.navigate({ to: "/inbox", replace });
      case "project":
        return router.navigate({
          to: "/projects/$projectId",
          params: { projectId: destination.projectID },
          replace,
        });
      case "ticket":
        return router.navigate({
          to: "/projects/$projectId/tickets/$ticketId",
          params: { projectId: destination.projectID, ticketId: destination.ticketID },
          replace,
        });
      case "agents":
        return router.navigate({
          to: "/projects/$projectId/agents",
          params: { projectId: destination.projectID },
          replace,
        });
      case "system":
        return router.navigate({
          to: "/projects/$projectId/system",
          params: { projectId: destination.projectID },
          replace,
        });
      case "knowledge":
        return destination.pageID
          ? router.navigate({
              to: "/projects/$projectId/wiki/$pageId",
              params: { projectId: destination.projectID, pageId: destination.pageID },
              replace,
            })
          : router.navigate({
              to: "/projects/$projectId/wiki",
              params: { projectId: destination.projectID },
              replace,
            });
      case "settings":
        return destination.projectID
          ? router.navigate({
              to: "/projects/$projectId/settings",
              params: { projectId: destination.projectID },
              replace,
            })
          : router.navigate({ to: "/settings", replace });
    }
  }
  function open(destination: Destination, replace = false) {
    const request = ++version;
    const path = kabiroPath(destination);
    setHasFailure(false);
    if (path === pathname()) {
      attempted = undefined;
      return;
    }
    attempted = { destination, replace };
    // The parser admits only these resource routes. The route tree supplies
    // typed destinations; IDs are data, never URLs or access capabilities.
    void navigate(destination, replace).catch(() => {
      if (request === version) setHasFailure(true);
    });
  }
  return Navigation({
    value: {
      location,
      path: pathname,
      failure,
      open,
      retry() {
        if (attempted) open(attempted.destination, attempted.replace);
      },
    },
    get children() {
      return props.children;
    },
  });
}

// Feature components also have isolated, non-routed browser fixtures.
export function useKabiroNavigation() {
  return useContext(Navigation) ?? undefined;
}
