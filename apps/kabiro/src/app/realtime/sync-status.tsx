import { createMemo, createSignal, onCleanup } from "solid-js";
import { createChangeEffect, shallowEqual } from "../../shared/change-effect";
import { t } from "../i18n/client";
import { notify } from "../ui/toast";
import { createWaitElapsed } from "../ui/wait-elapsed";
import { type AsyncRead, browserOnline, useKabiroReadStatus } from "./reads";

const SYNC_TOAST_ID = "kabiro:sync-status";
type SyncQuery = Pick<AsyncRead<unknown>, "loading" | "error" | "reload">;

function resolveSyncText(s: {
  state: string | undefined;
  online: boolean;
  hidden: boolean;
  waited: boolean;
  errorWaited: boolean;
  partialErrors: boolean;
  readError: string;
  prog: string;
}) {
  if (s.state === "needs-auth") return t("settingsOps.syncSessionExpired");
  if (s.hidden) return "";
  if (!s.online) return t("settingsOps.syncOffline");
  if (s.state === "disconnected") return s.waited ? t("settingsOps.syncInterrupted") : "";
  if (s.state === "error") return s.errorWaited ? t("settingsOps.syncInterrupted") : "";
  if (s.partialErrors) return s.errorWaited ? t("settingsOps.syncPartialReconnect") : "";
  return s.readError ? t("settingsOps.syncPaused") : s.waited ? s.prog : "";
}

export function PlanningSyncStatus(props: {
  queries: readonly SyncQuery[];
  readError: string;
  onRetry(): Promise<void>;
}) {
  const reads = useKabiroReadStatus();
  const [retrying, setRetrying] = createSignal(false);
  const conn = () => reads?.connection();
  const hidden = () =>
    conn()?.name === "disconnected" && (conn() as { reason?: string })?.reason === "hidden";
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

  async function retry() {
    if (retrying()) return;
    setRetrying(true);
    try {
      if (conn()?.name !== "connected") reads?.reconnectNow();
      for (const q of props.queries) if (q.error()) void q.reload();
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
      const [waited, errorWaited] = [progressElapsed() >= 5_000, errorElapsed() >= 1_500];
      const text = resolveSyncText({
        state,
        online,
        hidden: hidden(),
        waited,
        errorWaited,
        partialErrors: partialErrors(),
        readError: props.readError,
        prog,
      });
      return {
        text,
        needsAuth: state === "needs-auth",
        isProgress: text !== "" && text === prog,
        canRetry:
          state !== "needs-auth" &&
          online &&
          (Boolean(props.readError) || (hasError() && errorWaited)),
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
    (s.isProgress || s.retrying ? notify.loading : s.needsAuth ? notify.error : notify.warning)(
      s.text,
      {
        id: SYNC_TOAST_ID,
        duration: Infinity,
        dismissible: false,
        action,
        meta: {
          role: "status",
          ariaLabel: t("settingsOps.syncAriaLabel"),
          className: "sync-notice",
        },
      },
    );
  });

  onCleanup(() => notify.dismiss(SYNC_TOAST_ID));
  return null;
}
