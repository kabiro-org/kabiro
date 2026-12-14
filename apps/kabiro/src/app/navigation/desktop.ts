import { createSignal, onCleanup, untrack } from "solid-js";
import { createChangeEffect } from "../../shared/change-effect";
import type { KabiroDestination, KabiroLocation } from "./location";
import type { KabiroNavigation } from "./router";

export const unavailableLink =
  "This link is unavailable. You may not have access, or the item was removed.";

// Syncs TanStack Router transitions (direct links, Back/Forward) with the retained desktop.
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
  let inApply = false;
  let appliedKey: string | undefined;
  let publishedPath: string | undefined;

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

  createChangeEffect(
    () =>
      [
        options.navigation?.path(),
        options.navigation?.location(),
        options.ready(),
        options.accessKey(),
        retries(),
      ] as const,
    ([path, location, ready, access, retry]) => {
      if (!path || !location || !ready) return;
      const key = `${path}\0${access}\0${retry}`;
      if (key === appliedKey) return;
      appliedKey = key;
      const token = ++requestID;
      setFailure("");
      setPending(false);
      if (publishedPath === path) {
        publishedPath = undefined;
        return;
      }
      publishedPath = undefined;
      setPending(true);
      let operation: Promise<void> | void;
      inApply = true;
      try {
        operation = untrack(() => options.apply(location, () => token === requestID));
      } catch {
        setFailure(unavailableLink);
        setPending(false);
        return;
      } finally {
        inApply = false;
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
    },
  );

  return {
    failure,
    pending,
    retry() {
      if (options.navigation?.failure()) return options.navigation.retry();
      appliedKey = undefined;
      setRetries((n) => n + 1);
    },
    publish(location: KabiroDestination, replace = false) {
      if (!options.navigation || inApply) return;
      requestID++;
      setFailure("");
      setPending(false);
      const nextPath = options.navigation.pathFor(location);
      publishedPath = nextPath === options.navigation.path() ? undefined : nextPath;
      options.navigation.open(location, replace);
    },
  };
}
