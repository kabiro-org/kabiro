import { Show } from "solid-js";
import type { StudioFocus } from "#domain/conversation/conversation";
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
          ? "inline-flex max-w-full items-center gap-1.5 mb-1.5 py-0.5 px-2 rounded-pill border border-white/25 bg-white/14 font-mono text-[10.5px] font-medium text-white [&_svg]:size-3 [&_svg]:shrink-0 [&_svg]:text-white/90"
          : "inline-flex max-w-full items-center gap-1.5 py-1 px-2.5 rounded-pill border border-line-accent bg-[color-mix(in_srgb,var(--material-accent)_55%,var(--material-card))] text-xs font-medium text-ink [&_svg]:size-3.5 [&_svg]:shrink-0 [&_svg]:text-river-deep"
      }
    >
      <Icon name={focusIcon(props.focus)} />
      <span class="truncate">{props.focus.label}</span>
      <Show when={props.focus.subtitle}>
        {(sub) => (
          <span
            class={`truncate font-mono text-[10.5px] ${props.inline ? "text-white/80" : "text-ink-muted"}`}
          >
            · {sub()}
          </span>
        )}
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
