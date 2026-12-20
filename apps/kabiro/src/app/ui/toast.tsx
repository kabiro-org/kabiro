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
const pushToast = (type: ToastType, title: string, o?: KabiroToastOptions): string =>
  kabiroToaster({
    ...(o?.id ? { id: o.id } : {}),
    type,
    title,
    description: o?.description ?? undefined,
    ...(o?.duration !== undefined ? { duration: o.duration } : {}),
    ...(o?.dismissible !== undefined ? { dismissible: o.dismissible } : {}),
    action: o?.action
      ? {
          label: o.action.label,
          ...(o.action.onAction ? { onAction: () => o.action?.onAction?.() } : {}),
          ...(o.action.dismiss !== undefined ? { dismiss: o.action.dismiss } : {}),
        }
      : undefined,
    ...(o?.onDismiss ? { onDismiss: () => o.onDismiss?.() } : {}),
    data: o?.meta,
  });

export const notify = {
  info: (title: string, o?: KabiroToastOptions) => pushToast("info", title, o),
  success: (title: string, o?: KabiroToastOptions) => pushToast("success", title, o),
  warning: (title: string, o?: KabiroToastOptions) => pushToast("warning", title, o),
  error: (title: string, o?: KabiroToastOptions) => pushToast("error", title, o),
  loading: (title: string, o?: KabiroToastOptions) => pushToast("loading", title, o),
  dismiss: (id?: string) => kabiroToaster.dismiss(id),
};

const iconForToast = (type: ToastType, icon?: IconName): IconName =>
  icon ??
  (type === "error" || type === "warning" ? "alert-circle" : type === "success" ? "check" : "info");

const TOAST_CLASS =
  "kabiro-toast glass-document-popover [--y:calc(var(--toast-index,0)*-10px)] pointer-events-auto absolute inset-x-0 bottom-0 z-[calc(100-var(--toast-index,0))] flex h-[var(--toast-height)] origin-bottom select-none items-start gap-2.5 overflow-hidden rounded-md border-glass-border-strong bg-popover px-3 py-[11px] text-ink [translate:var(--toast-swipe-x,0px)_calc(var(--y)+var(--toast-swipe-y,0px))] [scale:calc(1-var(--toast-index,0)*0.045)] transition-[translate,scale,opacity,height] duration-[280ms] ease-enter data-[type=error]:border-line-danger data-[type=warning]:border-[color-mix(in_srgb,var(--color-warning)_36%,var(--glass-border))] data-[type=success]:border-[color-mix(in_srgb,var(--color-success)_34%,var(--glass-border))] [&:not([data-front],[data-expanded])]:h-[var(--toast-front-height)] [&:not([data-front],[data-expanded])]:opacity-[calc(1-var(--toast-index,0)*0.14)] data-[expanded]:[--y:calc(-1*(var(--toast-offset,0px)+var(--toast-index,0)*10px))] data-[expanded]:scale-100 data-[expanded]:opacity-100 data-[starting-style]:transition-none data-[swiping]:transition-none [&[data-starting-style][data-front]]:[--y:100%] [&[data-starting-style][data-front]]:opacity-0 [&[data-starting-style]:not([data-front])]:opacity-0 data-[ending-style]:opacity-0 motion-reduce:transition-opacity motion-reduce:duration-[var(--duration-reduced)]";
const TOAST_BODY_CLASS =
  "kabiro-toast-body flex min-w-0 flex-1 select-text flex-col gap-0.5 pt-0.5";

