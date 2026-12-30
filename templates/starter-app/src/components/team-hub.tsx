import { useServerFn } from "@tanstack/solid-start";
import { Toggle, ToggleGroup } from "@ui-sdk/solid/toggle";
import { createMemo, createSignal, For, onSettled, Show } from "solid-js";
import {
  RESOURCE_CATEGORIES,
  type ResourceCategory,
  type TeamResourceItem,
} from "../lib/resources.ts";
import { authClient, createSubmission } from "../lib/submission.ts";
import { deleteResource, togglePinResource } from "../server-functions/resources.ts";
import type { SessionUser } from "../web.tsx";
import { AuthDialog } from "./auth-dialog.tsx";
import { ResourceDialog } from "./resource-dialog.tsx";
import { PinnedTile, ResourceRow } from "./resource-row.tsx";

type FilterValue = "all" | ResourceCategory;

const FILTER_OPTIONS: readonly { value: FilterValue; label: string }[] = [
  { value: "all", label: "All" },
  { value: "docs", label: "Docs" },
  { value: "tools", label: "Tools" },
  { value: "environments", label: "Environments" },
  { value: "team", label: "Team" },
];

export function TeamHub(props: {
  session: SessionUser | null;
  resources: readonly TeamResourceItem[];
  onRefreshSession(): void;
  onRefreshResources(): void;
}) {
  const runTogglePin = useServerFn(togglePinResource);
  const runDelete = useServerFn(deleteResource);

  const [query, setQuery] = createSignal("");
  const [filter, setFilter] = createSignal<FilterValue>("all");
  const [authOpen, setAuthOpen] = createSignal(false);
  const [addOpen, setAddOpen] = createSignal(false);
  const [actionError, setActionError] = createSignal("");
  const [busyID, setBusyID] = createSignal<string | null>(null);
  let searchInputEl: HTMLInputElement | undefined;

  onSettled(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "/" || e.metaKey || e.ctrlKey || e.altKey) return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      e.preventDefault();
      searchInputEl?.focus();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  const signOut = createSubmission(
    async () => {
      const res = await authClient().signOut();
      return res.error ? (res.error.message ?? "Could not sign out.") : null;
    },
    () => props.onRefreshSession(),
    "Could not sign out. Check your connection and try again.",
  );

  const filtered = createMemo(() => {
    const q = query().trim().toLowerCase();
    const cat = filter();
    return props.resources.filter((item) => {
      if (cat !== "all" && item.category !== cat) return false;
      if (!q) return true;
      return (
        item.title.toLowerCase().includes(q) ||
        item.description.toLowerCase().includes(q) ||
        item.url.toLowerCase().includes(q)
      );
    });
  });

  const pinnedItems = createMemo(() => props.resources.filter((item) => item.pinned));
  const showPinnedBar = () => !query().trim() && filter() === "all" && pinnedItems().length > 0;
  const directoryItems = createMemo(() =>
    showPinnedBar() ? filtered().filter((item) => !item.pinned) : filtered(),
  );

  const handleTogglePin = async (id: string) => {
    if (busyID()) return;
    setBusyID(id);
    setActionError("");
    try {
      await runTogglePin({ data: { id } });
      props.onRefreshResources();
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : "Could not update pin state.");
    } finally {
      setBusyID(null);
    }
  };

  const handleDelete = async (id: string) => {
    if (busyID()) return;
    setBusyID(id);
    setActionError("");
    try {
      await runDelete({ data: { id } });
      props.onRefreshResources();
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : "Could not remove resource.");
    } finally {
      setBusyID(null);
    }
  };

  return (
    <div class="hub-canvas min-h-screen text-stone-900">
      <header class="mx-auto flex max-w-3xl items-center justify-between gap-4 px-5 pt-6 pb-2">
        <div class="flex items-center gap-2.5">
          <span
            class="inline-flex size-7 items-center justify-center rounded-lg bg-stone-900 text-white shadow-xs"
            aria-hidden="true"
          >
            <svg viewBox="0 0 16 16" fill="none" class="size-3.5" aria-hidden="true">
              <rect x="2" y="2" width="5" height="5" rx="1.2" fill="currentColor" />
              <rect x="9" y="2" width="5" height="5" rx="1.2" fill="currentColor" opacity="0.45" />
              <rect x="2" y="9" width="5" height="5" rx="1.2" fill="currentColor" opacity="0.45" />
              <rect x="9" y="9" width="5" height="5" rx="1.2" fill="currentColor" />
            </svg>
          </span>
          <span class="text-sm font-semibold tracking-[-0.02em] text-stone-900">Team Hub</span>
          <span
            title="PostgreSQL & Better Auth connected"
            class="size-1.5 rounded-full bg-emerald-500 ring-4 ring-emerald-500/15"
            aria-hidden="true"
          />
        </div>

        <div class="flex items-center gap-2">
          <Show
            when={props.session}
            fallback={
              <button
                type="button"
                class="inline-flex h-8 cursor-pointer items-center justify-center rounded-full bg-stone-900 px-3.5 text-xs font-medium text-white shadow-2xs transition-colors hover:bg-stone-800"
                onClick={() => setAuthOpen(true)}
              >
                Sign in
              </button>
            }
          >
            {(user) => (
              <>
                <button
                  type="button"
                  class="inline-flex h-8 cursor-pointer items-center justify-center rounded-full bg-stone-900 px-3.5 text-xs font-medium text-white shadow-2xs transition-colors hover:bg-stone-800"
                  onClick={() => setAddOpen(true)}
                >
                  Add resource
                </button>
                <span class="hidden pl-1 text-xs font-medium text-stone-500 sm:inline">
                  {user().name}
                </span>
                <button
                  type="button"
                  disabled={signOut.pending()}
                  class="inline-flex h-8 cursor-pointer items-center justify-center rounded-full px-3 text-xs font-medium text-stone-600 transition-colors hover:bg-stone-200/70 hover:text-stone-900 disabled:opacity-60"
                  onClick={() => void signOut.submit()}
                >
                  {signOut.pending() ? "Signing out…" : "Sign out"}
                </button>
              </>
            )}
          </Show>
        </div>
      </header>

      <main class="mx-auto max-w-3xl px-5 pt-10 pb-16">
        <div class="max-w-xl">
          <h1 class="text-[28px] leading-[1.15] font-semibold tracking-[-0.03em] text-stone-950 sm:text-[32px]">
            Team Hub
          </h1>
          <p class="mt-2 text-[14.5px] leading-relaxed text-stone-500">
            One fast place for your team&apos;s docs, internal tools, and environments.
            <Show when={!props.session}> Sign in to add or pin links.</Show>
          </p>
        </div>

        <div class="relative mt-6">
          <label class="sr-only" for="team-hub-search">
            Search resources
          </label>
          <svg
            viewBox="0 0 20 20"
            fill="none"
            class="pointer-events-none absolute top-1/2 left-3.5 size-4 -translate-y-1/2 text-stone-400"
            aria-hidden="true"
          >
            <circle cx="9" cy="9" r="5.75" stroke="currentColor" stroke-width="1.5" />
            <path
              d="m13.5 13.5 3.25 3.25"
              stroke="currentColor"
              stroke-width="1.5"
              stroke-linecap="round"
            />
          </svg>
          <input
            ref={searchInputEl}
            id="team-hub-search"
            type="search"
            value={query()}
            onInput={(e) => setQuery(e.currentTarget.value)}
            placeholder="Search links, tools, runbooks…"
            class="h-11 w-full rounded-xl bg-white pr-12 pl-10 text-sm text-stone-900 shadow-[0_2px_12px_-4px_rgba(24,24,27,0.08)] ring-1 ring-stone-200/90 outline-none transition placeholder:text-stone-400 focus:ring-2 focus:ring-stone-900/20"
          />
          <Show
            when={query().trim()}
            fallback={
              <kbd class="pointer-events-none absolute top-1/2 right-3 hidden -translate-y-1/2 rounded-md border border-stone-200 bg-stone-50 px-1.5 py-0.5 font-mono text-[10.5px] font-medium text-stone-400 sm:inline-block">
                /
              </kbd>
            }
          >
            <button
              type="button"
              aria-label="Clear search"
              class="absolute top-1/2 right-2.5 inline-flex size-6 -translate-y-1/2 cursor-pointer items-center justify-center rounded-md text-stone-400 transition-colors hover:bg-stone-100 hover:text-stone-700"
              onClick={() => setQuery("")}
            >
              ×
            </button>
          </Show>
        </div>

        <Show when={showPinnedBar()}>
          <section class="mt-7" aria-label="Pinned resources">
            <h2 class="text-[11px] font-medium tracking-[0.06em] text-stone-400 uppercase">
              Quick launch
            </h2>
            <div class="mt-2.5 grid grid-cols-1 gap-2.5 sm:grid-cols-2">
              <For each={pinnedItems()} keyed={(item) => item.id}>
                {(item) => <PinnedTile resource={item()} />}
              </For>
            </div>
          </section>
        </Show>

        <div class="mt-8 flex flex-wrap items-center justify-between gap-3 border-b border-stone-200/80 pb-2.5">
          <ToggleGroup
            aria-label="Filter by category"
            deselectable={false}
            value={[filter()]}
            onValueChange={([next]) => {
              if (
                next === "all" ||
                (next && (RESOURCE_CATEGORIES as readonly string[]).includes(next))
              ) {
                setFilter(next as FilterValue);
              }
            }}
            class="inline-flex flex-wrap items-center gap-1"
          >
            <For each={FILTER_OPTIONS} keyed={(opt) => opt.value}>
              {(opt) => (
                <Toggle
                  value={opt().value}
                  class="cursor-pointer rounded-full px-2.5 py-1 text-xs font-medium text-stone-500 transition-colors hover:text-stone-900 aria-pressed:bg-stone-900 aria-pressed:text-white"
                >
                  {opt().label}
                </Toggle>
              )}
            </For>
          </ToggleGroup>

          <span class="font-mono text-[11px] text-stone-400 tabular-nums">
            {filtered().length} {filtered().length === 1 ? "link" : "links"}
          </span>
        </div>

        <Show when={actionError() || signOut.error()}>
          <p
            role="alert"
            class="mt-4 rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-sm text-rose-700"
          >
            {actionError() || signOut.error()}
          </p>
        </Show>

        <Show
          when={filtered().length > 0}
          fallback={
            <div class="mt-8 rounded-2xl border border-dashed border-stone-300/90 bg-white/60 px-6 py-12 text-center">
              <p class="text-sm font-medium text-stone-800">No links match that filter</p>
              <p class="mt-1 text-xs text-stone-500">Try another keyword or switch back to All.</p>
              <button
                type="button"
                class="mt-4 inline-flex h-8 cursor-pointer items-center justify-center rounded-full bg-stone-900 px-3.5 text-xs font-medium text-white transition-colors hover:bg-stone-800"
                onClick={() => {
                  setQuery("");
                  setFilter("all");
                }}
              >
                Reset filters
              </button>
            </div>
          }
        >
          <Show when={directoryItems().length > 0}>
            <section class="mt-4" aria-label="Directory">
              <ul class="m-0 list-none divide-y divide-stone-100 overflow-hidden rounded-2xl bg-white/90 p-0 shadow-[0_1px_3px_rgba(24,24,27,0.04)] ring-1 ring-stone-200/80">
                <For each={directoryItems()} keyed={(item) => item.id}>
                  {(item) => (
                    <ResourceRow
                      resource={item()}
                      canEdit={Boolean(props.session)}
                      busy={busyID() === item().id}
                      onTogglePin={(id) => void handleTogglePin(id)}
                      onDelete={(id) => void handleDelete(id)}
                    />
                  )}
                </For>
              </ul>
            </section>
          </Show>
        </Show>
      </main>

      <AuthDialog
        open={authOpen()}
        onOpenChange={setAuthOpen}
        onAuthenticated={() => props.onRefreshSession()}
      />
      <ResourceDialog
        open={addOpen()}
        onOpenChange={setAddOpen}
        onCreated={() => props.onRefreshResources()}
      />
    </div>
  );
}
