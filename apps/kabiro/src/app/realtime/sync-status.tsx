import { createSignal, onCleanup } from "solid-js";
import { t } from "../i18n/client";
import { notify } from "../ui/toast";
import { createWaitElapsed } from "../ui/wait-elapsed";
import {
  browserOnline,
  createChangeEffect,
  type PlanningQueryError,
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
  const reads = useKabiroReadStatus();
  const [retrying, setRetrying] = createSignal(false);
  const connectionState = () => reads?.connection();
  const hiddenTabDisconnect = () => {
    const s = connectionState();
    return s?.name === "disconnected" && s.reason === "hidden";
  };

  const hasPartialErrors = () =>
    props.queries.some((query) => Boolean(query.error())) || Boolean(reads?.errors().length);
  const progress = () => {
    const state = connectionState()?.name;
    if (hiddenTabDisconnect()) return "";
    if (state === "connecting" || state === "disconnected") return t("settingsOps.syncConnecting");
    return props.queries.some((query) => query.loading()) ? t("settingsOps.syncLoadingWork") : "";
  };
  const hasError = () => {
    const state = connectionState()?.name;
    return (
      state !== "needs-auth" && !hiddenTabDisconnect() && (state === "error" || hasPartialErrors())
    );
  };

  // Routine startup & brief reconnects stay invisible unless they genuinely stall (>5s / >1.5s).
  const progressElapsed = createWaitElapsed(() => (progress() ? "progress" : undefined), 500);
  const errorElapsed = createWaitElapsed(() => (hasError() ? "error" : undefined), 500);
  const waited = () => progressElapsed() >= 5_000;
  const errorWaited = () => errorElapsed() >= 1_500;

  async function retry() {
    if (retrying()) return;
    setRetrying(true);
    try {
      if (connectionState()?.name !== "connected") reads?.reconnectNow();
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
    const state = connectionState()?.name;
    if (state === "needs-auth") return t("settingsOps.syncSessionExpired");
    if (hiddenTabDisconnect()) return "";
    if (!browserOnline()) return t("settingsOps.syncOffline");
    if (state === "disconnected") return waited() ? t("settingsOps.syncInterrupted") : "";
    if (state === "error") return errorWaited() ? t("settingsOps.syncInterrupted") : "";
    if (hasPartialErrors()) return errorWaited() ? t("settingsOps.syncPartialReconnect") : "";
    if (props.readError) return t("settingsOps.syncPaused");
    return waited() ? progress() : "";
  };

  let wasConnected = false;
  const handleConnectionTransition = (state: string | undefined) => {
    if (state === "connected" && wasConnected) {
      for (const query of props.queries) if (query.error()) query.retry();
    } else if (state && state !== "connecting") {
      wasConnected = true;
    }
  };
  const toastAction = (needsAuth: boolean, canRetry: boolean) =>
    needsAuth
      ? {
          label: t("settingsOps.syncSignInAgainBtn"),
          onAction: () => location.reload(),
          dismiss: false,
        }
      : canRetry
        ? { label: t("common.retry"), onAction: () => retry(), dismiss: false }
        : undefined;

  createChangeEffect(
    () => {
      const state = connectionState()?.name;
      const text = message();
      return {
        state,
        text,
        needsAuth: state === "needs-auth",
        isProgress: text !== "" && text === progress(),
        canRetry:
          state !== "needs-auth" &&
          browserOnline() &&
          (Boolean(props.readError) || (hasError() && errorWaited())),
      };
    },
    (snapshot, prev) => {
      if (snapshot.state !== prev?.state) handleConnectionTransition(snapshot.state);
      if (
        prev &&
        snapshot.text === prev.text &&
        snapshot.needsAuth === prev.needsAuth &&
        snapshot.isProgress === prev.isProgress &&
        snapshot.canRetry === prev.canRetry
      )
        return;
      if (!snapshot.text) return notify.dismiss(SYNC_TOAST_ID);
      const options = {
        id: SYNC_TOAST_ID,
        duration: Infinity,
        dismissible: false,
        action: toastAction(snapshot.needsAuth, snapshot.canRetry),
        meta: {
          role: "status" as const,
          ariaLabel: t("settingsOps.syncAriaLabel"),
          className: "sync-notice",
        },
      };
      const show = snapshot.isProgress
        ? notify.loading
        : snapshot.needsAuth
          ? notify.error
          : notify.warning;
      show(snapshot.text, options);
    },
  );

  onCleanup(() => notify.dismiss(SYNC_TOAST_ID));

  return null;
}
