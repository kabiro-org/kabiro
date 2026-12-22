import { createMemo, createSignal, For, Show } from "solid-js";
import { Input } from "../../app/ui/input";
import { createChangeEffect } from "../../shared/change-effect";
import { baseName, fuzzyMatchFiles, parentDir } from "./ide-client";
import { detectLanguage } from "./ide-languages";

export function IDEQuickOpen(props: {
  open: boolean;
  files: readonly string[];
  onSelect: (path: string, beside?: boolean) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = createSignal("");
  const [activeIndex, setActiveIndex] = createSignal(0);
  let previousFocus: HTMLElement | null = null;
  let dialogEl: HTMLDivElement | undefined;

  createChangeEffect(
    () => props.open,
    (isOpen) => {
      if (isOpen) {
        previousFocus =
          document.activeElement instanceof HTMLElement ? document.activeElement : null;
        setActiveIndex(0);
        return;
      }
      if (previousFocus?.isConnected) previousFocus.focus();
      previousFocus = null;
    },
  );

  const matches = createMemo(() => fuzzyMatchFiles(props.files, query(), 30));

  const close = () => {
    setQuery("");
    setActiveIndex(0);
    props.onClose();
  };

  const pick = (path: string | undefined, beside = false) => {
    if (!path) return;
    close();
    props.onSelect(path, beside);
  };

  const trapFocus = (e: KeyboardEvent) => {
    if (e.key !== "Tab" || !dialogEl) return;
    const focusables = dialogEl.querySelectorAll<HTMLElement>(
      'input, button:not([disabled]), [tabindex]:not([tabindex="-1"])',
    );
    if (focusables.length === 0) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last?.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first?.focus();
    }
  };

  return (
    <Show when={props.open}>
      <div class="absolute inset-0 z-30 flex items-start justify-center pt-12">
        <button
          type="button"
          tabindex={-1}
          aria-label="Close quick open"
          class="absolute inset-0 cursor-default border-0 bg-black/25 p-0 backdrop-blur-[2px]"
          onClick={close}
        />
        <div
          ref={dialogEl}
          role="dialog"
          aria-modal="true"
          aria-label="Quick open file"
          onKeyDown={trapFocus}
          class="relative z-10 flex w-full max-w-lg flex-col overflow-hidden rounded-md border border-line-strong bg-document-popover shadow-xl"
        >
          <Input
            type="text"
            ref={(el: HTMLInputElement) => queueMicrotask(() => el.focus())}
            placeholder="Open file by name… (Enter to open, ⌘Enter to split)"
            aria-label="Quick open file"
            class="h-10 rounded-none border-0 border-b border-line-subtle bg-transparent px-3.5 font-mono text-xs text-ink outline-none"
            value={query()}
            onValueChange={(next) => {
              setQuery(next);
              setActiveIndex(0);
            }}
            onKeyDown={(e) => {
              const list = matches();
              if (e.key === "Escape") {
                e.preventDefault();
                close();
              } else if (e.key === "ArrowDown") {
                e.preventDefault();
                setActiveIndex((i) => (list.length > 0 ? Math.min(list.length - 1, i + 1) : 0));
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                setActiveIndex((i) => Math.max(0, i - 1));
              } else if (e.key === "Enter") {
                e.preventDefault();
                pick(list[activeIndex()], e.metaKey || e.ctrlKey);
              }
            }}
          />
          <div class="max-h-72 overflow-y-auto py-1">
            <Show
              when={matches().length > 0}
              fallback={<p class="m-0 px-3.5 py-3 text-xs text-ink-faint">No matching files.</p>}
            >
              <For each={matches()} keyed={(p) => p}>
                {(path, idx) => {
                  const lang = () => detectLanguage(path());
                  return (
                    <button
                      type="button"
                      class={[
                        "flex w-full cursor-pointer items-center gap-2 border-0 px-3.5 py-1.5 text-left font-mono text-xs",
                        idx() === activeIndex()
                          ? "bg-accent text-ink"
                          : "bg-transparent text-ink-soft hover:bg-row-hover hover:text-ink",
                      ]}
                      onMouseEnter={() => setActiveIndex(idx())}
                      onClick={(e) => pick(path(), e.metaKey || e.ctrlKey)}
                    >
                      <span
                        class={`w-4 flex-none text-center text-[10px] font-semibold ${lang().badgeClass}`}
                      >
                        {lang().badge}
                      </span>
                      <span class="flex-none font-medium text-ink">{baseName(path())}</span>
                      <span class="min-w-0 flex-1 truncate text-[11px] text-ink-faint">
                        {parentDir(path())}
                      </span>
                    </button>
                  );
                }}
              </For>
            </Show>
          </div>
        </div>
      </div>
    </Show>
  );
}
