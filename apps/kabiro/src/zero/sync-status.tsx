import type { ErroredQuery, ResultType } from "@rocicorp/zero";
import { createEffect, createSignal, Show } from "solid-js";
import { useZeroConnection } from "#zero-solid";
import { t } from "../i18n/client";
import { Button } from "../ui/button";
import { useKabiroReadStatus } from "./reads";

type QueryStatus = {
  completeness(): ResultType;
  error(): ErroredQuery | undefined;
  retry(): void;
};

function resolveSyncErrorMessage(params: {
  state: string | undefined;
  waited: boolean;
  errorWaited: boolean;
  hasPartialErrors: boolean;
  readError: string;
}): string | undefined {
  const { state, waited, errorWaited, hasPartialErrors, readError } = params;
  if (state === "disconnected") return waited ? t("settingsOps.syncInterrupted") : "";
  if (state === "error" || state === "closed")
    return errorWaited ? t("settingsOps.syncInterrupted") : "";
  if (hasPartialErrors) return errorWaited ? t("settingsOps.syncPartialReconnect") : "";
  if (readError) return t("settingsOps.syncPaused");
  return undefined;
}

export function PlanningSyncStatus(props: {
  queries: readonly QueryStatus[];
  readError: string;
  onRetry(): Promise<void>;
}) {
  const connection = useZeroConnection();
  const reads = useKabiroReadStatus();
  const [waited, setWaited] = createSignal(false);
  const [errorWaited, setErrorWaited] = createSignal(false);
  const [retrying, setRetrying] = createSignal(false);
  const [online, setOnline] = createSignal(typeof navigator === "undefined" || navigator.onLine);
  // Some screens hold no shared query, so the connection state alone would stay silent offline.
  createEffect(
    () => undefined,
    () => {
      const update = () => setOnline(navigator.onLine);
      window.addEventListener("online", update);
      window.addEventListener("offline", update);
      return () => {
        window.removeEventListener("online", update);
        window.removeEventListener("offline", update);
      };
    },
  );
  // Automatically heal query/read state whenever Zero returns to connected.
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
        reads?.retry();
        void props.onRetry().catch(() => {});
      } else if (state && state !== "initializing") {
        wasConnected = true;
      }
    },
  );
  const progress = () => {
    const state = connection.state()?.name;
    if (connection.hiddenTabDisconnect()) return "";
    if (connection.automaticRecovery()) return t("settingsOps.syncReconnecting");
    if (state === "connecting" || state === "disconnected") return t("settingsOps.syncConnecting");
    if (props.queries.some((query) => query.completeness() === "unknown"))
      return t("settingsOps.syncLoadingWork");
    return "";
  };
  const hasError = () => {
    const state = connection.state()?.name;
    if (state === "needs-auth" || connection.hiddenTabDisconnect()) return false;
    return (
      state === "error" ||
      state === "closed" ||
      props.queries.some((query) => Boolean(query.error())) ||
      Boolean(reads?.errors().length)
    );
  };
  // Routine startup & brief reconnects stay invisible unless they genuinely stall (>5s).
  createEffect(
    () => progress() !== "",
    (active) => {
      if (!active) {
        setWaited(false);
        return;
      }
      const timer = setTimeout(() => setWaited(true), 5_000);
      return () => clearTimeout(timer);
    },
  );
  // Track sync errors with their own debounce independent of progress().
  createEffect(
    () => hasError(),
    (active) => {
      if (!active) {
        setErrorWaited(false);
        return;
      }
      const timer = setTimeout(() => setErrorWaited(true), 1_500);
      return () => clearTimeout(timer);
    },
  );
  async function retry() {
    if (retrying()) return;
    setRetrying(true);
    try {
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
    // Background-tab sleep reconnects transparently when the tab regains focus.
    if (connection.hiddenTabDisconnect()) return "";
    if (connection.automaticRecovery()) return waited() ? progress() : "";
    if (!online()) return t("settingsOps.syncOffline");
    const hasPartialErrors =
      props.queries.some((query) => Boolean(query.error())) || Boolean(reads?.errors().length);
    const errorMessage = resolveSyncErrorMessage({
      state,
      waited: waited(),
      errorWaited: errorWaited(),
      hasPartialErrors,
      readError: props.readError,
    });
    if (errorMessage !== undefined) return errorMessage;
    return waited() ? progress() : "";
  };
  const showRetry = () => {
    const state = connection.state()?.name;
    if (state === "needs-auth" || !online()) return false;
    return Boolean(props.readError) || (hasError() && errorWaited());
  };
  return (
    <Show when={message()}>
      <div
        class="sync-notice glass-menu flex flex-wrap items-center gap-3 rounded-sm px-3 py-2 text-sm text-ink data-[automatic-recovery]:flex-nowrap data-[automatic-recovery]:[--notice-text-min-width:0px] data-[progress]:absolute data-[progress]:inset-x-0 data-[progress]:top-[calc(100dvh-var(--notices-top,0px)-var(--space-12)-var(--space-4))] [&>span]:min-w-0 [&>span]:flex-[1_1_var(--notice-text-min-width)] [&>button]:ml-auto [&>button]:shrink-0"
        role="status"
        aria-label={t("settingsOps.syncAriaLabel")}
        data-automatic-recovery={connection.automaticRecovery() || undefined}
        data-transient={message() === progress() || undefined}
        data-progress={message() === progress() || undefined}
      >
        <span>{message()}</span>
        <Show when={connection.state()?.name === "needs-auth"}>
          <Button class="quiet-button" onClick={() => location.reload()}>
            {t("settingsOps.syncSignInAgainBtn")}
          </Button>
        </Show>
        <Show when={showRetry()}>
          <Button class="quiet-button" disabled={retrying()} onClick={() => void retry()}>
            {t("common.retry")}
          </Button>
        </Show>
      </div>
    </Show>
  );
}
