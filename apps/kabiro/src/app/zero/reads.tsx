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
import { invalidateSharedReads } from "../../platform/server-functions/shared-reads";
import { t } from "../i18n/client";
import { createInvalidatedRead } from "./invalidated-read";

export const SYSTEM_SCOPE_PROJECT_ID = "00000000-0000-0000-0000-000000000000";
const SSE_RECONNECT_BASE_MS = 500;
const SSE_RECONNECT_MAX_MS = 15_000;

export function nextReconnectDelayMs(
  currentDelayMs: number,
  random: () => number = Math.random,
): { readonly delayMs: number; readonly nextBaseMs: number } {
  const clamped = Math.max(SSE_RECONNECT_BASE_MS, Math.min(currentDelayMs, SSE_RECONNECT_MAX_MS));
  const jittered = Math.round(clamped * (0.75 + random() * 0.5));
  return {
    delayMs: Math.min(jittered, SSE_RECONNECT_MAX_MS),
    nextBaseMs: Math.min(clamped * 2, SSE_RECONNECT_MAX_MS),
  };
}

type ReadScope = {
  projectId: string;
  scope:
    | "lifecycle"
    | "ticket"
    | "conversation"
    | "review"
    | "knowledge"
    | "agents"
    | "system"
    | "releases"
    | "inputs"
    | "sources"
    | "personal-coding";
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
  if (current.scope !== payload.scope) return false;
  if (current.scope === "sources" && payload.projectId === SYSTEM_SCOPE_PROJECT_ID) return true;
  return current.projectId === payload.projectId && current.resourceId === payload.resourceId;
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
  // Avoids focus/visibility RPC storms while EventSource is OPEN and healthy.
  createEffect(
    () => true,
    () => {
      if (typeof window === "undefined" || typeof document === "undefined") return;
      let eventSource: EventSource | undefined;
      let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
      let reconnectDelayMs = SSE_RECONNECT_BASE_MS;
      let closed = false;
      let everConnected = false;
      let seq = 0;
      let lastWakeAt = 0;

      const isStreamOpen = () =>
        typeof EventSource !== "undefined" && eventSource?.readyState === EventSource.OPEN;

      const clearReconnect = () => {
        if (reconnectTimer !== undefined) {
          clearTimeout(reconnectTimer);
          reconnectTimer = undefined;
        }
      };

      const connect = () => {
        if (closed || typeof EventSource === "undefined") return;
        clearReconnect();
        const stream = new EventSource("/api/events/invalidation", { withCredentials: true });
        eventSource = stream;

        stream.addEventListener("ready", () => {
          reconnectDelayMs = SSE_RECONNECT_BASE_MS;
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
          const { delayMs, nextBaseMs } = nextReconnectDelayMs(reconnectDelayMs);
          reconnectDelayMs = nextBaseMs;
          clearReconnect();
          reconnectTimer = setTimeout(connect, delayMs);
        };
      };

      const onOnline = () => {
        if (document.hidden) return;
        if (!isStreamOpen()) {
          reconnectDelayMs = SSE_RECONNECT_BASE_MS;
          connect();
        }
        resyncAll("online");
      };

      const wake = (event: Event) => {
        if (document.hidden) return;
        // Focus and visibilitychange often fire back-to-back on tab return; coalesce within 2s.
        const now = Date.now();
        if (now - lastWakeAt < 2_000) return;
        lastWakeAt = now;
        if (!isStreamOpen() && typeof EventSource !== "undefined") connect();
        resyncAll(event);
      };

      connect();
      window.addEventListener("online", onOnline);
      window.addEventListener("focus", wake);
      document.addEventListener("visibilitychange", wake);
      return () => {
        closed = true;
        clearReconnect();
        window.removeEventListener("online", onOnline);
        window.removeEventListener("focus", wake);
        document.removeEventListener("visibilitychange", wake);
        eventSource?.close();
        eventSource = undefined;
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
