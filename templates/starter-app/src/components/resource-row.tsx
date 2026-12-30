import { Show } from "solid-js";
import type { TeamResourceItem } from "../lib/resources.ts";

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
  return (
    <li
      data-active={props.active ? "true" : undefined}
      onMouseEnter={() => props.onHighlight()}
      class={[
        "group flex items-center justify-between gap-4 rounded-lg px-2.5 py-3 transition-colors duration-100 -mx-2.5",
        props.active ? "bg-zinc-100" : "hover:bg-zinc-100/80",
      ].join(" ")}
    >
      <a
        href={props.resource.url}
        target="_blank"
        rel="noopener noreferrer"
        class="flex min-w-0 flex-1 items-baseline gap-2.5 outline-none"
      >
        <span class="truncate text-[14px] font-medium tracking-[-0.015em] text-zinc-950">
          {props.resource.title}
        </span>
        <Show when={props.resource.pinned}>
          <span class="flex-none text-[10px] text-zinc-400" title="Pinned" aria-hidden="true">
            ★
          </span>
        </Show>
        <Show when={props.resource.description}>
          <span class="hidden min-w-0 flex-1 truncate text-[13px] text-zinc-500 sm:inline">
            {props.resource.description}
          </span>
        </Show>
      </a>

      <div class="flex flex-none items-center gap-2">
        <span
          class={[
            "font-mono text-[11.5px] text-zinc-400",
            props.active ? "hidden" : "inline group-hover:hidden group-focus-within:hidden",
          ].join(" ")}
        >
          {hostnameOf(props.resource.url)}
        </span>

        <div
          class={[
            "items-center gap-1",
            props.active ? "flex" : "hidden group-hover:flex group-focus-within:flex",
          ].join(" ")}
        >
          <button
            type="button"
            class="inline-flex h-6 cursor-pointer items-center rounded-full bg-zinc-200/80 px-2.5 text-[11px] font-medium text-zinc-900 transition-colors hover:bg-zinc-300/80"
            onClick={() => props.onCopy(props.resource.url)}
          >
            Copy
          </button>
          <Show when={props.canEdit}>
            <button
              type="button"
              disabled={props.busy}
              class="inline-flex h-6 cursor-pointer items-center rounded-full px-2 text-[11px] font-medium text-zinc-600 transition-colors hover:bg-zinc-200/80 hover:text-zinc-950 disabled:opacity-50"
              onClick={() => props.onTogglePin(props.resource.id)}
            >
              {props.resource.pinned ? "Unpin" : "Pin"}
            </button>
            <button
              type="button"
              disabled={props.busy}
              class="inline-flex h-6 cursor-pointer items-center rounded-full px-2 text-[11px] font-medium text-rose-600 transition-colors hover:bg-rose-500/10 disabled:opacity-50"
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
          class="text-xs text-zinc-400 transition-[color,transform] duration-150 group-hover:translate-x-0.5 group-hover:-translate-y-0.5 group-hover:text-zinc-900"
        >
          ↗
        </a>
      </div>
    </li>
  );
}
