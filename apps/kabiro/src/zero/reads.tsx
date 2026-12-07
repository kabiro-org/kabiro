import {
  type Accessor,
  createContext,
  createEffect,
  createSignal,
  onCleanup,
  type ParentProps,
  untrack,
  useContext,
} from "solid-js";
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
type InvalidationPayload = {
  projectId: string;
  scope: string;
  resourceId: string;
};
type ObserverRegistration = {
  matches(payload: InvalidationPayload): boolean;
  invalidate(): void;
  resync(): void;
};

const KabiroReads = createContext<{
  observe: ReadObserver;
  errors: Accessor<readonly string[]>;
  retry(): void;
} | null>(null);

function matchesSource(current: ReadSource, payload: InvalidationPayload): boolean {
  if (!current) return false;
  if (current === "inbox") return payload.scope === "inbox";
  return (
    current.scope === payload.scope &&
    current.projectId === payload.projectId &&
    current.resourceId === payload.resourceId
  );
}

export function KabiroReadProvider(props: ParentProps) {
  const [errors, setErrors] = createSignal<Record<string, string>>({});
  const retries = new Set<() => void>();
  const observers = new Set<ObserverRegistration>();

  const resyncAll = (reason?: unknown) => {
    invalidateSharedReads(reason);
    for (const observer of observers) observer.resync();
  };

  // Single shared lock-free SSE invalidation stream per browser tab.
  createEffect(
    () => true,
    () => {
      if (typeof window === "undefined" || typeof EventSource === "undefined") return;
      let eventSource: EventSource | undefined;
      let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
      let closed = false;
      let everConnected = false;
      let seq = 0;

      const clearReconnect = () => {
        if (reconnectTimer !== undefined) {
          clearTimeout(reconnectTimer);
          reconnectTimer = undefined;
        }
      };

      const connect = () => {
        if (closed) return;
        clearReconnect();
        const stream = new EventSource("/api/events/invalidation", { withCredentials: true });
        eventSource = stream;

        stream.addEventListener("ready", () => {
          const reconnected = everConnected;
          everConnected = true;
          if (reconnected) resyncAll("sse:reconnect");
        });

        stream.addEventListener("resync", () => {
          resyncAll("sse:resync");
        });

        stream.addEventListener("invalidate", (event) => {
          if (!(event instanceof MessageEvent) || typeof event.data !== "string") return;
          let payload: InvalidationPayload;
          try {
            payload = JSON.parse(event.data) as InvalidationPayload;
          } catch {
            // Ignore malformed SSE payloads rather than disrupting other observers.
            return;
          }
          const token = `${payload.scope}:${payload.projectId}:${payload.resourceId}:${++seq}`;
          let matched = false;
          for (const observer of observers) {
            if (!observer.matches(payload)) continue;
            if (!matched) {
              matched = true;
              invalidateSharedReads(token);
            }
            observer.invalidate();
          }
        });

        stream.onerror = () => {
          if (closed || stream.readyState === EventSource.CONNECTING) return;
          stream.close();
          if (eventSource === stream) eventSource = undefined;
          reconnectTimer = setTimeout(connect, 2_000);
        };
      };

      connect();
      return () => {
        closed = true;
        clearReconnect();
        eventSource?.close();
        eventSource = undefined;
      };
    },
  );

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
        resyncAll(event);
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
    const id = crypto.randomUUID();
    const clearError = (key: string) =>
      setErrors((previous) => {
        if (!(key in previous)) return previous;
        const next = { ...previous };
        delete next[key];
        return next;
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
        // The source/SSE observer owns invalidation. The read captures current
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
      void refresh.refresh();
    };
    const registration: ObserverRegistration = {
      matches: (payload) => untrack(() => matchesSource(source(), payload)),
      invalidate: () => {
        void refresh.refresh();
      },
      resync: () => {
        if (untrack(() => Boolean(source()))) void refresh.refresh();
      },
    };
    observers.add(registration);
    retries.add(retry);
    onCleanup(() => {
      clearRetryTimer();
      retries.delete(retry);
      observers.delete(registration);
      refresh.stop();
      setErrors((previous) => {
        const next = { ...previous };
        delete next[`${id}:read`];
        return next;
      });
    });
    createEffect(
      () => JSON.stringify(source()),
      (serialized) => {
        clearError(`${id}:read`);
        if (serialized !== "null") void refresh.refresh();
      },
    );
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
