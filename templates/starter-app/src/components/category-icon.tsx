import { Match, Switch } from "solid-js";
import type { ResourceCategory } from "../lib/resources.ts";

export const CATEGORY_STYLE: Record<
  ResourceCategory,
  { label: string; iconBg: string; dot: string }
> = {
  docs: {
    label: "Docs",
    iconBg: "bg-sky-500/10 text-sky-700 ring-sky-500/15",
    dot: "bg-sky-500",
  },
  tools: {
    label: "Tools",
    iconBg: "bg-violet-500/10 text-violet-700 ring-violet-500/15",
    dot: "bg-violet-500",
  },
  environments: {
    label: "Environments",
    iconBg: "bg-emerald-500/10 text-emerald-700 ring-emerald-500/15",
    dot: "bg-emerald-500",
  },
  team: {
    label: "Team",
    iconBg: "bg-amber-500/12 text-amber-800 ring-amber-500/20",
    dot: "bg-amber-500",
  },
};

export function CategoryIcon(props: { category: ResourceCategory; class?: string | undefined }) {
  const cls = () => props.class ?? "size-4";
  return (
    <Switch>
      <Match when={props.category === "docs"}>
        <svg viewBox="0 0 20 20" fill="none" class={cls()} aria-hidden="true">
          <path
            d="M4.5 3.75A1.75 1.75 0 0 1 6.25 2h5.19a1.75 1.75 0 0 1 1.24.51l2.81 2.81c.33.33.51.78.51 1.24v9.69A1.75 1.75 0 0 1 14.25 18h-8a1.75 1.75 0 0 1-1.75-1.75V3.75Z"
            stroke="currentColor"
            stroke-width="1.5"
            stroke-linejoin="round"
          />
          <path
            d="M7.5 10h5M7.5 13h3.25M11.5 2.5V6h3.5"
            stroke="currentColor"
            stroke-width="1.5"
            stroke-linecap="round"
            stroke-linejoin="round"
          />
        </svg>
      </Match>
      <Match when={props.category === "environments"}>
        <svg viewBox="0 0 20 20" fill="none" class={cls()} aria-hidden="true">
          <circle cx="10" cy="10" r="7.25" stroke="currentColor" stroke-width="1.5" />
          <path
            d="M3.2 10h13.6M10 2.75c2 2.1 3 4.5 3 7.25s-1 5.15-3 7.25c-2-2.1-3-4.5-3-7.25s1-5.15 3-7.25Z"
            stroke="currentColor"
            stroke-width="1.5"
          />
        </svg>
      </Match>
      <Match when={props.category === "team"}>
        <svg viewBox="0 0 20 20" fill="none" class={cls()} aria-hidden="true">
          <circle cx="7.5" cy="7" r="2.5" stroke="currentColor" stroke-width="1.5" />
          <path
            d="M3 15.75c.4-2.3 2.15-3.75 4.5-3.75s4.1 1.45 4.5 3.75"
            stroke="currentColor"
            stroke-width="1.5"
            stroke-linecap="round"
          />
          <circle cx="13.75" cy="7.5" r="2" stroke="currentColor" stroke-width="1.5" />
          <path
            d="M13.5 12.25c1.75.15 3.1 1.25 3.5 3.25"
            stroke="currentColor"
            stroke-width="1.5"
            stroke-linecap="round"
          />
        </svg>
      </Match>
      <Match when={props.category === "tools"}>
        <svg viewBox="0 0 20 20" fill="none" class={cls()} aria-hidden="true">
          <rect
            x="2.75"
            y="3.5"
            width="14.5"
            height="13"
            rx="2.5"
            stroke="currentColor"
            stroke-width="1.5"
          />
          <path
            d="m6.5 8 2.25 2-2.25 2M10.5 12h3"
            stroke="currentColor"
            stroke-width="1.5"
            stroke-linecap="round"
            stroke-linejoin="round"
          />
        </svg>
      </Match>
    </Switch>
  );
}
