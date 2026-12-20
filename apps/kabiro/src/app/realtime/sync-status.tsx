import { createMemo, createSignal, onCleanup } from "solid-js";
import { createChangeEffect, shallowEqual } from "../../shared/change-effect";
import { t } from "../i18n/client";
import { notify } from "../ui/toast";
import { createWaitElapsed } from "../ui/wait-elapsed";
import { browserOnline, type PlanningQueryError, useKabiroReadStatus } from "./reads";

const SYNC_TOAST_ID = "kabiro:sync-status";
type QueryStatus = { loading(): boolean; error(): PlanningQueryError | undefined; retry(): void };

function resolveSyncText(
  state: string | undefined,
  online: boolean,
  hidden: boolean,
  waited: boolean,
  errorWaited: boolean,
  partialErrors: boolean,
  readError: string,
  prog: string,
) {
  if (state === "needs-auth") return t("settingsOps.syncSessionExpired");
  if (hidden) return "";
  if (!online) return t("settingsOps.syncOffline");
  if (state === "disconnected") return waited ? t("settingsOps.syncInterrupted") : "";
  if (state === "error") return errorWaited ? t("settingsOps.syncInterrupted") : "";
  if (partialErrors) return errorWaited ? t("settingsOps.syncPartialReconnect") : "";
  return readError ? t("settingsOps.syncPaused") : waited ? prog : "";
}

export function PlanningSyncStatus(props: {
  queries: readonly QueryStatus[];
  readError: string;
  onRetry(): Promise<void>;
}) {
  const reads = useKabiroReadStatus();
  const [retrying, setRetrying] = createSignal(false);
  const conn = () => reads?.connection();
  const hidden = () => {
    const s = conn();
    return s?.name === "disconnected" && s.reason === "hidden";
  };
  const partialErrors = () => props.queries.some((q) => Boolean(q.error()));
  const progress = () => {
    if (hidden()) return "";
    const state = conn()?.name;
    if (state === "connecting" || state === "disconnected") return t("settingsOps.syncConnecting");
    return props.queries.some((q) => q.loading()) ? t("settingsOps.syncLoadingWork") : "";
  };
  const hasError = () => {
    const state = conn()?.name;
    return state !== "needs-auth" && !hidden() && (state === "error" || partialErrors());
  };

  const progressElapsed = createWaitElapsed(() => (progress() ? "progress" : undefined), 500);
  const errorElapsed = createWaitElapsed(() => (hasError() ? "error" : undefined), 500);
  const waited = () => progressElapsed() >= 5_000;
  const errorWaited = () => errorElapsed() >= 1_500;

  async function retry() {
    if (retrying()) return;
    setRetrying(true);
    try {
      if (conn()?.name !== "connected") reads?.reconnectNow();
      for (const query of props.queries) if (query.error()) query.retry();
      reads?.retry();
      await props.onRetry();
    } catch {
      /* Surface failure through sync/read error signals. */
    } finally {
      setRetrying(false);
    }
  }

  const snapshot = createMemo(
    () => {
      const [state, online, prog] = [conn()?.name, browserOnline(), progress()];
      const text = resolveSyncText(
        state,
        online,
        hidden(),
        waited(),
        errorWaited(),
        partialErrors(),
        props.readError,
        prog,
      );
      return {
        text,
        needsAuth: state === "needs-auth",
        isProgress: text !== "" && text === prog,
        canRetry:
          state !== "needs-auth" &&
          online &&
          (Boolean(props.readError) || (hasError() && errorWaited())),
        retrying: retrying(),
      };
    },
    { equals: shallowEqual },
  );

  createChangeEffect(snapshot, (s) => {
    if (!s.text) return notify.dismiss(SYNC_TOAST_ID);
    const action = s.needsAuth
      ? {
          label: t("settingsOps.syncSignInAgainBtn"),
          onAction: () => location.reload(),
          dismiss: false,
        }
      : s.canRetry
        ? {
            label: s.retrying ? t("settingsOps.syncConnecting") : t("common.retry"),
            onAction: s.retrying ? () => {} : retry,
            dismiss: false,
          }
        : undefined;
    const show =
      s.isProgress || s.retrying ? notify.loading : s.needsAuth ? notify.error : notify.warning;
    show(s.text, {
      id: SYNC_TOAST_ID,
      duration: Infinity,
      dismissible: false,
      action,
      meta: { role: "status", ariaLabel: t("settingsOps.syncAriaLabel"), className: "sync-notice" },
    });
  });

  onCleanup(() => notify.dismiss(SYNC_TOAST_ID));
  return null;
}
