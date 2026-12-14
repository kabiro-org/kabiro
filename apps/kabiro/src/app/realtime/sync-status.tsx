import { createSignal, onSettled } from "solid-js";
import { t } from "../i18n/client";
import { notify } from "../ui/toast";
import { createWaitElapsed } from "../ui/wait-elapsed";
import type { PlanningQueryError } from "./planning-state";
import {
  browserOnline,
  createChangeEffect,
  useKabiroReadConnection,
  useKabiroReadStatus,
} from "./reads";

const SYNC_TOAST_ID = "kabiro:sync-status";

type QueryStatus = {
  loading(): boolean;
  error(): PlanningQueryError | undefined;
  retry(): void;
};

export function PlanningSyncStatus(props: {
  queries: readonly QueryStatus[];
  readError: string;
  onRetry(): Promise<void>;
}) {
  const connection = useKabiroReadConnection();
  const reads = useKabiroReadStatus();
  const [retrying, setRetrying] = createSignal(false);

  const hasPartialErrors = () =>
    props.queries.some((query) => Boolean(query.error())) || Boolean(reads?.errors().length);

  const progress = () => {
    const state = connection.state()?.name;
    if (connection.hiddenTabDisconnect()) return "";
    if (state === "connecting" || state === "disconnected") return t("settingsOps.syncConnecting");
    return props.queries.some((query) => query.loading()) ? t("settingsOps.syncLoadingWork") : "";
  };

  const hasError = () => {
    const state = connection.state()?.name;
    return (
      state !== "needs-auth" &&
      !connection.hiddenTabDisconnect() &&
      (state === "error" || hasPartialErrors())
    );
  };

  // Routine startup & brief reconnects stay invisible unless they genuinely stall (>5s / >1.5s).
  const progressWaited = createWaitElapsed(() => (progress() ? "progress" : undefined), 500);
  const errorElapsed = createWaitElapsed(() => (hasError() ? "error" : undefined), 500);
  const waited = () => progressWaited() >= 5_000;
  const errorWaited = () => errorElapsed() >= 1_500;

  async function retry() {
    if (retrying()) return;
    setRetrying(true);
    try {
      if (connection.state()?.name !== "connected") connection.reconnectNow();
      for (const query of props.queries) if (query.error()) query.retry();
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
    if (state === "disconnected") return waited() ? t("settingsOps.syncInterrupted") : "";
    if (state === "error") return errorWaited() ? t("settingsOps.syncInterrupted") : "";
    if (hasPartialErrors()) return errorWaited() ? t("settingsOps.syncPartialReconnect") : "";
    if (props.readError) return t("settingsOps.syncPaused");
    return waited() ? progress() : "";
  };

  const showRetry = () =>
    connection.state()?.name !== "needs-auth" &&
    browserOnline() &&
    (Boolean(props.readError) || (hasError() && errorWaited()));

  let wasConnected = false;
  const handleConnectionTransition = (state: string | undefined) => {
    if (state === "connected") {
      if (!wasConnected) wasConnected = true;
      else for (const query of props.queries) if (query.error()) query.retry();
    } else if (state && state !== "connecting") {
      wasConnected = true;
    }
  };
  createChangeEffect(
    () => {
      const state = connection.state()?.name;
      const text = message();
      return {
        state,
        text,
        needsAuth: state === "needs-auth",
        isProgress: text !== "" && text === progress(),
        canRetry: showRetry(),
        busy: retrying(),
      };
    },
    (snapshot, prev) => {
      if (snapshot.state !== prev?.state) handleConnectionTransition(snapshot.state);
      if (!snapshot.text) return notify.dismiss(SYNC_TOAST_ID);
      const action = snapshot.needsAuth
        ? {
            label: t("settingsOps.syncSignInAgainBtn"),
            onAction: () => location.reload(),
            dismiss: false,
          }
        : snapshot.canRetry
          ? { label: t("common.retry"), onAction: () => retry(), dismiss: false }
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
    },
  );

  onSettled(() => () => notify.dismiss(SYNC_TOAST_ID));

  return null;
}
