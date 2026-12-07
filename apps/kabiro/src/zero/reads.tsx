import {
  type Accessor,
  createContext,
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  type ParentProps,
  untrack,
  useContext,
} from "solid-js";
import { zeroQueries } from "#zero-schema";
import { useZeroConnection, useZeroQuery } from "#zero-solid";
import { t } from "../i18n/client";
import { invalidateSharedReads } from "../server-functions/shared-reads";
import { createInvalidatedRead } from "./invalidated-read";

type ReadScope = {
  projectId: string;
  scope:
    | "lifecycle"
    | "ticket"
    | "conversation"
    | "review"
    | "knowledge"
    | "inputs"
    | "sources"
    | "releases"
    | "system"
    | "agents";
  resourceId: string;
};
type ReadSource = ReadScope | "inbox" | null;
type ReadObserver = (
  source: Accessor<ReadSource>,
  read: (signal: AbortSignal) => Promise<void>,
  onError?: (cause: unknown) => void,
) => void;
const KabiroReads = createContext<{
  observe: ReadObserver;
  errors: Accessor<readonly string[]>;
  retry(): void;
} | null>(null);

export function KabiroReadProvider(props: ParentProps) {
  const connection = useZeroConnection();
  const [errors, setErrors] = createSignal<Record<string, string>>({});
  const retries = new Set<() => void>();
  const wakeListeners = new Set<() => void>();
  createEffect(
    () => true,
    () => {
      if (typeof window === "undefined" || typeof document === "undefined") return;
      let lastWakeAt = 0;
      const wake = (event: Event) => {
        if (document.hidden) return;
        // Focus and visibilitychange often fire back-to-back on tab return; coalesce within 500ms.
        const now = Date.now();
        if (now - lastWakeAt < 500) return;
        lastWakeAt = now;
        invalidateSharedReads(event);
        for (const listener of wakeListeners) listener();
      };
      window.addEventListener("focus", wake);
      document.addEventListener("visibilitychange", wake);
      return () => {
        window.removeEventListener("focus", wake);
        document.removeEventListener("visibilitychange", wake);
      };
    },
  );
  const observe: ReadObserver = (source, read, onError) => {
    const versions = useZeroQuery(
      () => {
        const current = source();
        return current
          ? zeroQueries.readVersions.list(current === "inbox" ? { scope: "inbox" } : current)
          : null;
      },
      { ttl: "5m" },
    );
    const id = crypto.randomUUID();
    const clearError = (key: string) =>
      setErrors((previous) => {
        if (!(key in previous)) return previous;
        const next = { ...previous };
        delete next[key];
        return next;
      });
    createEffect(versions.error, (error) => {
      setErrors((previous) => {
        const next = { ...previous };
        if (error) next[`${id}:query`] = error.message ?? t("settingsOps.syncUpdatesLoadError");
        else delete next[`${id}:query`];
        return next;
      });
    });
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let retryDelayMS = 1_500;
    const clearRetryTimer = () => {
      if (retryTimer !== undefined) {
        clearTimeout(retryTimer);
        retryTimer = undefined;
      }
    };
    const refresh = createInvalidatedRead({
      read: async (signal) => {
        // The version/source memo owns invalidation. The read captures current
        // command scope once and must not subscribe to the values it publishes.
        await untrack(() => read(signal));
        clearRetryTimer();
        retryDelayMS = 1_500;
        clearError(`${id}:read`);
      },
      visible: () => !document.hidden && untrack(() => Boolean(source())),
      onError: (cause) => {
        setErrors((previous) => ({
          ...previous,
          [`${id}:read`]: t("settingsOps.syncReadsUnavailable"),
        }));
        onError?.(cause);
        // Self-heal transient read errors with bounded backoff so banners never stick forever.
        if (retryTimer === undefined && !document.hidden && untrack(() => Boolean(source()))) {
          const delay = retryDelayMS;
          retryDelayMS = Math.min(retryDelayMS * 2, 15_000);
          retryTimer = setTimeout(() => {
            retryTimer = undefined;
            if (!document.hidden && untrack(() => Boolean(source()))) void refresh.refresh();
          }, delay);
        }
      },
    });
    const retry = () => {
      invalidateSharedReads();
      versions.retry();
      void refresh.refresh();
    };
    const onWake = () => {
      void refresh.refresh();
    };
    wakeListeners.add(onWake);
    retries.add(retry);
    onCleanup(() => {
      clearRetryTimer();
      retries.delete(retry);
      wakeListeners.delete(onWake);
      refresh.stop();
      setErrors((previous) => {
        const next = { ...previous };
        delete next[`${id}:query`];
        delete next[`${id}:read`];
        return next;
      });
    });
    createEffect(
      () => JSON.stringify(source()),
      () => {
        clearError(`${id}:read`);
      },
    );
    const observation = createMemo(
      () => ({
        source: JSON.stringify(source()),
        revisions: versions
          .data()
          ?.map((row) => `${row.audience}:${row.resourceId}:${row.revision}`)
          .join("|"),
        complete: versions.completeness(),
        connected: connection.state()?.name === "connected",
      }),
      {
        equals: (a, b) =>
          a?.source === b?.source &&
          a?.revisions === b?.revisions &&
          a?.complete === b?.complete &&
          a?.connected === b?.connected,
      },
    );
    let observedRevisions: string | undefined;
    createEffect(observation, (current) => {
      if (current.source !== "null" && current.complete === "complete" && current.connected) {
        // A changed version means an in-flight shared read may predate it. The first
        // observation has no earlier answer to distrust, so it keeps sharing.
        if (observedRevisions !== undefined && observedRevisions !== current.revisions)
          invalidateSharedReads(`${current.source}|${current.revisions}`);
        observedRevisions = current.revisions ?? "";
        void refresh.refresh();
      }
    });
  };
  return KabiroReads({
    value: {
      observe,
      errors: () => Object.values(errors()),
      retry: () => {
        for (const retry of retries) retry();
      },
    },
    get children() {
      return props.children;
    },
  });
}

// Standalone UI fixtures keep their explicit initial/read actions. Production
// mounts these components under KabiroReadProvider, never a polling fallback.
export function observeKabiroRead(
  source: Accessor<ReadSource>,
  read: (signal: AbortSignal) => Promise<void>,
  onError?: (cause: unknown) => void,
) {
  const owner = useContext(KabiroReads);
  owner?.observe(source, read, onError);
  return Boolean(owner);
}

export function useKabiroReadStatus() {
  return useContext(KabiroReads);
}
