import { Show } from "solid-js";
import type { TeamResourceItem } from "../lib/resources.ts";
import { CATEGORY_STYLE, CategoryIcon } from "./category-icon.tsx";

function hostnameOf(rawUrl: string): string {
  try {
    return new URL(rawUrl).host.replace(/^www\./, "");
  } catch {
    return rawUrl;
  }
}

export function ResourceRow(props: {
  resource: TeamResourceItem;
  active: boolean;
  canEdit: boolean;
  busy: boolean;
  onHighlight(): void;
  onCopy(url: string): void;
  onTogglePin(id: string): void;
  onDelete(id: string): void;
}) {
  const style = () => CATEGORY_STYLE[props.resource.category];

  return (
    <li
      data-active={props.active ? "true" : undefined}
      onMouseEnter={() => props.onHighlight()}
      class={[
        "group relative flex items-center gap-3.5 rounded-xl px-3 py-3 transition-colors duration-100",
        props.active ? "bg-stone-900/[0.045]" : "hover:bg-stone-900/[0.03]",
      ].join(" ")}
    >
      <a
        href={props.resource.url}
        target="_blank"
        rel="noopener noreferrer"
        class="flex min-w-0 flex-1 items-center gap-3.5 outline-none"
      >
        <span
          class={`inline-flex size-9 flex-none items-center justify-center rounded-xl ring-1 ring-inset ${style().iconBg}`}
        >
          <CategoryIcon category={props.resource.category} class="size-[17px]" />
        </span>

        <span class="min-w-0 flex-1">
          <span class="flex items-center gap-2">
            <span class="truncate text-[14.5px] font-medium tracking-[-0.015em] text-stone-950">
              {props.resource.title}
            </span>
            <Show when={props.resource.pinned}>
              <span
                class="inline-flex flex-none items-center text-[11px] text-amber-500"
                title="Pinned"
                aria-hidden="true"
              >
                ★
              </span>
            </Show>
            <span class="hidden truncate font-mono text-[11.5px] text-stone-400 sm:inline">
              {hostnameOf(props.resource.url)}
            </span>
          </span>
          <Show when={props.resource.description}>
            <span class="mt-0.5 block truncate text-[13px] text-stone-500">
              {props.resource.description}
            </span>
          </Show>
        </span>
      </a>

      <div class="flex flex-none items-center gap-1">
        <span
          class={[
            "mr-1 items-center gap-1.5 text-[11.5px] text-stone-400",
            props.active
              ? "hidden"
              : "hidden sm:inline-flex group-hover:hidden group-focus-within:hidden",
          ].join(" ")}
        >
          <span class={`size-1.5 rounded-full ${style().dot}`} aria-hidden="true" />
          {style().label}
        </span>

        <div
          class={[
            "items-center gap-0.5",
            props.active ? "flex" : "flex sm:hidden sm:group-hover:flex sm:group-focus-within:flex",
          ].join(" ")}
        >
          <button
            type="button"
            class="inline-flex h-7 cursor-pointer items-center rounded-full px-2.5 text-xs font-medium text-stone-600 transition-colors hover:bg-stone-900/[0.08] hover:text-stone-950"
            onClick={() => props.onCopy(props.resource.url)}
          >
            Copy
          </button>
          <Show when={props.canEdit}>
            <button
              type="button"
              disabled={props.busy}
              class="inline-flex h-7 cursor-pointer items-center rounded-full px-2.5 text-xs font-medium text-stone-600 transition-colors hover:bg-stone-900/[0.08] hover:text-stone-950 disabled:opacity-50"
              onClick={() => props.onTogglePin(props.resource.id)}
            >
              {props.resource.pinned ? "Unpin" : "Pin"}
            </button>
            <button
              type="button"
              disabled={props.busy}
              class="inline-flex h-7 cursor-pointer items-center rounded-full px-2.5 text-xs font-medium text-rose-600 transition-colors hover:bg-rose-500/10 disabled:opacity-50"
              onClick={() => props.onDelete(props.resource.id)}
            >
              Remove
            </button>
          </Show>
        </div>

        <a
          href={props.resource.url}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={`Open ${props.resource.title}`}
          class={[
            "inline-flex size-7 items-center justify-center rounded-full text-xs transition-[color,transform] duration-150",
            props.active
              ? "translate-x-0.5 -translate-y-0.5 text-stone-700"
              : "text-stone-300 group-hover:translate-x-0.5 group-hover:-translate-y-0.5 group-hover:text-stone-700",
          ].join(" ")}
        >
          ↗
        </a>
      </div>
    </li>
  );
}
