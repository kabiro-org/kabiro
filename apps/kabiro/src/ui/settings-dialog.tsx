import type { JSX } from "@solidjs/web";
import { Show } from "solid-js";
import { t } from "../i18n/client";
import { Icon } from "../icon";
import {
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "./dialog";

export function SettingsDialog(props: {
  open: boolean;
  title: string;
  subtitle?: string | undefined;
  wide?: boolean | undefined;
  closeDisabled?: boolean | undefined;
  onClose: () => void;
  children: JSX.Element;
  footer?: JSX.Element | undefined;
}) {
  return (
    <Dialog
      open={props.open}
      dismissible={!props.closeDisabled}
      onOpenChange={(next) => {
        if (!next && !props.closeDisabled) props.onClose();
      }}
    >
      <DialogBackdrop />
      <DialogContent
        class="settings-dialog flex max-h-[min(86dvh,48rem)] w-[min(34rem,calc(100vw-var(--space-6)))] max-w-[calc(100vw-var(--space-6))] flex-col overflow-hidden rounded-lg p-0 data-[wide=true]:w-[min(48rem,calc(100vw-var(--space-6)))] max-[600px]:max-h-[90dvh] max-[600px]:w-[calc(100vw-var(--space-4))] max-[600px]:max-w-[calc(100vw-var(--space-4))]"
        data-wide={props.wide ? "true" : undefined}
      >
        <Show when={props.open}>
          <header class="settings-dialog-header flex flex-none items-start justify-between gap-4 border-b border-line-subtle px-5 pt-5 pb-4 max-[600px]:px-4">
            <div class="settings-dialog-title grid min-w-0 gap-1">
              <DialogTitle class="m-0 font-sans text-lg font-semibold leading-[var(--leading-label)] tracking-[-0.015em] text-ink [overflow-wrap:anywhere]">
                {props.title}
              </DialogTitle>
              <Show when={props.subtitle}>
                <DialogDescription class="m-0 text-xs leading-[var(--leading-body)] text-ink-muted">
                  {props.subtitle}
                </DialogDescription>
              </Show>
            </div>
            <DialogClose
              class="bare-icon settings-dialog-close grid size-[var(--window-control-size)]! min-h-0 min-w-0 flex-none place-items-center rounded-full border-0 bg-transparent p-0 text-ink-muted shadow-none transition-[background-color,color] duration-[var(--duration-fast)] ease-standard hover:not-disabled:bg-code hover:not-disabled:text-ink pointer-coarse:size-[var(--touch-target)]! [&_svg]:size-[var(--window-control-icon-size)]! [&_svg]:fill-none [&_svg]:stroke-current [&_svg]:[stroke-linecap:round] [&_svg]:[stroke-linejoin:round] [&_svg]:[stroke-width:1.75]"
              aria-label={t("common.closeNamed", { name: props.title })}
              title={t("common.closeNamed", { name: props.title })}
              disabled={props.closeDisabled}
            >
              <Icon name="close" />
            </DialogClose>
          </header>
          <div class="settings-dialog-body grid min-h-0 flex-auto gap-4 overflow-y-auto overscroll-contain p-5 text-sm leading-[var(--leading-body)] max-[600px]:px-4 [&_form]:grid [&_form]:min-w-0 [&_form]:gap-4">
            {props.children}
          </div>
          <Show when={props.footer}>
            <footer class="settings-dialog-footer flex flex-none flex-wrap items-center justify-end gap-2 border-t border-line-subtle bg-[color-mix(in_srgb,var(--material-panel)_55%,transparent)] px-5 py-4 max-[600px]:px-4">
              {props.footer}
            </footer>
          </Show>
        </Show>
      </DialogContent>
    </Dialog>
  );
}
