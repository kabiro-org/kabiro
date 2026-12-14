import { createSignal, onCleanup, untrack } from "solid-js";
import { createChangeEffect } from "../../shared/change-effect";
import type { KabiroDestination, KabiroLocation } from "./location";
import type { KabiroNavigation } from "./router";

export const unavailableLink =
  "This link is unavailable. You may not have access, or the item was removed.";

// Coordinates route intent with a persistent desktop. Internal selections are
// already applied; Back/Forward and direct links must restore the resource.
export function createDesktopNavigation(options: {
  navigation: KabiroNavigation | undefined;
  ready(): boolean;
  accessKey(): string;
  apply(location: KabiroLocation, current: () => boolean): Promise<void> | void;
}) {
  const [failure, setFailure] = createSignal("");
  const [pending, setPending] = createSignal(false);
  const [retries, setRetries] = createSignal(0);
  let version = 0,
    applying = false,
    opening = false;
  let last: string | undefined, lastPath: string | undefined, published: string | undefined;
  onCleanup(() => version++);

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
      if (!path || !location) return;
      if (!ready) {
        // A reconnect may temporarily make cached query completeness unknown.
        // It must not replay an already-open route and hide a local draft.
        if (opening || path !== lastPath) {
          version++;
          last = undefined;
          opening = false;
          setPending(false);
        }
        return;
      }
      const key = JSON.stringify([path, access, retry]);
      if (key === last) return;
      last = key;
      const request = ++version;
      setFailure("");
      setPending(false);
      const pathChanged = lastPath !== path;
      lastPath = path;
      const isDesktopEcho =
        pathChanged && (options.navigation?.fromDesktop?.() || published === path);
      published = undefined;
      if (isDesktopEcho) return;
      opening = true;
      setPending(true);
      let operation: Promise<void> | void;
      applying = true;
      try {
        // Route intent is fully tracked above. Applying it is an imperative
        // transition, not a subscription to every editor/window it inspects.
        operation = untrack(() => options.apply(location, () => request === version));
      } catch {
        opening = false;
        setFailure(unavailableLink);
        setPending(false);
        return;
      } finally {
        applying = false;
      }
      void Promise.resolve(operation).then(
        () => {
          if (request === version) {
            opening = false;
            setPending(false);
          }
        },
        () => {
          if (request === version) {
            opening = false;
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
      if (options.navigation?.failure()) {
        options.navigation.retry();
        return;
      }
      last = undefined;
      setRetries((value) => value + 1);
    },
    publish(location: KabiroDestination, replace = false) {
      if (!options.navigation || applying) return;
      version++;
      opening = false;
      setFailure("");
      setPending(false);
      const path = options.navigation.pathFor(location);
      published = path === options.navigation.path() ? undefined : path;
      options.navigation.open(location, replace, { fromDesktop: true });
    },
  };
}
