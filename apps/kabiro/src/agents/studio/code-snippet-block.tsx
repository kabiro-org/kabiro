import { createMemo, createSignal, For, onSettled, Show } from "solid-js";
import { t } from "../../app/i18n/client";
import { createClipboardFeedback } from "../../app/ui/client";
import { Icon } from "../../app/ui/icon";

type Highlighter = (text: string, language: string) => string | undefined;

let cachedHighlighter: Highlighter | undefined;
let highlighterPromise: Promise<Highlighter> | undefined;

function loadHighlighter(): Promise<Highlighter> {
  if (cachedHighlighter) return Promise.resolve(cachedHighlighter);
  highlighterPromise ??= import("../../planning/editor/client")
    .then((mod) => {
      cachedHighlighter = mod.highlightedCode;
      return mod.highlightedCode;
    })
    .catch((cause) => {
      highlighterPromise = undefined;
      throw cause;
    });
  return highlighterPromise;
}

const escapeHtml = (raw: string) =>
  raw.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

const HEADER_BTN_CLASS =
  "inline-flex cursor-pointer items-center gap-1 rounded-xs border-0 bg-transparent px-2 py-1 text-[11px] font-medium transition-colors hover:bg-code";

export function CodeSnippetBlock(props: {
  code: string;
  filePath?: string | undefined;
  language?: string | undefined;
  onOpenIDE?: (() => void) | undefined;
}) {
  const clipboard = createClipboardFeedback(() => props.filePath ?? props.code.slice(0, 32));
  const [highlighterReady, setHighlighterReady] = createSignal(Boolean(cachedHighlighter));

  onSettled(() => {
    let cancelled = false;
    if (!cachedHighlighter) {
      void loadHighlighter()
        .then(() => {
          if (!cancelled) setHighlighterReady(true);
        })
        .catch(() => undefined);
    }
    return () => {
      cancelled = true;
    };
  });

  const highlightedLines = createMemo(() => {
    const highlight = highlighterReady() ? cachedHighlighter : undefined;
    const lang = props.language ?? "typescript";
    return props.code
      .replace(/\n$/, "")
      .split("\n")
      .map((line) => highlight?.(line, lang) ?? escapeHtml(line));
  });

  return (
    <div class="code-viewer flex min-h-0 min-w-0 max-w-full flex-1 flex-col overflow-hidden rounded-[8px] border border-line-subtle bg-[color-mix(in_srgb,var(--material-panel)_55%,transparent)]">
      <div class="flex items-center justify-between gap-2 border-b border-line-subtle px-3.5 py-2">
        <span class="truncate font-mono text-[11px] font-medium text-ink-muted">
          {props.filePath ?? props.language ?? "typescript"}
        </span>
        <div class="flex flex-none items-center gap-1">
          <button
            type="button"
            class={`${HEADER_BTN_CLASS} text-ink-muted hover:text-ink`}
            onClick={() => void clipboard.copy(props.code)}
          >
            {clipboard.state() === "success" ? `${t("common.copied")} ✓` : t("common.copy")}
          </button>
          <Show when={props.onOpenIDE}>
            <button
              type="button"
              class={`${HEADER_BTN_CLASS} text-river-deep [&_svg]:size-3.5`}
              onClick={() => props.onOpenIDE?.()}
            >
              <Icon name="ide" />
              <span>{t("desktop.agentsCodeOpenIde")}</span>
            </button>
          </Show>
        </div>
      </div>

      <div class="max-h-72 min-h-0 flex-1 overflow-auto py-2.5 font-mono text-[12px] leading-[1.6]">
        <For each={highlightedLines()}>
          {(html, index) => (
            <div
              data-line={index() + 1}
              class="grid grid-cols-[44px_minmax(0,1fr)] border-l-2 border-transparent px-2 hover:bg-[color-mix(in_srgb,var(--color-ink)_3%,transparent)]"
            >
              <span class="select-none pr-3 text-right text-[11px] text-ink-faint">
                {index() + 1}
              </span>
              <code
                class="hljs bg-transparent! p-0! text-[12px] leading-[1.6] whitespace-pre"
                innerHTML={html || "&nbsp;"}
              />
            </div>
          )}
        </For>
      </div>
    </div>
  );
}
