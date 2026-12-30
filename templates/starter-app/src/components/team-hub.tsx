import { useServerFn } from "@tanstack/solid-start";
import { Toggle, ToggleGroup } from "@ui-sdk/solid/toggle";
import { createMemo, createSignal, For, onCleanup, onSettled, Show } from "solid-js";
import {
  RESOURCE_CATEGORIES,
  type ResourceCategory,
  type TeamResourceItem,
} from "../lib/resources.ts";
import { authClient, createSubmission } from "../lib/submission.ts";
import {
  createResource,
  deleteResource,
  togglePinResource,
} from "../server-functions/resources.ts";
import type { SessionUser } from "../web.tsx";
import { AuthDialog } from "./auth-dialog.tsx";
import { ResourceRow } from "./resource-row.tsx";

type FilterValue = "all" | ResourceCategory;

const FILTER_OPTIONS: readonly { value: FilterValue; label: string }[] = [
  { value: "all", label: "All" },
  { value: "docs", label: "Docs" },
  { value: "tools", label: "Tools" },
  { value: "environments", label: "Environments" },
  { value: "team", label: "Team" },
];

const URL_RE = /^https?:\/\/[^\s]+$/i;

function suggestTitleFromUrl(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    const seg = u.pathname.split("/").filter(Boolean).at(-1);
    const base = (seg ?? u.hostname.replace(/^www\./, "").split(".")[0] ?? "Resource")
      .replace(/[-_]+/g, " ")
      .trim();
    return base ? base.charAt(0).toUpperCase() + base.slice(1) : "Team link";
  } catch {
    return "";
  }
}

