import { Show } from "solid-js";
import { formatPlural, t } from "./i18n/client";
import { Icon, type IconName } from "./icon";

type DockIcon = Extract<IconName, "home" | "knowledge" | "ticket" | "ide" | "preview" | "inbox">;

export function DockButton(props: {
  label: string;
  icon: DockIcon;
  active: boolean;
  open?: boolean;
  disabled?: boolean;
  notification?: boolean;
  count?: number | undefined;
  onClick(): void;
  onMinimize?(): void;
}) {
  const attention = () =>
    formatPlural(props.count ?? 0, {
      one: "common.dockAttentionOne",
      other: "common.dockAttentionOther",
    });
  return (
    <button
      type="button"
      aria-label={
        props.count
          ? t("common.dockLabelWithAttention", { label: props.label, attention: attention() })
          : props.label
      }
      aria-pressed={props.active ? "true" : "false"}
      data-tooltip={
        props.disabled
          ? t("common.dockWaitsForRuntime", { label: props.label })
          : props.count
            ? t("common.dockLabelWithAttention", { label: props.label, attention: attention() })
            : props.label
      }
      disabled={props.disabled}
      onClick={() => (props.active && props.onMinimize ? props.onMinimize() : props.onClick())}
    >
      <Icon name={props.icon} />
      <Show when={props.open && !props.active}>
        <span class="open-dot" />
      </Show>
      <Show when={props.notification}>
        <span class="notification-dot" />
      </Show>
      <Show when={props.count && props.count > 0 ? props.count : undefined}>
        {(count) => (
          <span class="inbox-count" aria-hidden="true">
            {count() > 99 ? "99+" : count()}
          </span>
        )}
      </Show>
    </button>
  );
}
