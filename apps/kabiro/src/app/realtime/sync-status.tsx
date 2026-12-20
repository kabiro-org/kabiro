import { createMemo, createSignal, onCleanup, onSettled, Show, untrack } from "solid-js";
import { shallowEqual } from "../../shared/change-effect";
import { t } from "../i18n/client";
import { notify } from "../ui/toast";
import { createWaitElapsed } from "../ui/wait-elapsed";
import { browserOnline, type PlanningQueryError, useKabiroReadStatus } from "./reads";

const SYNC_TOAST_ID = "kabiro:sync-status";

type QueryStatus = {
  loading(): boolean;
  error(): PlanningQueryError | undefined;
  retry(): void;
};
type SyncToastSnapshot = {
  readonly state: string | undefined;
  readonly text: string;
  readonly needsAuth: boolean;
  readonly isProgress: boolean;
  readonly canRetry: boolean;
  readonly retrying: boolean;
};

function resolveSyncNoticeText(input: {
  state: string | undefined;
  online: boolean;
  hidden: boolean;
  progress: string;
  waited: boolean;
  errorWaited: boolean;
  hasPartialErrors: boolean;
  readError: string;
}): string {
  if (input.state === "needs-auth") return t("settingsOps.syncSessionExpired");
  if (input.hidden) return "";
  if (!input.online) return t("settingsOps.syncOffline");
  if (input.state === "disconnected") return input.waited ? t("settingsOps.syncInterrupted") : "";
  if (input.state === "error") return input.errorWaited ? t("settingsOps.syncInterrupted") : "";
  if (input.hasPartialErrors) return input.errorWaited ? t("settingsOps.syncPartialReconnect") : "";
  return input.readError ? t("settingsOps.syncPaused") : input.waited ? input.progress : "";
}

function showSyncToast(snapshot: SyncToastSnapshot, onRetry: () => Promise<void>) {
  if (!snapshot.text) return notify.dismiss(SYNC_TOAST_ID);
  const action = snapshot.needsAuth
    ? {
        label: t("settingsOps.syncSignInAgainBtn"),
        onAction: () => location.reload(),
        dismiss: false,
      }
    : snapshot.canRetry
      ? {
          label: snapshot.retrying ? t("settingsOps.syncConnecting") : t("common.retry"),
          onAction: snapshot.retrying ? () => {} : onRetry,
          dismiss: false,
        }
      : undefined;
  const show =
    snapshot.isProgress || snapshot.retrying
      ? notify.loading
      : snapshot.needsAuth
        ? notify.error
        : notify.warning;
  show(snapshot.text, {
    id: SYNC_TOAST_ID,
    duration: Infinity,
    dismissible: false,
    action,
    meta: { role: "status", ariaLabel: t("settingsOps.syncAriaLabel"), className: "sync-notice" },
  });
}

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
  const hasPartialErrors = () => props.queries.some((q) => Boolean(q.error()));
  const progress = () => {
    const state = connectionState()?.name;
    if (hiddenTabDisconnect()) return "";
    if (state === "connecting" || state === "disconnected") return t("settingsOps.syncConnecting");
    return props.queries.some((q) => q.loading()) ? t("settingsOps.syncLoadingWork") : "";
  };
  const hasError = () => {
    const state = connectionState()?.name;
    return (
      state !== "needs-auth" && !hiddenTabDisconnect() && (state === "error" || hasPartialErrors())
    );
  };

  const progressElapsed = createWaitElapsed(() => (progress() ? "progress" : undefined), 500);
  const errorElapsed = createWaitElapsed(() => (hasError() ? "error" : undefined), 500);
  const [waited, errorWaited] = [() => progressElapsed() >= 5_000, () => errorElapsed() >= 1_500];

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

  const toastSnapshot = createMemo<SyncToastSnapshot>(
    () => {
      const [state, online, prog] = [connectionState()?.name, browserOnline(), progress()];
      const text = resolveSyncNoticeText({
        state,
        online,
        hidden: hiddenTabDisconnect(),
        progress: prog,
        waited: waited(),
        errorWaited: errorWaited(),
        hasPartialErrors: hasPartialErrors(),
        readError: props.readError,
      });
      return {
        state,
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

  onCleanup(() => notify.dismiss(SYNC_TOAST_ID));

  return (
    <Show when={toastSnapshot()} keyed>
      {(snapshot) => {
        onSettled(() =>
          showSyncToast(
            untrack(() => snapshot),
            retry,
          ),
        );
        return null;
      }}
    </Show>
  );
}
