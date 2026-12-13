import { type Accessor, createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import { t } from "../i18n/client";
import { notify } from "../ui/toast";
import type { PlanningQueryError } from "./planning-state";
import { browserOnline, useKabiroReadConnection, useKabiroReadStatus } from "./reads";

const SYNC_TOAST_ID = "kabiro:sync-status";

type QueryStatus = {
  loading(): boolean;
  error(): PlanningQueryError | undefined;
  retry(): void;
};

function createDebouncedFlag(active: Accessor<boolean>, delayMs: number): Accessor<boolean> {
  const [flagged, setFlagged] = createSignal(false);
  createEffect(active, (isActive) => {
    if (!isActive) {
      setFlagged(false);
      return;
    }
    const timer = setTimeout(() => setFlagged(true), delayMs);
    return () => clearTimeout(timer);
  });
  return flagged;
}

function resolveSyncErrorMessage(params: {
  state: string | undefined;
  waited: boolean;
  errorWaited: boolean;
  hasPartialErrors: boolean;
  readError: string;
}): string | undefined {
  const { state, waited, errorWaited, hasPartialErrors, readError } = params;
  if (state === "disconnected") return waited ? t("settingsOps.syncInterrupted") : "";
  if (state === "error") return errorWaited ? t("settingsOps.syncInterrupted") : "";
  if (hasPartialErrors) return errorWaited ? t("settingsOps.syncPartialReconnect") : "";
  if (readError) return t("settingsOps.syncPaused");
  return undefined;
}

export function PlanningSyncStatus(props: {
  queries: readonly QueryStatus[];
  readError: string;
  onRetry(): Promise<void>;
}) {
  const connection = useKabiroReadConnection();
  const reads = useKabiroReadStatus();
  const [retrying, setRetrying] = createSignal(false);

  // Automatically heal non-SSE query errors whenever the SSE stream returns to connected.
  let wasConnected = false;
  createEffect(
    () => connection.state()?.name,
    (state) => {
      if (state === "connected") {
        if (!wasConnected) {
          wasConnected = true;
          return;
        }
        for (const query of props.queries) {
          if (query.error()) query.retry();
        }
      } else if (state && state !== "connecting") {
        wasConnected = true;
      }
    },
  );

  const hasPartialErrors = () =>
    props.queries.some((query) => Boolean(query.error())) || Boolean(reads?.errors().length);

  const progress = () => {
    const state = connection.state()?.name;
    if (connection.hiddenTabDisconnect()) return "";
    if (state === "connecting" || state === "disconnected") return t("settingsOps.syncConnecting");
    if (props.queries.some((query) => query.loading())) return t("settingsOps.syncLoadingWork");
    return "";
  };

  const hasError = () => {
    const state = connection.state()?.name;
    if (state === "needs-auth" || connection.hiddenTabDisconnect()) return false;
    return state === "error" || hasPartialErrors();
  };

  // Routine startup & brief reconnects stay invisible unless they genuinely stall (>5s / >1.5s).
  const waited = createDebouncedFlag(() => progress() !== "", 5_000);
  const errorWaited = createDebouncedFlag(hasError, 1_500);

  async function retry() {
    if (retrying()) return;
    setRetrying(true);
    try {
      if (connection.state()?.name !== "connected") connection.reconnectNow();
      for (const query of props.queries) {
        if (query.error()) query.retry();
      }
      reads?.retry();
      await props.onRetry();
    } catch {
      /* Surface failure through sync/read error signals. */
    } finally {
      setRetrying(false);
    }
  }

  const message = () => {
    const state = connection.state()?.name;
    if (state === "needs-auth") return t("settingsOps.syncSessionExpired");
    if (connection.hiddenTabDisconnect()) return "";
    if (!browserOnline()) return t("settingsOps.syncOffline");
    const errorMessage = resolveSyncErrorMessage({
      state,
      waited: waited(),
      errorWaited: errorWaited(),
      hasPartialErrors: hasPartialErrors(),
      readError: props.readError,
    });
    if (errorMessage !== undefined) return errorMessage;
    return waited() ? progress() : "";
  };

  const showRetry = () => {
    const state = connection.state()?.name;
    if (state === "needs-auth" || !browserOnline()) return false;
    return Boolean(props.readError) || (hasError() && errorWaited());
  };

  const toastSnapshot = createMemo(
    () => {
      const text = message();
      return {
        text,
        needsAuth: connection.state()?.name === "needs-auth",
        isProgress: text !== "" && text === progress(),
        canRetry: showRetry(),
        busy: retrying(),
      } as const;
    },
    {
      equals: (prev, next) =>
        prev.text === next.text &&
        prev.needsAuth === next.needsAuth &&
        prev.isProgress === next.isProgress &&
        prev.canRetry === next.canRetry &&
        prev.busy === next.busy,
    },
  );

  createEffect(toastSnapshot, (snapshot) => {
    if (!snapshot.text) {
      notify.dismiss(SYNC_TOAST_ID);
      return;
    }
    const action = snapshot.needsAuth
      ? {
          label: t("settingsOps.syncSignInAgainBtn"),
          onAction: () => location.reload(),
          dismiss: false,
        }
      : snapshot.canRetry
        ? {
            label: t("common.retry"),
            onAction: () => retry(),
            dismiss: false,
          }
        : undefined;
    const options = {
      id: SYNC_TOAST_ID,
      duration: Infinity,
      dismissible: false,
      action,
      meta: {
        role: "status" as const,
        ariaLabel: t("settingsOps.syncAriaLabel"),
        className: "sync-notice",
        transient: snapshot.isProgress,
      },
    };
    if (snapshot.isProgress) notify.loading(snapshot.text, options);
    else if (snapshot.needsAuth) notify.error(snapshot.text, options);
    else notify.warning(snapshot.text, options);
  });

  onCleanup(() => {
    notify.dismiss(SYNC_TOAST_ID);
  });

  return null;
}
