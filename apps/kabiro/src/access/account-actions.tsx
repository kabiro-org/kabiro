import { createEffect, createSignal, Show } from "solid-js";
import { t } from "../i18n/client";
import { Icon } from "../icon";
import { bindPopoverKeyboard } from "../popover-keyboard";

export function AccountActions(props: {
  name: string;
  disabled: boolean;
  busy: boolean;
  protectedReason?: string | undefined;
  onSessions(): void;
  onDisable(): void;
  onEnable(): void;
}) {
  const [open, setOpen] = createSignal(false);
  let root: HTMLDivElement | undefined;
  let opener: HTMLButtonElement | undefined;
  let menu: HTMLDivElement | undefined;
  const id = `account-actions-${crypto.randomUUID()}`;
  const close = () => setOpen(false);
  const choose = (action: () => void) => {
    close();
    opener?.focus({ preventScroll: true });
    action();
  };
  createEffect(open, (shown) => {
    if (!shown) return;
    const container = root?.closest(".settings-content");
    if (menu && container) {
      menu.dataset["side"] =
        menu.getBoundingClientRect().bottom > container.getBoundingClientRect().bottom
          ? "above"
          : "below";
    }
    const outside = (event: PointerEvent) => {
      if (!root?.contains(event.target as Node)) close();
    };
    window.addEventListener("pointerdown", outside);
    const dispose = menu ? bindPopoverKeyboard(menu, opener, close) : undefined;
    return () => {
      window.removeEventListener("pointerdown", outside);
      dispose?.();
    };
  });
  return (
    <div class="access-account-actions relative ml-auto" ref={root}>
      <button
        type="button"
        class="bare-icon size-8 p-1! pointer-coarse:size-11"
        ref={opener}
        aria-label={t("settingsCore.accessActionsFor", { name: props.name })}
        aria-haspopup="menu"
        aria-expanded={open() ? "true" : "false"}
        aria-controls={id}
        onClick={() => setOpen((value) => !value)}
      >
        <Icon name="more" />
      </button>
      <Show when={open()}>
        <div
          class="access-account-menu glass-menu absolute top-[calc(100%+var(--space-1))] right-0 z-[var(--layer-menu)] grid w-[min(17rem,calc(100vw-var(--space-12)))] gap-1 data-[side=above]:top-auto data-[side=above]:bottom-[calc(100%+var(--space-1))]"
          ref={menu}
          id={id}
          role="menu"
          aria-label={t("settingsCore.accessActionsFor", { name: props.name })}
        >
          <button
            type="button"
            role="menuitem"
            class="flex items-center gap-2 py-1.5 px-3 border-0 rounded-menu-item bg-transparent shadow-none text-left text-sm hover:bg-accent pointer-coarse:min-h-11 [&_svg]:size-4! [&_svg]:flex-none"
            disabled={props.busy}
            onClick={() => choose(props.onSessions)}
          >
            <Icon name="close" />
            <span>{t("settingsCore.accessEndBrowserSessions")}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            class="flex items-center gap-2 py-1.5 px-3 border-0 rounded-menu-item bg-transparent shadow-none text-left text-sm hover:bg-accent pointer-coarse:min-h-11 [&_svg]:size-4! [&_svg]:flex-none"
            disabled={props.busy || (!props.disabled && Boolean(props.protectedReason))}
            aria-describedby={!props.disabled && props.protectedReason ? `${id}-reason` : undefined}
            onClick={() => choose(props.disabled ? props.onEnable : props.onDisable)}
          >
            <Icon name={props.disabled ? "check" : "stop"} />
            <span>
              {props.disabled
                ? t("settingsCore.accessEnableAccount")
                : t("settingsCore.accessDisableAccount")}
            </span>
          </button>
          <Show when={!props.disabled && props.protectedReason}>
            <small id={`${id}-reason`} class="px-3 pt-0 pb-2 text-ink-muted text-xs">
              {props.protectedReason}
            </small>
          </Show>
        </div>
      </Show>
    </div>
  );
}
