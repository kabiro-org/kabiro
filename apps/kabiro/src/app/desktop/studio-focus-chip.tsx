import { Show } from "solid-js";
import type { StudioFocus } from "#domain/conversation";
import { Icon, type IconName } from "../ui/icon";

function focusIcon(focus: StudioFocus): IconName {
  if (focus.studio === "agents") {
    if (focus.kind === "workflow" || focus.kind === "step") return "epic";
    if (focus.kind === "tool") return "link";
    return "agent";
  }
  switch (focus.kind) {
    case "datastore":
      return "knowledge";
    case "release":
      return "release";
    case "target":
      return "cloud";
    case "incident":
      return "signal";
    case "service":
    case "branch":
    case "blueprint":
      return "ide";
    default:
      return "system";
  }
}

export function StudioFocusChip(props: {
  focus: StudioFocus;
  inline?: boolean | undefined;
  onClear?: (() => void) | undefined;
}) {
  return (
    <span
      data-studio-focus={props.focus.id}
      class={
        props.inline
          ? "inline-flex max-w-full items-center gap-1.5 mb-1.5 py-0.5 pl-2 pr-2 rounded-xs border-l-2 border-l-river-deep bg-[color-mix(in_srgb,var(--color-river-deep)_10%,transparent)] text-[11px] font-medium text-ink [&_svg]:size-3 [&_svg]:shrink-0 [&_svg]:text-river-deep"
          : "inline-flex max-w-full items-center gap-1.5 py-0.5 pl-2 pr-1.5 rounded-xs border-l-2 border-l-river-deep bg-[color-mix(in_srgb,var(--color-river-deep)_10%,transparent)] text-xs font-medium text-ink [&_svg]:size-3.5 [&_svg]:shrink-0 [&_svg]:text-river-deep"
      }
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
          aria-label="Clear focus"
          onClick={() => props.onClear?.()}
        >
          <Icon name="close" />
        </button>
      </Show>
    </span>
  );
}
