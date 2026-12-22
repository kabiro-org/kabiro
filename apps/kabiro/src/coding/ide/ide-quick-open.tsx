import { createMemo, createSignal, For, Show } from "solid-js";
import { t } from "../../app/i18n/client";
import {
  Command,
  CommandEmpty,
  CommandInput,
  CommandItem,
  CommandList,
  Dialog,
  DialogBackdrop,
  DialogContent,
  DialogTitle,
} from "../../app/ui/dialog";
import { Icon, type IconName } from "../../app/ui/icon";
import { createChangeEffect } from "../../shared/change-effect";
import { baseName, fuzzyMatchFiles, parentDir } from "./ide-client";
import { detectLanguage } from "./ide-languages";
import type { IDESymbolItem } from "./ide-lsp";

export type IDECommandAction = {
  readonly id: string;
  readonly label: string;
  readonly category?: string | undefined;
  readonly shortcut?: string | undefined;
  readonly icon?: IconName | undefined;
  readonly run: () => void;
};

export type QuickOpenMode = "files" | "symbols" | "commands";

function parseFileQuery(raw: string): { fileQuery: string; line?: number | undefined } {
  const trimmed = raw.trim();
  const m = /^(.*):(\d+)$/.exec(trimmed);
  if (!m) return { fileQuery: trimmed };
  const ln = Number.parseInt(m[2] ?? "", 10);
  return { fileQuery: (m[1] ?? "").trim(), ...(ln > 0 ? { line: ln } : {}) };
}

