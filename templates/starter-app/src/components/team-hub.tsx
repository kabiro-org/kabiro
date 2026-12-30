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
    const base = (seg ?? u.hostname.replace(/^www\./, "").split(".")[0] ?? "Link")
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
      showToast("Saved");
    },
    "Could not save link.",
  );

  const pastedUrl = createMemo(() => {
    if (!props.session) return null;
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
      showToast("Copied");
    } catch {
      showToast("Could not copy");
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
    <div class="min-h-screen bg-white text-zinc-950">
      <header class="mx-auto flex max-w-2xl items-center justify-between gap-4 px-6 pt-8 pb-4">
        <div class="flex items-center gap-2.5">
          <span
            class="inline-grid size-6 place-items-center rounded-md bg-zinc-950 text-[11px] font-semibold text-white"
            aria-hidden="true"
          >
            T
          </span>
          <h1 class="m-0 text-[14px] font-semibold tracking-[-0.02em] text-zinc-950">Team Hub</h1>
          <span
            title="PostgreSQL & Better Auth connected"
            class="size-1.5 rounded-full bg-emerald-500"
            aria-hidden="true"
          />
        </div>

        <div class="flex items-center gap-2">
          <Show
            when={props.session}
            fallback={
              <button
                type="button"
                class="inline-flex h-8 cursor-pointer items-center justify-center rounded-full border border-zinc-200 bg-white px-3.5 text-xs font-medium text-zinc-900 transition-colors hover:bg-zinc-100"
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
                  class="inline-flex h-8 cursor-pointer items-center justify-center rounded-full bg-zinc-950 px-3.5 text-xs font-medium text-white transition-colors hover:bg-zinc-800"
                  onClick={() => openInlineCompose(pastedUrl() ?? undefined)}
                >
                  Add resource
                </button>
                <span class="hidden pl-1 text-xs text-zinc-500 sm:inline">{user().name}</span>
                <button
                  type="button"
                  disabled={signOut.pending()}
                  class="inline-flex h-8 cursor-pointer items-center justify-center rounded-full px-3 text-xs font-medium text-zinc-600 transition-colors hover:bg-zinc-100 hover:text-zinc-950 disabled:opacity-60"
                  onClick={() => void signOut.submit()}
                >
                  {signOut.pending() ? "Signing out…" : "Sign out"}
                </button>
              </>
            )}
          </Show>
        </div>
      </header>

      <main class="mx-auto max-w-2xl px-6 pt-10 pb-20">
        {/* Monochrome Hairline Omnibar: Search OR Paste URL to save */}
        <div class="relative">
          <label class="sr-only" for="team-hub-omnibar">
            Search links or paste a URL
          </label>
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
            placeholder={
              props.session ? "Search links, or paste https://… to save" : "Search team links…"
            }
            class="h-11 w-full border-0 border-b border-zinc-200 bg-transparent pr-28 text-[15px] text-zinc-950 outline-none transition-colors placeholder:text-zinc-400 focus:border-zinc-950"
          />

          <Show
            when={pastedUrl()}
            fallback={
              <Show
                when={query().trim()}
                fallback={
                  <kbd class="pointer-events-none absolute top-1/2 right-0 hidden -translate-y-1/2 rounded border border-zinc-200 px-1.5 py-0.5 font-mono text-[11px] text-zinc-400 sm:inline-block">
                    /
                  </kbd>
                }
              >
                <button
                  type="button"
                  aria-label="Clear search"
                  class="absolute top-1/2 right-0 inline-flex size-6 -translate-y-1/2 cursor-pointer items-center justify-center rounded-full text-zinc-400 transition-colors hover:bg-zinc-100 hover:text-zinc-900"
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
                class="absolute top-1/2 right-0 inline-flex h-7 -translate-y-1/2 cursor-pointer items-center rounded-full bg-zinc-950 px-3 text-xs font-medium text-white transition-colors hover:bg-zinc-800"
                onClick={() => openInlineCompose(url())}
              >
                Save ↵
              </button>
            )}
          </Show>
        </div>

        {/* Inline Quick-Add (zero modal bloat) */}
        <Show when={composeOpen() && props.session}>
          <form
            class="mt-4 grid gap-2.5 border-b border-zinc-200 pb-4"
            aria-busy={saveDraft.pending() ? "true" : "false"}
            onSubmit={(e) => {
              e.preventDefault();
              void saveDraft.submit();
            }}
          >
            <div class="grid gap-2 sm:grid-cols-2">
              <input
                aria-label="Title"
                required
                minlength={2}
                maxlength={100}
                value={draftTitle()}
                onInput={(e) => setDraftTitle(e.currentTarget.value)}
                placeholder="Title"
                class="h-9 rounded-lg border border-zinc-200 bg-zinc-50 px-3 text-sm text-zinc-950 outline-none focus:border-zinc-950 focus:bg-white"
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
                class="h-9 rounded-lg border border-zinc-200 bg-zinc-50 px-3 text-sm text-zinc-950 outline-none focus:border-zinc-950 focus:bg-white"
              />
            </div>

            <input
              aria-label="Description"
              maxlength={240}
              value={draftDescription()}
              onInput={(e) => setDraftDescription(e.currentTarget.value)}
              placeholder="Short note (optional)"
              class="h-9 rounded-lg border border-zinc-200 bg-zinc-50 px-3 text-sm text-zinc-950 outline-none focus:border-zinc-950 focus:bg-white"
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
                class="inline-flex flex-wrap gap-3"
              >
                <For each={RESOURCE_CATEGORIES} keyed={(c) => c}>
                  {(cat) => (
                    <Toggle
                      value={cat()}
                      class="cursor-pointer border-b-2 border-transparent pb-0.5 text-xs font-medium capitalize text-zinc-400 transition-colors hover:text-zinc-900 aria-pressed:border-zinc-950 aria-pressed:text-zinc-950"
                    >
                      {cat()}
                    </Toggle>
                  )}
                </For>
              </ToggleGroup>

              <div class="flex items-center gap-1.5">
                <button
                  type="button"
                  class="inline-flex h-7 cursor-pointer items-center rounded-full px-3 text-xs font-medium text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-zinc-950"
                  onClick={() => setComposeOpen(false)}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={saveDraft.pending()}
                  class="inline-flex h-7 cursor-pointer items-center rounded-full bg-zinc-950 px-3.5 text-xs font-medium text-white transition-colors hover:bg-zinc-800 disabled:opacity-60"
                >
                  {saveDraft.pending() ? "Saving…" : "Save"}
                </button>
              </div>
            </div>
          </form>
        </Show>

        {/* Monochrome Underline Tabs */}
        <div class="mt-6 flex items-center justify-between gap-3">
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
            class="inline-flex flex-wrap items-center gap-4"
          >
            <For each={FILTER_OPTIONS} keyed={(opt) => opt.value}>
              {(opt) => (
                <Toggle
                  value={opt().value}
                  class="cursor-pointer border-b-[1.5px] border-transparent pb-1 text-xs font-medium text-zinc-500 transition-colors hover:text-zinc-950 aria-pressed:border-zinc-950 aria-pressed:text-zinc-950"
                >
                  {opt().label}
                </Toggle>
              )}
            </For>
          </ToggleGroup>

          <span class="font-mono text-[11px] text-zinc-400 tabular-nums">{filtered().length}</span>
        </div>

        <Show when={actionError() || signOut.error()}>
          <p role="alert" class="mt-4 text-sm text-rose-600">
            {actionError() || signOut.error()}
          </p>
        </Show>

        {/* Pure Monochrome Link List — ZERO cards, ZERO rainbow icons */}
        <Show
          when={filtered().length > 0}
          fallback={
            <div class="py-16 text-center">
              <p class="text-sm text-zinc-500">No links match your search.</p>
              <button
                type="button"
                class="mt-3 inline-flex h-8 cursor-pointer items-center rounded-full border border-zinc-200 px-3.5 text-xs font-medium text-zinc-800 transition-colors hover:bg-zinc-100"
                onClick={() => {
                  setQuery("");
                  setFilter("all");
                }}
              >
                Reset
              </button>
            </div>
          }
        >
          <ul class="m-0 mt-3 list-none p-0" aria-label="Team links">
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

        <footer class="mt-12 hidden items-center justify-between border-t border-zinc-100 pt-4 text-[11.5px] text-zinc-400 sm:flex">
          <span>
            <kbd class="font-mono text-zinc-500">↑↓</kbd> navigate ·{" "}
            <kbd class="font-mono text-zinc-500">↵</kbd> open ·{" "}
            <kbd class="font-mono text-zinc-500">c</kbd> copy ·{" "}
            <kbd class="font-mono text-zinc-500">/</kbd> search
          </span>
          <span class="font-mono text-[11px]">Solid 2 · TanStack Start · PostgreSQL</span>
        </footer>
      </main>

      <Show when={toastText()}>
        {(msg) => (
          <div
            role="status"
            class="fixed bottom-6 left-1/2 z-40 -translate-x-1/2 rounded-full bg-zinc-950 px-3.5 py-1.5 text-xs font-medium text-white shadow-lg"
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