export function TeamHub(props: {
  session: SessionUser | null;
  resources: readonly TeamResourceItem[];
  onRefreshSession(): void;
  onRefreshResources(): void;
}) {
  const runCreate = useServerFn(createResource);
  const runTogglePin = useServerFn(togglePinResource);
  const runDelete = useServerFn(deleteResource);

  const [query, setQuery] = createSignal("");
  const [filter, setFilter] = createSignal<FilterValue>("all");
  const [activeIndex, setActiveIndex] = createSignal(0);
  const [authOpen, setAuthOpen] = createSignal(false);
  const [composeOpen, setComposeOpen] = createSignal(false);
  const [draftTitle, setDraftTitle] = createSignal("");
  const [draftUrl, setDraftUrl] = createSignal("");
  const [draftDescription, setDraftDescription] = createSignal("");
  const [draftCategory, setDraftCategory] = createSignal<ResourceCategory>("tools");
  const [actionError, setActionError] = createSignal("");
  const [toastText, setToastText] = createSignal("");
  const [busyID, setBusyID] = createSignal<string | null>(null);
  let searchEl: HTMLInputElement | undefined;
  let toastTimer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(toastTimer));

  const showToast = (msg: string) => {
    setToastText(msg);
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => setToastText(""), 1_800);
  };

  const signOut = createSubmission(
    async () => {
      const res = await authClient().signOut();
      return res.error ? (res.error.message ?? "Could not sign out.") : null;
    },
    () => {
      setComposeOpen(false);
      props.onRefreshSession();
    },
    "Could not sign out. Check your connection and try again.",
  );

  const saveDraft = createSubmission(
    async () => {
      await runCreate({
        data: {
          title: draftTitle().trim() || suggestTitleFromUrl(draftUrl().trim()),
          url: draftUrl().trim(),
          description: draftDescription().trim(),
          category: draftCategory(),
          pinned: false,
        },
      });
      return null;
    },
    () => {
      setDraftTitle("");
      setDraftUrl("");
      setDraftDescription("");
      setQuery("");
      setComposeOpen(false);
      props.onRefreshResources();
      showToast("Saved to Team Hub");
    },
    "Could not save link.",
  );

  const pastedUrl = createMemo(() => {
    const trimmed = query().trim();
    return URL_RE.test(trimmed) ? trimmed : null;
  });

  const filtered = createMemo(() => {
    const q = query().trim().toLowerCase();
    const cat = filter();
    return props.resources.filter((item) => {
      if (cat !== "all" && item.category !== cat) return false;
      if (!q || URL_RE.test(q)) return true;
      return (
        item.title.toLowerCase().includes(q) ||
        item.description.toLowerCase().includes(q) ||
        item.url.toLowerCase().includes(q)
      );
    });
  });

  const safeActiveIndex = createMemo(() => {
    const len = filtered().length;
    if (len === 0) return -1;
    return Math.min(Math.max(activeIndex(), 0), len - 1);
  });

  const copyLink = async (url: string) => {
    try {
      await navigator.clipboard.writeText(url);
      showToast("Link copied");
    } catch {
      showToast("Could not copy link");
    }
  };

  const openInlineCompose = (seedUrl?: string) => {
    if (!props.session) {
      setAuthOpen(true);
      return;
    }
    if (seedUrl) {
      setDraftUrl(seedUrl);
      setDraftTitle(suggestTitleFromUrl(seedUrl));
    }
    setComposeOpen(true);
  };

  onSettled(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (authOpen() || composeOpen()) return;
      const target = e.target as HTMLElement | null;
      const inField = target?.tagName === "INPUT" || target?.tagName === "TEXTAREA";
      if (e.key === "/" && !inField && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault();
        searchEl?.focus();
        return;
      }
      const list = filtered();
      if (!list.length) return;
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setActiveIndex((i) => (i + 1) % list.length);
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        setActiveIndex((i) => (i - 1 + list.length) % list.length);
      } else if (e.key === "Enter" && !pastedUrl()) {
        const current = list[safeActiveIndex()];
        if (current && (inField || target === document.body)) {
          e.preventDefault();
          window.open(current.url, "_blank", "noopener,noreferrer");
        }
      } else if (e.key === "c" && !inField && !e.metaKey && !e.ctrlKey) {
        const current = list[safeActiveIndex()];
        if (current) {
          e.preventDefault();
          void copyLink(current.url);
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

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
      showToast("Removed");
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : "Could not remove resource.");
    } finally {
      setBusyID(null);
    }
  };

  return (
    <div class="hub-canvas min-h-screen text-stone-950">
      <header class="mx-auto flex max-w-2xl items-center justify-between gap-4 px-5 pt-7 pb-3">
        <div class="flex items-center gap-2.5">
          <span
            class="inline-flex size-7 items-center justify-center rounded-lg bg-stone-950 text-white"
            aria-hidden="true"
          >
            <svg viewBox="0 0 16 16" fill="none" class="size-3.5" aria-hidden="true">
              <circle cx="5" cy="5" r="2.2" fill="currentColor" />
              <circle cx="11" cy="5" r="2.2" fill="currentColor" opacity="0.38" />
              <circle cx="5" cy="11" r="2.2" fill="currentColor" opacity="0.38" />
              <circle cx="11" cy="11" r="2.2" fill="currentColor" />
            </svg>
          </span>
          <span class="text-[14.5px] font-semibold tracking-[-0.025em] text-stone-950">
            Team Hub
          </span>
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
                class="inline-flex h-8 cursor-pointer items-center justify-center rounded-full bg-stone-950 px-3.5 text-xs font-medium text-white transition-colors hover:bg-stone-800"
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
                  class="inline-flex h-8 cursor-pointer items-center justify-center rounded-full bg-stone-950 px-3.5 text-xs font-medium text-white transition-colors hover:bg-stone-800"
                  onClick={() => openInlineCompose(pastedUrl() ?? undefined)}
                >
                  Add resource
                </button>
                <span class="hidden pl-1 text-xs text-stone-500 sm:inline">{user().name}</span>
                <button
                  type="button"
                  disabled={signOut.pending()}
                  class="inline-flex h-8 cursor-pointer items-center justify-center rounded-full px-3 text-xs font-medium text-stone-600 transition-colors hover:bg-stone-900/[0.06] hover:text-stone-950 disabled:opacity-60"
                  onClick={() => void signOut.submit()}
                >
                  {signOut.pending() ? "Signing out…" : "Sign out"}
                </button>
              </>
            )}
          </Show>
        </div>
      </header>

      <main class="mx-auto max-w-2xl px-5 pt-10 pb-20">
        <div>
          <h1 class="text-[32px] leading-[1.12] font-semibold tracking-[-0.035em] text-stone-950 sm:text-[36px]">
            Team Hub
          </h1>
          <p class="mt-2 text-[15px] leading-relaxed text-stone-500">
            Search your team&apos;s links, or paste any URL to save it.
          </p>
        </div>

        {/* Unified Raycast-style Omnibar: Search OR Paste-URL-to-Save */}
        <div class="relative mt-7">
          <label class="sr-only" for="team-hub-omnibar">
            Search links or paste a URL
          </label>
          <svg
            viewBox="0 0 20 20"
            fill="none"
            class="pointer-events-none absolute top-1/2 left-4 size-[17px] -translate-y-1/2 text-stone-400"
            aria-hidden="true"
          >
            <circle cx="9" cy="9" r="5.75" stroke="currentColor" stroke-width="1.6" />
            <path
              d="m13.5 13.5 3.25 3.25"
              stroke="currentColor"
              stroke-width="1.6"
              stroke-linecap="round"
            />
          </svg>
          <input
            ref={searchEl}
            id="team-hub-omnibar"
            type="search"
            value={query()}
            onInput={(e) => {
              setQuery(e.currentTarget.value);
              setActiveIndex(0);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && pastedUrl()) {
                e.preventDefault();
                openInlineCompose(pastedUrl() ?? undefined);
              }
            }}
            placeholder="Search links, or paste https://… to add"
            class="h-12 w-full rounded-full bg-white pr-28 pl-11 text-[14.5px] text-stone-950 shadow-[0_8px_30px_-12px_rgba(24,24,27,0.16)] ring-1 ring-stone-900/[0.08] outline-none transition placeholder:text-stone-400 focus:ring-2 focus:ring-stone-950/20"
          />

          <Show
            when={pastedUrl()}
            fallback={
              <Show
                when={query().trim()}
                fallback={
                  <kbd class="pointer-events-none absolute top-1/2 right-4 hidden -translate-y-1/2 rounded-md bg-stone-100 px-1.5 py-0.5 font-mono text-[11px] font-medium text-stone-400 sm:inline-block">
                    /
                  </kbd>
                }
              >
                <button
                  type="button"
                  aria-label="Clear search"
                  class="absolute top-1/2 right-3 inline-flex size-7 -translate-y-1/2 cursor-pointer items-center justify-center rounded-full text-stone-400 transition-colors hover:bg-stone-100 hover:text-stone-800"
                  onClick={() => setQuery("")}
                >
                  ×
                </button>
              </Show>
            }
          >
            {(url) => (
              <button
                type="button"
                class="absolute top-1/2 right-2 inline-flex h-8 -translate-y-1/2 cursor-pointer items-center rounded-full bg-stone-950 px-3 text-xs font-medium text-white transition-colors hover:bg-stone-800"
                onClick={() => openInlineCompose(url())}
              >
                {props.session ? "Save link ↵" : "Sign in to save"}
              </button>
            )}
          </Show>
        </div>

        {/* Inline Quick-Add Drawer (zero modal bloat) */}
        <Show when={composeOpen() && props.session}>
          <form
            class="mt-3 grid gap-3 rounded-2xl bg-white p-4 shadow-[0_12px_36px_-14px_rgba(24,24,27,0.14)] ring-1 ring-stone-900/[0.08]"
            aria-busy={saveDraft.pending() ? "true" : "false"}
            onSubmit={(e) => {
              e.preventDefault();
              void saveDraft.submit();
            }}
          >
            <div class="grid gap-2.5 sm:grid-cols-2">
              <input
                aria-label="Title"
                required
                minlength={2}
                maxlength={100}
                value={draftTitle()}
                onInput={(e) => setDraftTitle(e.currentTarget.value)}
                placeholder="Title (e.g. Design System)"
                class="h-9 rounded-lg bg-stone-50 px-3 text-sm text-stone-950 ring-1 ring-stone-200/90 outline-none focus:bg-white focus:ring-2 focus:ring-stone-900/20"
              />
              <input
                aria-label="URL"
                type="url"
                required
                value={draftUrl()}
                onInput={(e) => {
                  const v = e.currentTarget.value;
                  setDraftUrl(v);
                  if (!draftTitle().trim() && URL_RE.test(v.trim())) {
                    setDraftTitle(suggestTitleFromUrl(v.trim()));
                  }
                }}
                placeholder="https://…"
                class="h-9 rounded-lg bg-stone-50 px-3 text-sm text-stone-950 ring-1 ring-stone-200/90 outline-none focus:bg-white focus:ring-2 focus:ring-stone-900/20"
              />
            </div>

            <input
              aria-label="Description"
              maxlength={240}
              value={draftDescription()}
              onInput={(e) => setDraftDescription(e.currentTarget.value)}
              placeholder="Short note (optional)"
              class="h-9 rounded-lg bg-stone-50 px-3 text-sm text-stone-950 ring-1 ring-stone-200/90 outline-none focus:bg-white focus:ring-2 focus:ring-stone-900/20"
            />

            <Show when={saveDraft.error()}>
              <p role="alert" class="m-0 text-xs text-rose-600">
                {saveDraft.error()}
              </p>
            </Show>

            <div class="flex flex-wrap items-center justify-between gap-2 pt-0.5">
              <ToggleGroup
                aria-label="Resource category"
                deselectable={false}
                value={[draftCategory()]}
                onValueChange={([next]) => {
                  if (next && (RESOURCE_CATEGORIES as readonly string[]).includes(next)) {
                    setDraftCategory(next as ResourceCategory);
                  }
                }}
                class="inline-flex flex-wrap gap-1"
              >
                <For each={RESOURCE_CATEGORIES} keyed={(c) => c}>
                  {(cat) => (
                    <Toggle
                      value={cat()}
                      class="cursor-pointer rounded-full px-2.5 py-1 text-xs font-medium capitalize text-stone-500 transition-colors hover:text-stone-900 aria-pressed:bg-stone-900 aria-pressed:text-white"
                    >
                      {cat()}
                    </Toggle>
                  )}
                </For>
              </ToggleGroup>

              <div class="flex items-center gap-1.5">
                <button
                  type="button"
                  class="inline-flex h-8 cursor-pointer items-center rounded-full px-3 text-xs font-medium text-stone-500 transition-colors hover:bg-stone-100 hover:text-stone-900"
                  onClick={() => setComposeOpen(false)}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={saveDraft.pending()}
                  class="inline-flex h-8 cursor-pointer items-center rounded-full bg-stone-950 px-3.5 text-xs font-medium text-white transition-colors hover:bg-stone-800 disabled:opacity-60"
                >
                  {saveDraft.pending() ? "Saving…" : "Save"}
                </button>
              </div>
            </div>
          </form>
        </Show>

        {/* Flat Category Filter Bar directly on the canvas */}
        <div class="mt-8 flex flex-wrap items-center justify-between gap-3 border-b border-stone-200/75 pb-2.5">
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
                setActiveIndex(0);
              }
            }}
            class="inline-flex flex-wrap items-center gap-1"
          >
            <For each={FILTER_OPTIONS} keyed={(opt) => opt.value}>
              {(opt) => (
                <Toggle
                  value={opt().value}
                  class="cursor-pointer rounded-full px-2.5 py-1 text-xs font-medium text-stone-500 transition-colors hover:text-stone-950 aria-pressed:bg-stone-950 aria-pressed:text-white"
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
          <p role="alert" class="mt-4 text-sm text-rose-600">
            {actionError() || signOut.error()}
          </p>
        </Show>

        {/* Borderless Editorial Link List directly on the open canvas — ZERO cards-in-cards */}
        <Show
          when={filtered().length > 0}
          fallback={
            <div class="py-14 text-center">
              <p class="text-sm font-medium text-stone-700">No links match your search</p>
              <button
                type="button"
                class="mt-3 inline-flex h-8 cursor-pointer items-center rounded-full bg-stone-900/[0.06] px-3.5 text-xs font-medium text-stone-700 transition-colors hover:bg-stone-900/[0.1]"
                onClick={() => {
                  setQuery("");
                  setFilter("all");
                }}
              >
                Clear filters
              </button>
            </div>
          }
        >
          <ul class="m-0 mt-2 list-none divide-y divide-stone-200/55 p-0" aria-label="Team links">
            <For each={filtered()} keyed={(item) => item.id}>
              {(item, idx) => (
                <ResourceRow
                  resource={item()}
                  active={idx() === safeActiveIndex()}
                  canEdit={Boolean(props.session)}
                  busy={busyID() === item().id}
                  onHighlight={() => setActiveIndex(idx())}
                  onCopy={(url) => void copyLink(url)}
                  onTogglePin={(id) => void handleTogglePin(id)}
                  onDelete={(id) => void handleDelete(id)}
                />
              )}
            </For>
          </ul>
        </Show>

        <footer class="mt-10 hidden items-center justify-between border-t border-stone-200/60 pt-4 text-[11.5px] text-stone-400 sm:flex">
          <span>
            <kbd class="font-mono text-stone-500">↑↓</kbd> navigate ·{" "}
            <kbd class="font-mono text-stone-500">↵</kbd> open ·{" "}
            <kbd class="font-mono text-stone-500">c</kbd> copy ·{" "}
            <kbd class="font-mono text-stone-500">/</kbd> search
          </span>
          <span class="font-mono text-[11px]">Solid 2 · TanStack Start · PostgreSQL</span>
        </footer>
      </main>

      <Show when={toastText()}>
        {(msg) => (
          <div
            role="status"
            class="fixed bottom-6 left-1/2 z-40 -translate-x-1/2 rounded-full bg-stone-950 px-3.5 py-1.5 text-xs font-medium text-white shadow-lg"
          >
            {msg()}
          </div>
        )}
      </Show>

      <AuthDialog
        open={authOpen()}
        onOpenChange={setAuthOpen}
        onAuthenticated={() => props.onRefreshSession()}
      />
    </div>
  );
}
