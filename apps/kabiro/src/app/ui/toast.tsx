import {
  createToaster,
  Toast,
  ToastAction,
  ToastClose,
  type ToastData,
  ToastDescription,
  ToastRegion,
  ToastTitle,
  type ToastType,
} from "@ui-sdk/solid/toast";
import { Match, onCleanup, Show, Switch } from "solid-js";
import { t } from "../i18n/client";
import { joinClass } from "./client";
import { Icon, type IconName } from "./icon";

interface KabiroToastMeta {
  readonly icon?: IconName | undefined;
  readonly role?: "status" | "alert" | undefined;
  readonly ariaLabel?: string | undefined;
  readonly className?: string | undefined;
  readonly badge?: string | undefined;
}
interface KabiroToastOptions {
  readonly id?: string | undefined;
  readonly description?: string | undefined;
  readonly duration?: number | undefined;
  readonly dismissible?: boolean | undefined;
  readonly action?:
    | {
        readonly label: string;
        readonly onAction?: (() => unknown) | undefined;
        readonly dismiss?: boolean | undefined;
      }
    | undefined;
  readonly onDismiss?: (() => void) | undefined;
  readonly meta?: KabiroToastMeta | undefined;
}

const kabiroToaster = createToaster({ duration: 5_000 });
const pushToast = (type: ToastType, title: string, options?: KabiroToastOptions): string =>
  kabiroToaster({
    ...(options?.id ? { id: options.id } : {}),
    type,
    title,
    description: options?.description ?? undefined,
    ...(options?.duration !== undefined ? { duration: options.duration } : {}),
    ...(options?.dismissible !== undefined ? { dismissible: options.dismissible } : {}),
    action: options?.action
      ? {
          label: options.action.label,
          ...(options.action.onAction ? { onAction: () => options.action?.onAction?.() } : {}),
          ...(options.action.dismiss !== undefined ? { dismiss: options.action.dismiss } : {}),
        }
      : undefined,
    ...(options?.onDismiss ? { onDismiss: () => options.onDismiss?.() } : {}),
    data: options?.meta,
  });

export const notify = {
  info: (title: string, options?: KabiroToastOptions) => pushToast("info", title, options),
  success: (title: string, options?: KabiroToastOptions) => pushToast("success", title, options),
  warning: (title: string, options?: KabiroToastOptions) => pushToast("warning", title, options),
  error: (title: string, options?: KabiroToastOptions) => pushToast("error", title, options),
  loading: (title: string, options?: KabiroToastOptions) => pushToast("loading", title, options),
  dismiss: (id?: string) => kabiroToaster.dismiss(id),
};

const iconForToast = (type: ToastType, icon?: IconName): IconName =>
  icon ??
  (type === "error" || type === "warning" ? "alert-circle" : type === "success" ? "check" : "info");

const ToastBodyContent = (props: { toastItem: ToastData<unknown>; badge?: string | undefined }) => (
  <>
    <div class="kabiro-toast-heading">
      <Show when={props.badge}>{(b) => <span class="kabiro-toast-badge">{b()}</span>}</Show>
      <ToastTitle class="kabiro-toast-title" />
    </div>
    <Show when={props.toastItem.description}>
      <ToastDescription class="kabiro-toast-description" />
    </Show>
  </>
);

export function KabiroToastHost() {
  onCleanup(() => kabiroToaster.dismiss());
  return (
    <ToastRegion
      toaster={kabiroToaster}
      side="bottom"
      align="end"
      maxVisible={4}
      aria-label={t("desktop.notificationsAria")}
      class="desktop-notices kabiro-toast-region"
    >
      {(toastItem) => {
        const meta = () =>
          toastItem.data && typeof toastItem.data === "object"
            ? (toastItem.data as KabiroToastMeta)
            : undefined;
        return (
          <Toast class={joinClass("kabiro-toast", meta()?.className)}>
            <span class="kabiro-toast-icon" data-type={toastItem.type} aria-hidden="true">
              <Show
                when={toastItem.type === "loading"}
                fallback={<Icon name={iconForToast(toastItem.type, meta()?.icon)} />}
              >
                <span class="kabiro-toast-spinner" />
              </Show>
            </span>
            <Switch
              fallback={
                <div class="kabiro-toast-body">
                  <ToastBodyContent toastItem={toastItem} badge={meta()?.badge} />
                </div>
              }
            >
              <Match when={meta()?.role === "status"}>
                <output class="kabiro-toast-body" aria-label={meta()?.ariaLabel}>
                  <ToastBodyContent toastItem={toastItem} badge={meta()?.badge} />
                </output>
              </Match>
              <Match when={meta()?.role === "alert"}>
                <div class="kabiro-toast-body" role="alert" aria-label={meta()?.ariaLabel}>
                  <ToastBodyContent toastItem={toastItem} badge={meta()?.badge} />
                </div>
              </Match>
            </Switch>
            <Show when={toastItem.action || toastItem.dismissible !== false}>
              <div class="kabiro-toast-controls">
                <Show when={toastItem.action}>
                  <ToastAction class="kabiro-toast-action" />
                </Show>
                <Show when={toastItem.dismissible !== false}>
                  <ToastClose class="kabiro-toast-close" aria-label={t("common.dismiss")}>
                    <Icon name="close" />
                  </ToastClose>
                </Show>
              </div>
            </Show>
          </Toast>
        );
      }}
    </ToastRegion>
  );
}
