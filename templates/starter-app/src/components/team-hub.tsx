import { useServerFn } from "@tanstack/solid-start";
import { Toggle, ToggleGroup } from "@ui-sdk/solid/toggle";
import { createMemo, createSignal, For, Show } from "solid-js";
import {
  RESOURCE_CATEGORIES,
  type ResourceCategory,
  type TeamResourceItem,
} from "../lib/resources.ts";
import { authClient, createSubmission } from "../lib/submission.ts";
import { deleteResource, togglePinResource } from "../server-functions/resources.ts";
import type { SessionUser } from "../web.tsx";
import { AuthDialog } from "./auth-dialog.tsx";
import { ResourceCard } from "./resource-card.tsx";
import { ResourceDialog } from "./resource-dialog.tsx";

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

  const pinnedItems = createMemo(() => filtered().filter((item) => item.pinned));
  const regularItems = createMemo(() => filtered().filter((item) => !item.pinned));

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
    <div class="min-h-screen bg-slate-50 text-slate-900">
      <header class="sticky top-0 z-20 border-b border-slate-200/80 bg-white/85 backdrop-blur-md">
        <div class="mx-auto flex max-w-5xl items-center justify-between gap-4 px-5 py-3.5">
          <div class="flex min-w-0 items-center gap-3">
            <span class="inline-flex size-8 flex-none items-center justify-center rounded-lg bg-slate-900 text-xs font-semibold tracking-tight text-white">
              TH
            </span>
            <div class="min-w-0">
              <div class="flex items-center gap-2">
                <span class="truncate text-sm font-semibold tracking-tight text-slate-900">
                  Team Hub
                </span>
                <span class="hidden items-center gap-1.5 rounded-full border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-[11px] font-medium text-emerald-700 sm:inline-flex">
                  <span class="size-1.5 rounded-full bg-emerald-500" aria-hidden="true" />
                  PostgreSQL &amp; Auth ready
                </span>
              </div>
            </div>
          </div>

          <div class="flex flex-none items-center gap-2">
            <Show
              when={props.session}
              fallback={
                <button
                  type="button"
                  class="inline-flex h-9 cursor-pointer items-center justify-center rounded-lg bg-slate-900 px-3.5 text-sm font-medium text-white transition-colors hover:bg-slate-800"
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
                    class="inline-flex h-9 cursor-pointer items-center justify-center rounded-lg bg-slate-900 px-3.5 text-sm font-medium text-white transition-colors hover:bg-slate-800"
                    onClick={() => setAddOpen(true)}
                  >
                    Add resource
                  </button>
                  <span class="hidden px-2 text-sm font-medium text-slate-600 sm:inline">
                    {user().name}
                  </span>
                  <button
                    type="button"
                    disabled={signOut.pending()}
                    class="inline-flex h-9 cursor-pointer items-center justify-center rounded-lg border border-slate-200 bg-white px-3 text-sm font-medium text-slate-700 transition-colors hover:bg-slate-50 disabled:opacity-60"
                    onClick={() => void signOut.submit()}
                  >
                    {signOut.pending() ? "Signing out…" : "Sign out"}
                  </button>
                </>
              )}
            </Show>
          </div>
        </div>
      </header>

      <main class="mx-auto max-w-5xl px-5 py-8">
        <div class="flex flex-col gap-5 sm:flex-row sm:items-end sm:justify-between">
          <div>
            <h1 class="text-2xl font-semibold tracking-tight text-slate-900 sm:text-3xl">
              Team Hub
            </h1>
            <p class="mt-1.5 max-w-xl text-sm leading-relaxed text-slate-500">
              Shared links, internal tools, environments, and runbooks in one place.
              <Show when={!props.session}> Sign in to add or pin team resources.</Show>
            </p>
          </div>

          <div class="w-full sm:w-72">
            <label class="sr-only" for="team-hub-search">
              Search resources
            </label>
            <input
              id="team-hub-search"
              type="search"
              value={query()}
              onInput={(e) => setQuery(e.currentTarget.value)}
              placeholder="Search links, tools, docs…"
              class="w-full rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-sm text-slate-900 shadow-2xs outline-none transition placeholder:text-slate-400 focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20"
            />
          </div>
        </div>

        <div class="mt-6 flex flex-wrap items-center justify-between gap-3">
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
            class="inline-flex flex-wrap items-center gap-1.5"
          >
            <For each={FILTER_OPTIONS} keyed={(opt) => opt.value}>
              {(opt) => (
                <Toggle
                  value={opt().value}
                  class="cursor-pointer rounded-full border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-600 transition-colors hover:border-slate-300 hover:text-slate-900 aria-pressed:border-slate-900 aria-pressed:bg-slate-900 aria-pressed:text-white"
                >
                  {opt().label}
                </Toggle>
              )}
            </For>
          </ToggleGroup>

          <p class="text-xs text-slate-400">
            {filtered().length} {filtered().length === 1 ? "resource" : "resources"}
          </p>
        </div>

        <Show when={actionError() || signOut.error()}>
          <p
            role="alert"
            class="mt-4 rounded-lg border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-sm text-rose-700"
          >
            {actionError() || signOut.error()}
          </p>
        </Show>

        <Show
          when={filtered().length > 0}
          fallback={
            <section class="mt-10 rounded-2xl border border-dashed border-slate-300 bg-white px-6 py-12 text-center">
              <h2 class="text-base font-semibold text-slate-900">No matching resources</h2>
              <p class="mt-1 text-sm text-slate-500">
                Try another search term or clear your category filter.
              </p>
              <button
                type="button"
                class="mt-4 inline-flex h-9 cursor-pointer items-center justify-center rounded-lg border border-slate-200 bg-slate-50 px-3.5 text-sm font-medium text-slate-700 transition-colors hover:bg-slate-100"
                onClick={() => {
                  setQuery("");
                  setFilter("all");
                }}
              >
                Reset filters
              </button>
            </section>
          }
        >
          <Show when={pinnedItems().length > 0}>
            <section class="mt-7" aria-label="Pinned resources">
              <h2 class="text-xs font-semibold tracking-wider text-slate-400 uppercase">Pinned</h2>
              <div class="mt-3 grid grid-cols-1 gap-3.5 sm:grid-cols-2 lg:grid-cols-3">
                <For each={pinnedItems()} keyed={(item) => item.id}>
                  {(item) => (
                    <ResourceCard
                      resource={item()}
                      canEdit={Boolean(props.session)}
                      busy={busyID() === item().id}
                      onTogglePin={(id) => void handleTogglePin(id)}
                      onDelete={(id) => void handleDelete(id)}
                    />
                  )}
                </For>
              </div>
            </section>
          </Show>

          <Show when={regularItems().length > 0}>
            <section class="mt-7" aria-label="All resources">
              <h2 class="text-xs font-semibold tracking-wider text-slate-400 uppercase">
                Directory
              </h2>
              <div class="mt-3 grid grid-cols-1 gap-3.5 sm:grid-cols-2 lg:grid-cols-3">
                <For each={regularItems()} keyed={(item) => item.id}>
                  {(item) => (
                    <ResourceCard
                      resource={item()}
                      canEdit={Boolean(props.session)}
                      busy={busyID() === item().id}
                      onTogglePin={(id) => void handleTogglePin(id)}
                      onDelete={(id) => void handleDelete(id)}
                    />
                  )}
                </For>
              </div>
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