const ToastBodyContent = (props: { toastItem: ToastData<unknown>; badge?: string | undefined }) => (
  <>
    <div class="flex min-w-0 flex-col items-start gap-0.5">
      <Show when={props.badge}>
        {(b) => (
          <span class="max-w-full truncate rounded-pill bg-river-soft px-1.5 py-px font-mono text-[10.5px] font-semibold leading-[1.35] text-river-deep">
            {b()}
          </span>
        )}
      </Show>
      <ToastTitle class="min-w-0 font-sans text-sm font-medium leading-[1.35] text-ink [overflow-wrap:anywhere]" />
    </div>
    <Show when={props.toastItem.description}>
      <ToastDescription class="line-clamp-2 text-xs leading-[1.45] text-ink-muted [overflow-wrap:anywhere]" />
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
      class="desktop-notices kabiro-toast-region pointer-events-none z-[var(--layer-toast)] m-[0_14px_14px_0] h-[var(--toast-front-height,0px)] w-[min(376px,calc(100vw-24px))] data-[expanded]:h-[calc(var(--toast-stack-height,0px)+max(0,var(--toast-count,1)-1)*10px)] max-[640px]:m-[0_10px_10px] max-[640px]:w-[calc(100vw-20px)] [&_[data-slot=toast-list]]:relative [&_[data-slot=toast-list]]:size-full"
    >
      {(toastItem) => {
        const meta = () =>
          toastItem.data && typeof toastItem.data === "object"
            ? (toastItem.data as KabiroToastMeta)
            : undefined;
        return (
          <Toast class={joinClass(TOAST_CLASS, meta()?.className)}>
            <span
              class="kabiro-toast-icon mt-px inline-grid size-6 flex-none place-items-center rounded-pill bg-river-soft text-river-deep [&_svg]:size-3.5 data-[type=error]:bg-danger-soft data-[type=error]:text-danger data-[type=warning]:bg-warning-soft data-[type=warning]:text-warning data-[type=success]:bg-success-soft data-[type=success]:text-success"
              data-type={toastItem.type}
              aria-hidden="true"
            >
              <Show
                when={toastItem.type === "loading"}
                fallback={<Icon name={iconForToast(toastItem.type, meta()?.icon)} />}
              >
                <span class="inline-grid size-3.5 place-items-center animate-spin motion-reduce:animate-none">
                  <Icon name="refresh" />
                </span>
              </Show>
            </span>
            <Switch
              fallback={
                <div class={TOAST_BODY_CLASS}>
                  <ToastBodyContent toastItem={toastItem} badge={meta()?.badge} />
                </div>
              }
            >
              <Match when={meta()?.role === "status"}>
                <output class={TOAST_BODY_CLASS} aria-label={meta()?.ariaLabel}>
                  <ToastBodyContent toastItem={toastItem} badge={meta()?.badge} />
                </output>
              </Match>
              <Match when={meta()?.role === "alert"}>
                <div class={TOAST_BODY_CLASS} role="alert" aria-label={meta()?.ariaLabel}>
                  <ToastBodyContent toastItem={toastItem} badge={meta()?.badge} />
                </div>
              </Match>
            </Switch>
            <Show when={toastItem.action || toastItem.dismissible !== false}>
              <div class="ml-0.5 inline-flex flex-none items-center gap-1">
                <Show when={toastItem.action}>
                  <ToastAction class="inline-flex h-[26px] min-h-0 cursor-pointer items-center justify-center whitespace-nowrap rounded-pill border border-line-default bg-chrome px-2.5 font-sans text-xs font-medium leading-none text-ink transition-[background-color,border-color,color] duration-[var(--duration-fast)] ease-standard hover:not-disabled:border-line-strong hover:not-disabled:bg-chrome-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus pointer-coarse:h-auto pointer-coarse:min-h-11 pointer-coarse:px-3.5" />
                </Show>
                <Show when={toastItem.dismissible !== false}>
                  <ToastClose
                    class="inline-grid size-6 min-h-0 cursor-pointer place-items-center rounded-pill border-0 bg-transparent p-0 text-ink-faint transition-[background-color,color] duration-[var(--duration-fast)] ease-standard hover:bg-[color-mix(in_srgb,var(--color-ink)_8%,transparent)] hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus pointer-coarse:min-h-11 pointer-coarse:min-w-11 [&_svg]:size-[13px]"
                    aria-label={t("common.dismiss")}
                  >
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
