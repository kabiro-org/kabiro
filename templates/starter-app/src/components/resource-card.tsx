import { createSignal, onCleanup, Show } from "solid-js";
import type { ResourceCategory, TeamResourceItem } from "../lib/resources.ts";

const CATEGORY_META: Record<ResourceCategory, { label: string; badge: string }> = {
  docs: { label: "Docs", badge: "bg-sky-50 text-sky-700 border-sky-200/80" },
  tools: { label: "Tools", badge: "bg-indigo-50 text-indigo-700 border-indigo-200/80" },
  environments: {
    label: "Environments",
    badge: "bg-emerald-50 text-emerald-700 border-emerald-200/80",
  },
  team: { label: "Team", badge: "bg-amber-50 text-amber-800 border-amber-200/80" },
};

function hostnameOf(rawUrl: string): string {
  try {
    return new URL(rawUrl).host;
  } catch {
    return rawUrl;
  }
}

export function ResourceCard(props: {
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
      copyTimer = setTimeout(() => setCopied(false), 1_600);
    } catch {
      setCopied(false);
    }
  };

  const meta = () => CATEGORY_META[props.resource.category];

  return (
    <article class="group flex flex-col justify-between rounded-xl border border-slate-200/90 bg-white p-4 shadow-2xs transition-[border-color,box-shadow,transform] duration-150 hover:border-slate-300 hover:shadow-sm">
      <div>
        <div class="flex items-center justify-between gap-2">
          <span
            class={`inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-medium ${meta().badge}`}
          >
            {meta().label}
          </span>
          <Show when={props.resource.pinned}>
            <span class="text-[11px] font-medium text-slate-400">Pinned</span>
          </Show>
        </div>

        <a
          href={props.resource.url}
          target="_blank"
          rel="noopener noreferrer"
          class="mt-2.5 block text-[15px] font-semibold tracking-tight text-slate-900 transition-colors hover:text-indigo-600"
        >
          {props.resource.title}
        </a>
        <p class="mt-0.5 truncate font-mono text-xs text-slate-400">
          {hostnameOf(props.resource.url)}
        </p>

        <Show when={props.resource.description}>
          <p class="mt-2.5 line-clamp-2 text-sm leading-relaxed text-slate-600">
            {props.resource.description}
          </p>
        </Show>
      </div>

      <div class="mt-4 flex items-center justify-between gap-2 border-t border-slate-100 pt-3">
        <div class="flex items-center gap-1.5">
          <a
            href={props.resource.url}
            target="_blank"
            rel="noopener noreferrer"
            class="inline-flex h-7 items-center rounded-md border border-slate-200 bg-slate-50 px-2.5 text-xs font-medium text-slate-700 transition-colors hover:border-slate-300 hover:bg-slate-100 hover:text-slate-900"
          >
            Open ↗
          </a>
          <button
            type="button"
            class="inline-flex h-7 cursor-pointer items-center rounded-md px-2 text-xs font-medium text-slate-500 transition-colors hover:bg-slate-100 hover:text-slate-900"
            onClick={() => void copyLink()}
          >
            {copied() ? "Copied" : "Copy"}
          </button>
        </div>

        <Show when={props.canEdit}>
          <div class="flex items-center gap-1">
            <button
              type="button"
              disabled={props.busy}
              class="inline-flex h-7 cursor-pointer items-center rounded-md px-2 text-xs font-medium text-slate-500 transition-colors hover:bg-slate-100 hover:text-slate-900 disabled:opacity-50"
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
          </div>
        </Show>
      </div>
    </article>
  );
}
