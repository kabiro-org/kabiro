import { createSignal, For, onCleanup, Show } from "solid-js";
import { t } from "../../app/i18n/client";
import {
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogTitle,
} from "../../app/ui/dialog";
import { Icon } from "../../app/ui/icon";
import { Input } from "../../app/ui/input";
import type { KnowledgeSearchResult } from "./contracts";

export function WikiSearch(props: {
  query: string;
  results: KnowledgeSearchResult[];
  canDevelop: boolean;
  onSearch(query: string): Promise<"found" | "failed" | "superseded">;
  onSelect(result: KnowledgeSearchResult): void;
  onClose(): void;
}) {
  let lastDispatchedQuery: string | undefined;
  // Only sync external resets (not echoes of our own debounced search) so active typing isn't clobbered.
  const [text, setText] = createSignal<string>((prev) => {
    const query = props.query;
    if (prev === undefined || query !== lastDispatchedQuery) {
      lastDispatchedQuery = query;
      return query;
    }
    return prev;
  });
  const [status, setStatus] = createSignal<"idle" | "searching" | "failed">("idle");
  let timer: ReturnType<typeof setTimeout> | undefined;
  let sequence = 0;
  function search(query: string) {
    const current = ++sequence;
    const pending = props.onSearch(query);
    if (!query.trim()) {
      setStatus("idle");
      return;
    }
    setStatus("searching");
    void pending.then(
      (outcome) => {
        if (current === sequence && outcome !== "superseded")
          setStatus(outcome === "failed" ? "failed" : "idle");
      },
      () => {
        if (current === sequence) setStatus("failed");
      },
    );
  }
  onCleanup(() => clearTimeout(timer));
  const results = () =>
    props.results.filter((result) => props.canDevelop || result.kind === "page");
  const dispatchSearch = (query: string) => {
    lastDispatchedQuery = query;
    search(query);
  };
  return (
    <Dialog
      open={true}
      onOpenChange={(next) => {
        if (!next) props.onClose();
      }}
    >
      <DialogBackdrop class="wiki-search-backdrop bg-panel" />
      <DialogContent
        class="wiki-search-dialog glass-document-popover mx-auto mt-6 mb-auto flex max-h-[calc(100dvh-3rem)] w-[min(calc(100vw-1.5rem),36rem)] flex-col rounded-sm p-0 [&_svg]:size-5! [&_svg]:flex-none"
        initialFocus='input[type="search"]'
        onKeyDown={(event) => {
          if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
          const items = Array.from(
            event.currentTarget.querySelectorAll<HTMLButtonElement>(".wiki-search-result"),
          );
          if (!items.length) return;
          const active = document.activeElement;
          const currentIdx = items.indexOf(active as HTMLButtonElement);
          if (event.key === "ArrowDown") {
            event.preventDefault();
            items[currentIdx < 0 ? 0 : Math.min(currentIdx + 1, items.length - 1)]?.focus();
          } else if (event.key === "ArrowUp") {
            if (currentIdx <= 0) {
              event.preventDefault();
              event.currentTarget.querySelector<HTMLInputElement>('input[type="search"]')?.focus();
            } else {
              event.preventDefault();
              items[currentIdx - 1]?.focus();
            }
          }
        }}
      >
        <DialogTitle class="sr-only">{t("knowledge.wikiSearch")}</DialogTitle>
        <form
          class="knowledge-search flex items-center gap-2 border-b border-line-subtle px-3 py-2"
          onSubmit={(event) => {
            event.preventDefault();
            clearTimeout(timer);
            dispatchSearch(text());
          }}
        >
          <Icon name="search" />
          <Input
            type="search"
            class="h-8 min-w-0 flex-1 rounded-sm border-0 bg-transparent px-3 py-0 text-sm text-ink shadow-none"
            aria-label={t("knowledge.wikiSearch")}
            placeholder={
              props.canDevelop ? t("knowledge.wikiSearchAndCodeDocs") : t("knowledge.wikiSearch")
            }
            value={text()}
            onValueChange={(query) => {
              setText(query);
              clearTimeout(timer);
              if (!query.trim()) dispatchSearch(query);
              else {
                setStatus("searching");
                timer = setTimeout(() => dispatchSearch(query), 180);
              }
            }}
          />
          <DialogClose
            class="icon-button pointer-coarse:min-h-11 pointer-coarse:min-w-11"
            aria-label={t("knowledge.wikiCloseSearch")}
            title={t("knowledge.wikiCloseSearch")}
          >
            <Icon name="close" />
          </DialogClose>
        </form>
        <div
          class="wiki-search-results overflow-auto p-1.5 [&>p]:m-0 [&>p]:p-2 [&>p]:text-sm [&>p]:text-ink-muted"
          aria-busy={status() === "searching" ? "true" : "false"}
        >
          <Show when={text().trim()} fallback={<p>{t("knowledge.wikiSearchHint")}</p>}>
            <Show when={status() === "failed"}>
              <p role="alert">
                {t("knowledge.wikiSearchFailed")}{" "}
                <button type="button" class="quiet-button" onClick={() => search(text())}>
                  {t("knowledge.wikiTryAgain")}
                </button>
              </p>
            </Show>
            <Show when={status() === "searching"}>
              <p role="status">{t("knowledge.wikiSearching")}</p>
            </Show>
            <For
              each={status() === "failed" ? [] : results()}
              keyed={(r) => (r.kind === "page" ? `page:${r.id}` : `doc:${r.path}`)}
              fallback={
                <Show when={status() === "idle"}>
                  <p>{t("knowledge.wikiNoMatchingPages")}</p>
                </Show>
              }
            >
              {(result) => (
                <button
                  type="button"
                  class="wiki-search-result flex w-full gap-2 rounded-xs px-3 py-2 text-left hover:bg-accent focus-visible:bg-accent"
                  onClick={() => props.onSelect(result())}
                >
                  <Icon name={result().kind === "page" ? "knowledge" : "code"} />
                  <span class="min-w-0">
                    <strong class="text-sm font-medium">{result().title}</strong>
                    <small class="mt-1 block text-xs text-ink-muted">
                      {(() => {
                        const r = result();
                        return r.kind === "document"
                          ? t("knowledge.wikiCodeDocsPath", { path: r.path })
                          : t("common.wiki");
                      })()}
                    </small>
                    <p class="mt-1 mb-0 block text-xs text-ink-muted">{result().snippet}</p>
                  </span>
                </button>
              )}
            </For>
          </Show>
        </div>
      </DialogContent>
    </Dialog>
  );
}
