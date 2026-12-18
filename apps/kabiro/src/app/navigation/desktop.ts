import { createMemo, createSignal, onCleanup, untrack } from "solid-js";
import { createChangeEffect } from "../../shared/change-effect";
import { type KabiroDestination, type KabiroLocation, kabiroLocationKey } from "./location";
import type { KabiroNavigation } from "./router";

export const unavailableLink =
  "This link is unavailable. You may not have access, or the item was removed.";

// Drives desktop state one-way from TanStack Router transitions (direct links, navigate, Back/Forward).
export function createDesktopNavigation(options: {
  navigation: KabiroNavigation | undefined;
  ready(): boolean;
  accessKey(): string;
  apply(location: KabiroLocation, current: () => boolean): Promise<void> | void;
  onPendingChange?: (pending: boolean) => void;
  onFailureChange?: (failure: string) => void;
}) {
  const [failure, setFailureSignal] = createSignal("");
  const [pending, setPendingSignal] = createSignal(false);
  const [retries, setRetries] = createSignal(0);
  let requestID = 0;

  const setFailure = (msg: string) => {
    setFailureSignal(msg);
    options.onFailureChange?.(msg);
  };
  const setPending = (next: boolean) => {
    setPendingSignal(next);
    options.onPendingChange?.(next);
  };
  onCleanup(() => {
    requestID++;
    options.onPendingChange?.(false);
    options.onFailureChange?.("");
  });

  // Retain previous key while !ready() so transient cache recovery never replays a route over local drafts.
  const routeKey = createMemo<string | undefined>((prev) => {
    if (!options.ready()) return prev;
    const path = options.navigation?.path();
    const loc = options.navigation?.location();
    return path && loc
      ? `${path}\0${kabiroLocationKey(loc)}\0${options.accessKey()}\0${retries()}`
      : undefined;
  });

  createChangeEffect(routeKey, (key) => {
    if (!key) return;
    const location = untrack(() => options.navigation?.location());
    if (!location) return;
    const token = ++requestID;
    setFailure("");
    setPending(true);
    let operation: Promise<void> | void;
    try {
      operation = untrack(() => options.apply(location, () => token === requestID));
    } catch {
      setFailure(unavailableLink);
      setPending(false);
      return;
    }
    void Promise.resolve(operation).then(
      () => token === requestID && setPending(false),
      () => {
        if (token === requestID) {
          setFailure(unavailableLink);
          setPending(false);
        }
      },
    );
  });

  return {
    failure,
    pending,
    retry() {
      if (options.navigation?.failure()) return options.navigation.retry();
      setRetries((n) => n + 1);
    },
    publish(location: KabiroDestination, replace = false) {
      if (!options.navigation) return;
      requestID++;
      setFailure("");
      setPending(false);
      options.navigation.open(location, replace);
    },
  };
}
