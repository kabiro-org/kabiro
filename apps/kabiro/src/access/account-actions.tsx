import { Show } from "solid-js";
import { t } from "../i18n/client";
import { Icon } from "../icon";
import { Menu, MenuContent, MenuItem, MenuItemIcon, MenuTrigger } from "../ui/menu";

export function AccountActions(props: {
  name: string;
  disabled: boolean;
  busy: boolean;
  protectedReason?: string | undefined;
  onSessions(): void;
  onDisable(): void;
  onEnable(): void;
}) {
  const reasonID = `account-actions-reason-${crypto.randomUUID()}`;
  return (
    <div class="access-account-actions relative ml-auto">
      <Menu>
        <MenuTrigger
          class="bare-icon size-8 p-1! pointer-coarse:size-11"
          aria-label={t("settingsCore.accessActionsFor", { name: props.name })}
        >
          <Icon name="more" />
        </MenuTrigger>
        <MenuContent
          class="access-account-menu w-[min(17rem,calc(100vw-var(--space-12)))] gap-1"
          align="end"
          aria-label={t("settingsCore.accessActionsFor", { name: props.name })}
        >
          <MenuItem value="sessions" disabled={props.busy} onSelect={props.onSessions}>
            <MenuItemIcon>
              <Icon name="close" />
            </MenuItemIcon>
            <span>{t("settingsCore.accessEndBrowserSessions")}</span>
          </MenuItem>
          <MenuItem
            value="toggle-enabled"
            disabled={props.busy || (!props.disabled && Boolean(props.protectedReason))}
            aria-describedby={!props.disabled && props.protectedReason ? reasonID : undefined}
            onSelect={() => (props.disabled ? props.onEnable() : props.onDisable())}
          >
            <MenuItemIcon>
              <Icon name={props.disabled ? "check" : "stop"} />
            </MenuItemIcon>
            <span>
              {props.disabled
                ? t("settingsCore.accessEnableAccount")
                : t("settingsCore.accessDisableAccount")}
            </span>
          </MenuItem>
          <Show when={!props.disabled && props.protectedReason}>
            <small id={reasonID} class="px-3 pt-0 pb-2 text-ink-muted text-xs">
              {props.protectedReason}
            </small>
          </Show>
        </MenuContent>
      </Menu>
    </div>
  );
}
