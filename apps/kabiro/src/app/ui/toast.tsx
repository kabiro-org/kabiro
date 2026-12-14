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
import { Match, onSettled, Show, Switch } from "solid-js";
import { t } from "../i18n/client";
import { Icon, type IconName } from "./icon";

export interface KabiroToastMeta {
  readonly icon?: IconName | undefined;
  readonly role?: "status" | "alert" | undefined;
  readonly ariaLabel?: string | undefined;
  readonly className?: string | undefined;
  readonly transient?: boolean | undefined;
  readonly badge?: string | undefined;
}

export interface KabiroToastOptions {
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

function pushToast(type: ToastType, title: string, options?: KabiroToastOptions): string {
  const action = options?.action
    ? {
        label: options.action.label,
        ...(options.action.onAction ? { onAction: () => options.action?.onAction?.() } : {}),
        ...(options.action.dismiss !== undefined ? { dismiss: options.action.dismiss } : {}),
      }
    : undefined;
  return kabiroToaster({
    ...(options?.id ? { id: options.id } : {}),
    type,
    title,
    description: options?.description ?? undefined,
    ...(options?.duration !== undefined ? { duration: options.duration } : {}),
    ...(options?.dismissible !== undefined ? { dismissible: options.dismissible } : {}),
    action,
    ...(options?.onDismiss ? { onDismiss: () => options.onDismiss?.() } : {}),
    data: options?.meta,
  });
}

export const notify = {
  info: (title: string, options?: KabiroToastOptions) => pushToast("info", title, options),
  success: (title: string, options?: KabiroToastOptions) => pushToast("success", title, options),
  warning: (title: string, options?: KabiroToastOptions) => pushToast("warning", title, options),
  error: (title: string, options?: KabiroToastOptions) => pushToast("error", title, options),
  loading: (title: string, options?: KabiroToastOptions) => pushToast("loading", title, options),
  dismiss: (id?: string) => kabiroToaster.dismiss(id),
};

function readMeta(toastItem: ToastData<unknown>): KabiroToastMeta | undefined {
  const data = toastItem.data;
  if (!data || typeof data !== "object") return undefined;
  return data as KabiroToastMeta;
}

function ToastStatusIcon(props: { type: ToastType; icon?: IconName | undefined }) {
  return (
    <span class="kabiro-toast-icon" data-type={props.type} aria-hidden="true">
      <Switch fallback={<Icon name={props.icon ?? "info"} />}>
        <Match when={props.type === "loading"}>
          <span class="kabiro-toast-spinner" />
        </Match>
        <Match when={props.icon}>{(name) => <Icon name={name()} />}</Match>
        <Match when={props.type === "error"}>
          <Icon name="alert-circle" />
        </Match>
        <Match when={props.type === "warning"}>
          <Icon name="alert-circle" />
        </Match>
        <Match when={props.type === "success"}>
          <Icon name="check" />
        </Match>
      </Switch>
    </span>
  );
}

function ToastBodyContent(props: { toastItem: ToastData<unknown>; badge?: string | undefined }) {
  return (
    <>
      <div class="kabiro-toast-heading">
        <Show when={props.badge}>
          {(badge) => <span class="kabiro-toast-badge">{badge()}</span>}
        </Show>
        <ToastTitle class="kabiro-toast-title" />
      </div>
      <Show when={props.toastItem.description}>
        <ToastDescription class="kabiro-toast-description" />
      </Show>
    </>
  );
}

export function KabiroToastHost() {
  onSettled(() => () => {
    kabiroToaster.dismiss();
  });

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
        const meta = () => readMeta(toastItem);
        const extraClass = () => meta()?.className;
        return (
          <Toast
            class={`kabiro-toast${extraClass() ? ` ${extraClass()}` : ""}`}
            data-transient={meta()?.transient ? "true" : undefined}
          >
            <ToastStatusIcon type={toastItem.type} icon={meta()?.icon} />
            <Show
              when={meta()?.role === "status"}
              fallback={
                <div class="kabiro-toast-body">
                  <ToastBodyContent toastItem={toastItem} badge={meta()?.badge} />
                </div>
              }
            >
              <output class="kabiro-toast-body" aria-label={meta()?.ariaLabel}>
                <ToastBodyContent toastItem={toastItem} badge={meta()?.badge} />
              </output>
            </Show>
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
