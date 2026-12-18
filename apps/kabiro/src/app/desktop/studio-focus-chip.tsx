import { Show } from "solid-js";
import type { StudioFocus } from "#domain/conversation";
import { t } from "../i18n/client";
import { Icon, type IconName } from "../ui/icon";

const SYSTEM_FOCUS_ICONS: Partial<Record<StudioFocus["kind"], IconName>> = {
  datastore: "knowledge",
  release: "release",
  target: "cloud",
  incident: "signal",
  service: "ide",
  branch: "ide",
  blueprint: "ide",
};

const focusIcon = (focus: StudioFocus): IconName =>
  focus.studio === "agents"
    ? focus.kind === "workflow" || focus.kind === "step"
      ? "epic"
      : focus.kind === "tool"
        ? "link"
        : "agent"
    : (SYSTEM_FOCUS_ICONS[focus.kind] ?? "system");

export const StudioFocusChip = (props: {
  focus: StudioFocus;
  inline?: boolean | undefined;
  onClear?: (() => void) | undefined;
}) => (
  <span
    data-studio-focus={props.focus.id}
    class={`inline-flex max-w-full items-center gap-1.5 rounded-pill border border-line-accent/55 bg-[color-mix(in_srgb,var(--color-river-deep)_10%,transparent)] font-medium text-ink [&_svg]:shrink-0 [&_svg]:text-river-deep ${
      props.inline
        ? "mb-1.5 py-0.5 px-2 text-[11px] [&_svg]:size-3"
        : "py-0.5 pl-2.5 pr-1.5 text-xs [&_svg]:size-3.5"
    }`}
  >
    <Icon name={focusIcon(props.focus)} />
    <span class="truncate">{props.focus.label}</span>
    <Show when={props.focus.subtitle}>
      {(sub) => <span class="truncate font-mono text-[10.5px] text-ink-muted">· {sub()}</span>}
    </Show>
    <Show when={props.onClear}>
      <button
        type="button"
        class="inline-grid place-items-center flex-none size-4 min-h-0 p-0 border-0 rounded-pill bg-transparent text-ink-muted cursor-pointer hover:bg-chrome-hover hover:text-ink [&_svg]:size-2.5"
        aria-label={t("desktop.clearFocus")}
        onClick={() => props.onClear?.()}
      >
        <Icon name="close" />
      </button>
    </Show>
  </span>
);
