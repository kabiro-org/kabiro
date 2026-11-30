import { createEffect, createSignal, For, onCleanup, Show, untrack } from "solid-js";
import { bindDialogKeyboard } from "../dialog-keyboard";
import { t } from "../i18n/client";
import { Icon } from "../icon";
import type { KnowledgeSearchResult } from "./contracts";

export function WikiSearch(props: {
  query: string;
  results: KnowledgeSearchResult[];
  canDevelop: boolean;
  onSearch(query: string): Promise<"found" | "failed" | "superseded">;
  onSelect(result: KnowledgeSearchResult): void;
  onClose(): void;
}) {
  const [text, setText] = createSignal(untrack(() => props.query));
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
  let unbind: (() => void) | undefined;
  let lastDispatchedQuery = untrack(() => props.query);
  createEffect(
    () => props.query,
    (query) => {
      // Only sync external resets (not echoes of our own debounced search) so active typing isn't clobbered.
      if (query !== lastDispatchedQuery) {
        setText(query);
        lastDispatchedQuery = query;
      }
    },
  );
  onCleanup(() => {
    clearTimeout(timer);
    unbind?.();
  });
  const results = () =>
    props.results.filter((result) => props.canDevelop || result.kind === "page");
  const dispatchSearch = (query: string) => {
    lastDispatchedQuery = query;
    search(query);
  };
  return (
    <div
      class="wiki-search-backdrop absolute inset-0 z-[var(--layer-menu)] flex items-start justify-center bg-panel px-3 py-6"
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) props.onClose();
      }}
    >
      <section
        class="wiki-search-dialog glass-document-popover flex max-h-full w-[min(100%,36rem)] flex-col rounded-sm [&_svg]:size-5! [&_svg]:flex-none"
        role="dialog"
        aria-modal="true"
        aria-label={t("knowledge.wikiSearch")}
        ref={(element) => {
          unbind = bindDialogKeyboard(element, props.onClose);
        }}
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
        <form
          class="knowledge-search flex items-center gap-2 border-b border-line-subtle px-3 py-2"
          onSubmit={(event) => {
            event.preventDefault();
            clearTimeout(timer);
            dispatchSearch(text());
          }}
        >
          <Icon name="search" />
          <input
            type="search"
            class="h-8 min-w-0 flex-1 rounded-sm border-0 bg-transparent px-3 py-0 text-sm text-ink shadow-none"
            aria-label={t("knowledge.wikiSearch")}
            placeholder={
              props.canDevelop ? t("knowledge.wikiSearchAndCodeDocs") : t("knowledge.wikiSearch")
            }
            value={text()}
            onInput={(event) => {
              const query = event.currentTarget.value;
              setText(query);
              clearTimeout(timer);
              if (!query.trim()) dispatchSearch(query);
              else {
                setStatus("searching");
                timer = setTimeout(() => dispatchSearch(query), 180);
              }
            }}
          />
          <button
            type="button"
            class="icon-button pointer-coarse:min-h-11 pointer-coarse:min-w-11"
            aria-label={t("knowledge.wikiCloseSearch")}
            title={t("knowledge.wikiCloseSearch")}
            onClick={props.onClose}
          >
            <Icon name="close" />
          </button>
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
                  onClick={() => props.onSelect(result)}
                >
                  <Icon name={result.kind === "page" ? "knowledge" : "ticket"} />
                  <span class="min-w-0">
                    <strong class="text-sm font-medium">{result.title}</strong>
                    <small class="mt-1 block text-xs text-ink-muted">
                      {result.kind === "document"
                        ? t("knowledge.wikiCodeDocsPath", { path: result.path })
                        : t("common.wiki")}
                    </small>
                    <p class="mt-1 mb-0 block text-xs text-ink-muted">{result.snippet}</p>
                  </span>
                </button>
              )}
            </For>
          </Show>
        </div>
      </section>
    </div>
  );
}
