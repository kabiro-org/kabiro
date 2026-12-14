import { createMemo, createSignal, For, onSettled, Show } from "solid-js";
import { t } from "../../app/i18n/client";
import { createChangeEffect } from "../../app/realtime/reads";
import { Icon } from "../../app/ui/icon";

type Highlighter = (text: string, language: string) => string | undefined;

let cachedHighlighter: Highlighter | undefined;
let highlighterPromise: Promise<Highlighter> | undefined;

function loadHighlighter(): Promise<Highlighter> {
  if (cachedHighlighter) return Promise.resolve(cachedHighlighter);
  if (!highlighterPromise) {
    highlighterPromise = import("../../planning/editor/client")
      .then((mod) => {
        cachedHighlighter = mod.highlightedCode;
        return mod.highlightedCode;
      })
      .catch((cause) => {
        highlighterPromise = undefined;
        throw cause;
      });
  }
  return highlighterPromise;
}

function escapeHtml(raw: string): string {
  return raw.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export function CodeSnippetBlock(props: {
  code: string;
  filePath?: string | undefined;
  startLine?: number | undefined;
  highlightStartLine?: number | undefined;
  highlightEndLine?: number | undefined;
  language?: string | undefined;
  onOpenIDE?: (() => void) | undefined;
}) {
  const [copied, setCopied] = createSignal(false);
  const [highlighterReady, setHighlighterReady] = createSignal(Boolean(cachedHighlighter));
  let scrollContainer: HTMLDivElement | undefined;
  let copyTimer: ReturnType<typeof setTimeout> | undefined;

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
      if (copyTimer) clearTimeout(copyTimer);
    };
  });

  const lines = createMemo(() => props.code.replace(/\n$/, "").split("\n"));
  const highlightedLines = createMemo(() => {
    const highlight = highlighterReady() ? cachedHighlighter : undefined;
    const lang = props.language ?? "typescript";
    return lines().map((line) => highlight?.(line, lang) ?? escapeHtml(line));
  });

  const baseLine = () => props.startLine ?? 1;

  createChangeEffect(
    () => props.highlightStartLine,
    (targetLine) => {
      if (!targetLine || !scrollContainer) return;
      queueMicrotask(() => {
        const el = scrollContainer?.querySelector<HTMLElement>(`[data-line="${targetLine}"]`);
        el?.scrollIntoView({ block: "center", behavior: "smooth" });
      });
    },
  );

  async function copyCode() {
    try {
      await navigator.clipboard.writeText(props.code);
      setCopied(true);
      if (copyTimer) clearTimeout(copyTimer);
      copyTimer = setTimeout(() => setCopied(false), 1800);
    } catch {
      /* Clipboard unavailable in non-secure context. */
    }
  }

  return (
    <div class="code-viewer flex min-h-0 min-w-0 max-w-full flex-1 flex-col overflow-hidden rounded-[8px] border border-line-subtle bg-[color-mix(in_srgb,var(--material-panel)_55%,transparent)]">
      <div class="flex items-center justify-between gap-2 border-b border-line-subtle px-3.5 py-2">
        <span class="truncate font-mono text-[11px] font-medium text-ink-muted">
          {props.filePath ?? props.language ?? "typescript"}
        </span>
        <div class="flex flex-none items-center gap-1">
          <button
            type="button"
            class="inline-flex cursor-pointer items-center gap-1 rounded-xs border-0 bg-transparent px-2 py-1 text-[11px] font-medium text-ink-muted transition-colors hover:bg-code hover:text-ink"
            onClick={() => void copyCode()}
          >
            {copied() ? `${t("common.copied")} ✓` : t("common.copy")}
          </button>
          <Show when={props.onOpenIDE}>
            <button
              type="button"
              class="inline-flex cursor-pointer items-center gap-1 rounded-xs border-0 bg-transparent px-2 py-1 text-[11px] font-medium text-river-deep transition-colors hover:bg-code [&_svg]:size-3.5"
              onClick={() => props.onOpenIDE?.()}
            >
              <Icon name="ide" />
              <span>{t("desktop.agentsCodeOpenIde")}</span>
            </button>
          </Show>
        </div>
      </div>

      <div
        ref={scrollContainer}
        class="max-h-72 min-h-0 flex-1 overflow-auto py-2.5 font-mono text-[12px] leading-[1.6]"
      >
        <For each={highlightedLines()}>
          {(html, index) => {
            const lineNum = () => baseLine() + index();
            const isHighlighted = () =>
              props.highlightStartLine !== undefined &&
              lineNum() >= props.highlightStartLine &&
              lineNum() <= (props.highlightEndLine ?? props.highlightStartLine);
            return (
              <div
                data-line={lineNum()}
                data-highlighted={isHighlighted() ? "true" : "false"}
                class="grid grid-cols-[44px_minmax(0,1fr)] border-l-2 border-transparent px-2 hover:bg-[color-mix(in_srgb,var(--color-ink)_3%,transparent)] data-[highlighted=true]:border-river-deep data-[highlighted=true]:bg-accent/55"
              >
                <span
                  data-highlighted={isHighlighted() ? "true" : "false"}
                  class="select-none pr-3 text-right text-[11px] text-ink-faint data-[highlighted=true]:font-semibold data-[highlighted=true]:text-river-deep"
                >
                  {lineNum()}
                </span>
                <code
                  class="hljs bg-transparent! p-0! text-[12px] leading-[1.6] whitespace-pre"
                  innerHTML={html || "&nbsp;"}
                />
              </div>
            );
          }}
        </For>
      </div>
    </div>
  );
}
