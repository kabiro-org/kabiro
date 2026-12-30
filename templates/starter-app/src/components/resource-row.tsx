import { createSignal, onCleanup, Show } from "solid-js";
import type { TeamResourceItem } from "../lib/resources.ts";
import { CATEGORY_STYLE, CategoryIcon } from "./category-icon.tsx";

function hostnameOf(rawUrl: string): string {
  try {
    return new URL(rawUrl).host.replace(/^www\./, "");
  } catch {
    return rawUrl;
  }
}

export function PinnedTile(props: { resource: TeamResourceItem }) {
  const style = () => CATEGORY_STYLE[props.resource.category];
  return (
    <a
      href={props.resource.url}
      target="_blank"
      rel="noopener noreferrer"
      class="group flex items-center gap-3 rounded-xl bg-white/80 px-3.5 py-3 ring-1 ring-stone-200/80 transition-[background-color,box-shadow,transform] duration-150 hover:-translate-y-px hover:bg-white hover:shadow-[0_6px_20px_-8px_rgba(24,24,27,0.12)] hover:ring-stone-300/90"
    >
      <span
        class={`inline-flex size-9 flex-none items-center justify-center rounded-lg ring-1 ring-inset ${style().iconBg}`}
      >
        <CategoryIcon category={props.resource.category} class="size-[18px]" />
      </span>
      <span class="min-w-0 flex-1">
        <span class="flex items-center justify-between gap-2">
          <span class="truncate text-[13.5px] font-medium tracking-[-0.01em] text-stone-900">
            {props.resource.title}
          </span>
          <span
            class="flex-none text-xs text-stone-300 transition-[color,transform] duration-150 group-hover:translate-x-0.5 group-hover:-translate-y-0.5 group-hover:text-stone-700"
            aria-hidden="true"
          >
            ↗
          </span>
        </span>
        <span class="mt-0.5 block truncate font-mono text-[11px] text-stone-400">
          {hostnameOf(props.resource.url)}
        </span>
      </span>
    </a>
  );
}

export function ResourceRow(props: {
  resource: TeamResourceItem;
  canEdit: boolean;
  busy: boolean;
  onTogglePin(id: string): void;
  onDelete(id: string): void;
}) {
  const [copied, setCopied] = createSignal(false);
  let copyTimer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(copyTimer));

  const copyLink = async () => {
    try {
      await navigator.clipboard.writeText(props.resource.url);
      setCopied(true);
      clearTimeout(copyTimer);
      copyTimer = setTimeout(() => setCopied(false), 1_500);
    } catch {
      setCopied(false);
    }
  };

  const style = () => CATEGORY_STYLE[props.resource.category];

  return (
    <li class="group flex items-center gap-3.5 px-4 py-3 transition-colors duration-150 hover:bg-stone-50/90">
      <a
        href={props.resource.url}
        target="_blank"
        rel="noopener noreferrer"
        class="flex min-w-0 flex-1 items-center gap-3.5 outline-none focus-visible:rounded-lg focus-visible:ring-2 focus-visible:ring-stone-900/20"
      >
        <span
          class={`inline-flex size-8 flex-none items-center justify-center rounded-lg ring-1 ring-inset ${style().iconBg}`}
        >
          <CategoryIcon category={props.resource.category} class="size-4" />
        </span>
        <span class="min-w-0 flex-1">
          <span class="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
            <span class="text-[14px] font-medium tracking-[-0.01em] text-stone-900 transition-colors group-hover:text-stone-950">
              {props.resource.title}
            </span>
            <span class="truncate font-mono text-[11.5px] text-stone-400">
              {hostnameOf(props.resource.url)}
            </span>
            <Show when={props.resource.pinned}>
              <span class="rounded-full bg-stone-100 px-1.5 py-px text-[10px] font-medium text-stone-500">
                Pinned
              </span>
            </Show>
          </span>
          <Show when={props.resource.description}>
            <span class="mt-0.5 block truncate text-[12.5px] text-stone-500">
              {props.resource.description}
            </span>
          </Show>
        </span>
      </a>

      <div class="flex flex-none items-center gap-1">
        <span class="mr-1.5 hidden items-center gap-1.5 text-[11.5px] text-stone-400 sm:inline-flex group-hover:hidden group-focus-within:hidden">
          <span class={`size-1.5 rounded-full ${style().dot}`} aria-hidden="true" />
          {style().label}
        </span>

        <div class="flex items-center gap-0.5 sm:hidden sm:group-hover:flex sm:group-focus-within:flex">
          <button
            type="button"
            class="inline-flex h-7 cursor-pointer items-center rounded-md px-2 text-xs font-medium text-stone-500 transition-colors hover:bg-stone-200/70 hover:text-stone-900"
            onClick={() => void copyLink()}
          >
            {copied() ? "Copied" : "Copy"}
          </button>
          <Show when={props.canEdit}>
            <button
              type="button"
              disabled={props.busy}
              class="inline-flex h-7 cursor-pointer items-center rounded-md px-2 text-xs font-medium text-stone-500 transition-colors hover:bg-stone-200/70 hover:text-stone-900 disabled:opacity-50"
              onClick={() => props.onTogglePin(props.resource.id)}
            >
              {props.resource.pinned ? "Unpin" : "Pin"}
            </button>
            <button
              type="button"
              disabled={props.busy}
              class="inline-flex h-7 cursor-pointer items-center rounded-md px-2 text-xs font-medium text-rose-600 transition-colors hover:bg-rose-50 disabled:opacity-50"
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
          class="inline-flex size-7 items-center justify-center rounded-md text-xs text-stone-300 transition-[color,transform] duration-150 group-hover:translate-x-0.5 group-hover:-translate-y-0.5 group-hover:text-stone-600"
        >
          ↗
        </a>
      </div>
    </li>
  );
}