export function IDEQuickOpen(props: {
  open: boolean;
  initialMode?: QuickOpenMode | undefined;
  files: readonly string[];
  recentFiles?: readonly string[] | undefined;
  activeFile?: string | undefined;
  truncated?: boolean | undefined;
  commands?: readonly IDECommandAction[] | undefined;
  loadSymbols?: (() => Promise<IDESymbolItem[]>) | undefined;
  onSelectFile: (path: string, beside?: boolean, line?: number) => void;
  onJumpSymbol?: ((line: number, column: number) => void) | undefined;
  onClose: () => void;
}) {
  const [query, setQuery] = createSignal("");
  const [symbols, setSymbols] = createSignal<IDESymbolItem[]>([]);
  const [loadingSymbols, setLoadingSymbols] = createSignal(false);
  let splitOnAction = false;
  let symbolsLoadedForOpen = false;
  let symbolReqID = 0;

  createChangeEffect(
    () => (props.open ? (props.initialMode ?? "files") : null),
    (mode) => {
      symbolReqID += 1;
      symbolsLoadedForOpen = false;
      setSymbols([]);
      setLoadingSymbols(false);
      if (!mode) return;
      setQuery(mode === "commands" ? ">" : mode === "symbols" ? "@" : "");
    },
  );

  const activeMode = createMemo<QuickOpenMode>(() => {
    const q = query();
    if (q.startsWith(">")) return "commands";
    if (q.startsWith("@")) return "symbols";
    return "files";
  });

  createChangeEffect(
    () => Boolean(props.open && activeMode() === "symbols"),
    (needsSymbols) => {
      if (!needsSymbols || symbolsLoadedForOpen || !props.loadSymbols) return;
      symbolsLoadedForOpen = true;
      const reqID = ++symbolReqID;
      setLoadingSymbols(true);
      void props
        .loadSymbols()
        .then((list) => {
          if (reqID === symbolReqID) setSymbols(list);
        })
        .catch(() => {
          if (reqID === symbolReqID) setSymbols([]);
        })
        .finally(() => {
          if (reqID === symbolReqID) setLoadingSymbols(false);
        });
    },
  );

  const parsedFile = createMemo(() => parseFileQuery(query()));

  const fileMatches = createMemo(() => {
    if (!props.open || activeMode() !== "files") return [];
    const { fileQuery, line } = parsedFile();
    if (!fileQuery && line && props.activeFile) return [props.activeFile];
    if (!fileQuery) {
      const recent = props.recentFiles ?? [];
      const seen = new Set(recent);
      const rest = props.files.filter((f) => !seen.has(f));
      return [...recent, ...rest].slice(0, 30);
    }
    return fuzzyMatchFiles(props.files, fileQuery, 30);
  });

  const symbolMatches = createMemo(() => {
    if (!props.open || activeMode() !== "symbols") return [];
    const needle = query().slice(1).trim().toLowerCase();
    const list = symbols();
    const filtered = !needle
      ? list.slice(0, 50)
      : list
          .filter((s) => `${s.name} ${s.container ?? ""} ${s.kind}`.toLowerCase().includes(needle))
          .slice(0, 50);
    return filtered.map((sym, idx) => ({
      ...sym,
      key: `${idx}:${sym.line}:${sym.column}:${sym.name}`,
    }));
  });

  const commandMatches = createMemo(() => {
    if (!props.open || activeMode() !== "commands") return [];
    const needle = query().slice(1).trim().toLowerCase();
    const list = props.commands ?? [];
    if (!needle) return list;
    return list.filter((c) => `${c.category ?? ""} ${c.label}`.toLowerCase().includes(needle));
  });

  const close = () => {
    splitOnAction = false;
    props.onClose();
  };

  const handleAction = (value: string) => {
    const beside = splitOnAction;
    splitOnAction = false;
    if (value.startsWith("cmd:")) {
      const id = value.slice(4);
      const cmd = (props.commands ?? []).find((c) => c.id === id);
      close();
      cmd?.run();
      return;
    }
    if (value.startsWith("sym:")) {
      const [, lnStr, colStr] = value.split(":");
      const ln = Number.parseInt(lnStr ?? "1", 10);
      const col = Number.parseInt(colStr ?? "1", 10);
      close();
      props.onJumpSymbol?.(ln, col);
      return;
    }
    const line = parsedFile().line;
    close();
    props.onSelectFile(value, beside, line);
  };

  return (
    <Dialog open={props.open} onOpenChange={(next) => !next && close()}>
      <DialogBackdrop class="bg-[color-mix(in_srgb,var(--color-ink)_22%,transparent)] [backdrop-filter:blur(2px)]" />
      <DialogContent
        class="mx-auto mt-[var(--palette-top-offset)] mb-auto max-h-[min(480px,calc(100dvh-120px))] w-[min(560px,calc(100vw-24px))] overflow-hidden p-0"
        initialFocus="input"
      >
        <DialogTitle class="sr-only">{t("workspace.ideQuickOpen")}</DialogTitle>
        <Command
          class="flex max-h-[inherit] flex-col"
          filter={false}
          query={query()}
          onQueryChange={setQuery}
          onAction={handleAction}
        >
          <div class="flex items-center gap-2.5 border-b border-line-subtle px-3.5 py-2.5 [&_svg]:size-4 [&_svg]:flex-none [&_svg]:text-ink-muted">
            <Icon name={activeMode() === "commands" ? "terminal" : "search"} />
            <CommandInput
              type="text"
              class="min-w-0 flex-1 border-0 bg-transparent p-0 font-mono text-xs leading-[1.4] text-ink shadow-none outline-none placeholder:text-ink-faint"
              placeholder={
                activeMode() === "commands"
                  ? t("workspace.ideCommandPalettePlaceholder")
                  : activeMode() === "symbols"
                    ? t("workspace.ideGoToSymbolPlaceholder")
                    : t("workspace.ideQuickOpenPlaceholder")
              }
              aria-label="Quick open file"
              autocomplete="off"
              spellcheck={false}
              onKeyDown={(e) => {
                splitOnAction = e.key === "Enter" && (e.metaKey || e.ctrlKey);
              }}
            />
            <Show when={activeMode() === "files" && parsedFile().line}>
              {(ln) => (
                <span class="flex-none rounded-xs bg-accent px-1.5 py-0.5 font-mono text-[10.5px] text-river-deep">
                  :{ln()}
                </span>
              )}
            </Show>
            <kbd class="flex-none rounded-xs border border-line-subtle bg-[color-mix(in_srgb,var(--color-ink)_4%,transparent)] px-1.5 py-0.5 font-mono text-[11px] font-medium leading-[1.2] text-ink-muted">
              Esc
            </kbd>
          </div>
          <CommandEmpty class="m-0 hidden px-4 py-6 text-center text-xs text-ink-muted data-[empty]:block">
            {activeMode() === "symbols"
              ? loadingSymbols()
                ? "Loading symbols…"
                : "No symbols found in active file."
              : activeMode() === "commands"
                ? "No matching commands."
                : "No matching files."}
          </CommandEmpty>
          <CommandList
            class="min-h-0 flex-1 overflow-y-auto overscroll-contain p-1.5"
            aria-label="Quick open results"
          >
            <Show when={activeMode() === "files"}>
              <For each={fileMatches()} keyed={(p) => p}>
                {(path) => {
                  const lang = () => detectLanguage(path());
                  return (
                    <CommandItem
                      value={path()}
                      label={path()}
                      class="min-h-8 gap-2 px-2.5 py-1.5 font-mono text-xs"
                      onClick={(e) => {
                        if (e.metaKey || e.ctrlKey) splitOnAction = true;
                      }}
                    >
                      <span
                        class={`w-5 flex-none text-center text-[10px] font-semibold ${lang().badgeClass}`}
                      >
                        {lang().badge}
                      </span>
                      <span class="flex-none font-medium text-ink">{baseName(path())}</span>
                      <span class="min-w-0 flex-1 truncate text-[11px] text-ink-faint">
                        {parentDir(path())}
                      </span>
                    </CommandItem>
                  );
                }}
              </For>
            </Show>

            <Show when={activeMode() === "symbols"}>
              <For each={symbolMatches()} keyed={(s) => s.key}>
                {(sym) => (
                  <CommandItem
                    value={`sym:${sym().line}:${sym().column}:${sym().key}`}
                    label={sym().name}
                    class="min-h-8 gap-2 px-2.5 py-1.5 font-mono text-xs"
                  >
                    <span class="w-8 flex-none rounded-xs bg-accent/70 text-center text-[9.5px] font-semibold uppercase text-river-deep">
                      {sym().kind}
                    </span>
                    <span class="flex-none font-medium text-ink">{sym().name}</span>
                    <Show when={sym().container}>
                      {(c) => (
                        <span class="min-w-0 flex-1 truncate text-[11px] text-ink-faint">
                          {c()}
                        </span>
                      )}
                    </Show>
                    <span class="ms-auto flex-none text-[10.5px] tabular-nums text-ink-faint">
                      :{sym().line}
                    </span>
                  </CommandItem>
                )}
              </For>
            </Show>

            <Show when={activeMode() === "commands"}>
              <For each={commandMatches()} keyed={(c) => c.id}>
                {(cmd) => (
                  <CommandItem
                    value={`cmd:${cmd().id}`}
                    label={cmd().label}
                    class="min-h-8 gap-2 px-2.5 py-1.5 text-xs"
                  >
                    <Show when={cmd().icon}>
                      {(icon) => (
                        <span class="inline-grid size-4 flex-none place-items-center text-ink-muted [&_svg]:size-3.5">
                          <Icon name={icon()} />
                        </span>
                      )}
                    </Show>
                    <Show when={cmd().category}>
                      {(cat) => (
                        <span class="flex-none font-mono text-[10.5px] text-ink-faint">
                          {cat()}:
                        </span>
                      )}
                    </Show>
                    <span class="min-w-0 flex-1 truncate font-medium text-ink">{cmd().label}</span>
                    <Show when={cmd().shortcut}>
                      {(kbd) => (
                        <kbd class="ms-auto flex-none rounded-xs border border-line-subtle bg-chrome px-1.5 py-0.5 font-mono text-[10px] text-ink-muted">
                          {kbd()}
                        </kbd>
                      )}
                    </Show>
                  </CommandItem>
                )}
              </For>
            </Show>
          </CommandList>
          <div class="flex items-center justify-between border-t border-line-subtle px-3.5 py-1.5 font-mono text-[10px] text-ink-faint">
            <span>
              <span class="text-ink-muted">@</span> symbols ·{" "}
              <span class="text-ink-muted">&gt;</span> commands ·{" "}
              <span class="text-ink-muted">:line</span> go to line
            </span>
            <Show when={props.truncated && activeMode() === "files"}>
              <span>Indexed subset</span>
            </Show>
          </div>
        </Command>
      </DialogContent>
    </Dialog>
  );
}
