import { createSignal, For, onCleanup, Show, untrack } from "solid-js";
import { t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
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
  const [text, setText] = createSignal(untrack(() => props.query));
  const [status, setStatus] = createSignal<"idle" | "searching" | "failed">("idle");
  let timer: ReturnType<typeof setTimeout> | undefined;
  let seq = 0;
  onCleanup(() => clearTimeout(timer));

  function search(query: string) {
    const cur = ++seq;
    const pending = props.onSearch(query);
    if (!query.trim()) return setStatus("idle");
    setStatus("searching");
    void pending.then(
      (res) =>
        cur === seq && res !== "superseded" && setStatus(res === "failed" ? "failed" : "idle"),
      () => cur === seq && setStatus("failed"),
    );
  }
  const results = () => props.results.filter((r) => props.canDevelop || r.kind === "page");

  return (
    <Dialog open={true} onOpenChange={(next) => !next && props.onClose()}>
      <DialogBackdrop class="wiki-search-backdrop bg-panel" />
      <DialogContent
        class="wiki-search-dialog mx-auto mt-[var(--palette-top-offset)] mb-auto flex max-h-[min(480px,calc(100dvh-120px))] w-[min(calc(100vw-1.5rem),36rem)] flex-col overflow-hidden p-0"
        initialFocus='input[type="search"]'
      >
        <DialogTitle class="sr-only">{t("knowledge.wikiSearch")}</DialogTitle>
        <form
          class="knowledge-search flex items-center gap-2.5 border-b border-line-subtle px-3.5 py-2.5 [&_svg]:size-4 [&_svg]:flex-none [&_svg]:text-ink-muted"
          onSubmit={(e) => {
            e.preventDefault();
            clearTimeout(timer);
            search(text());
          }}
        >
          <Icon name="search" />
          <Input
            type="search"
            class="h-6 min-h-0 min-w-0 flex-1 border-0 bg-transparent p-0 text-sm text-ink shadow-none outline-none placeholder:text-ink-faint pointer-coarse:min-h-[var(--touch-target)]"
            aria-label={t("knowledge.wikiSearch")}
            placeholder={t(
              props.canDevelop ? "knowledge.wikiSearchAndCodeDocs" : "knowledge.wikiSearch",
            )}
            value={text()}
            onValueChange={(q) => {
              setText(q);
              clearTimeout(timer);
              if (!q.trim()) search(q);
              else {
                setStatus("searching");
                timer = setTimeout(() => search(q), 180);
              }
            }}
          />
          <DialogClose
            class="inline-grid size-[var(--window-control-size)] min-h-0 flex-none cursor-pointer place-items-center rounded-full border-0 bg-transparent p-0 text-ink-muted transition-colors hover:bg-row-hover hover:text-ink pointer-coarse:size-[var(--touch-target)] [&_svg]:size-[var(--window-control-icon-size)]"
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
                <Button variant="quiet" size="md" onClick={() => search(text())}>
                  {t("knowledge.wikiTryAgain")}
                </Button>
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
                  class="wiki-search-result flex w-full gap-2 rounded-xs px-3 py-2 text-left hover:bg-accent"
                  onClick={() => props.onSelect(result())}
                >
                  <Icon name={result().kind === "page" ? "knowledge" : "code"} />
                  <span class="min-w-0">
                    <strong class="text-sm font-medium">{result().title}</strong>
                    <small class="mt-1 block text-xs text-ink-muted">
                      {result().kind === "document"
                        ? t("knowledge.wikiCodeDocsPath", { path: result().path })
                        : t("common.wiki")}
                    </small>
                    <p class="mt-1 mb-0 text-xs text-ink-muted">{result().snippet}</p>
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
