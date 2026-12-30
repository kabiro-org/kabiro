import { createMemo, createSignal, For, onCleanup, Show } from "solid-js";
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
import type { IDESymbolItem, IDEWorkspaceSymbolItem } from "./ide-lsp";

export type IDECommandAction = {
  readonly id: string;
  readonly label: string;
  readonly category?: string | undefined;
  readonly shortcut?: string | undefined;
  readonly icon?: IconName | undefined;
  readonly run: () => void;
};
export type QuickOpenMode = "files" | "symbols" | "workspace-symbols" | "commands";

const parseQuickOpenQuery = (query: string): { mode: QuickOpenMode; query: string } => {
  const mode = query.startsWith(">")
    ? "commands"
    : query.startsWith("@")
      ? "symbols"
      : query.startsWith("#")
        ? "workspace-symbols"
        : "files";
  return { mode, query: (mode === "files" ? query : query.slice(1)).trim() };
};

const parseFileQuery = (raw: string) => {
  const m = /^(.*):(\d+)$/.exec(raw.trim());
  const ln = m ? Number.parseInt(m[2] ?? "", 10) : 0;
  return { fileQuery: m ? (m[1] ?? "").trim() : raw.trim(), ...(ln > 0 ? { line: ln } : {}) };
};

export function IDEQuickOpen(props: {
  open: boolean;
  initialMode?: QuickOpenMode | undefined;
  files: readonly string[];
  recentFiles?: readonly string[] | undefined;
  activeFile?: string | undefined;
  truncated?: boolean | undefined;
  commands?: readonly IDECommandAction[] | undefined;
  loadSymbols?: (() => Promise<IDESymbolItem[]>) | undefined;
  loadWorkspaceSymbols?: ((query: string) => Promise<IDEWorkspaceSymbolItem[]>) | undefined;
  onJumpWorkspaceSymbol?: ((path: string, line: number, column: number) => void) | undefined;
  onSelectFile: (path: string, beside?: boolean, line?: number) => void;
  onJumpSymbol?: ((line: number, column: number) => void) | undefined;
  onClose: () => void;
}) {
  const [query, setQuery] = createSignal("");
  const [symbols, setSymbols] = createSignal<IDESymbolItem[]>([]);
  const [loadingSymbols, setLoadingSymbols] = createSignal(false);
  const [workspaceSymbols, setWorkspaceSymbols] = createSignal<IDEWorkspaceSymbolItem[]>([]);
  const [loadingWorkspaceSymbols, setLoadingWorkspaceSymbols] = createSignal(false);
  let workspaceReqID = 0;
  onCleanup(() => {
    workspaceReqID++;
    symbolReqID++;
  });
  let [splitOnAction, symbolsLoaded, symbolReqID] = [false, false, 0];

  createChangeEffect(
    () => (props.open ? (props.initialMode ?? "files") : null),
    (mode) => {
      symbolReqID += 1;
      symbolsLoaded = false;
      setSymbols([]);
      setLoadingSymbols(false);
      if (mode)
        setQuery(
          mode === "commands"
            ? ">"
            : mode === "symbols"
              ? "@"
              : mode === "workspace-symbols"
                ? "#"
                : "",
        );
    },
  );

  const mode = createMemo<QuickOpenMode>(() => parseQuickOpenQuery(query()).mode);

  createChangeEffect(
    () => ({ open: props.open, ...parseQuickOpenQuery(query()) }),
    (current) => {
      const id = ++workspaceReqID;
      setWorkspaceSymbols([]);
      setLoadingWorkspaceSymbols(false);
      if (!current.open || current.mode !== "workspace-symbols" || !props.loadWorkspaceSymbols)
        return;
      setLoadingWorkspaceSymbols(true);
      const isCurrent = () =>
        id === workspaceReqID &&
        props.open &&
        mode() === "workspace-symbols" &&
        parseQuickOpenQuery(query()).query === current.query;
      const timer = setTimeout(() => {
        void props
          .loadWorkspaceSymbols?.(current.query)
          .then((items) => isCurrent() && setWorkspaceSymbols(items.slice(0, 80)))
          .catch(() => isCurrent() && setWorkspaceSymbols([]))
          .finally(() => isCurrent() && setLoadingWorkspaceSymbols(false));
      }, 160);
      return () => {
        clearTimeout(timer);
        workspaceReqID++;
      };
    },
  );

  createChangeEffect(
    () => Boolean(props.open && mode() === "symbols"),
    (need) => {
      if (!need || symbolsLoaded || !props.loadSymbols) return;
      symbolsLoaded = true;
      const id = ++symbolReqID;
      setLoadingSymbols(true);
      void props
        .loadSymbols()
        .then((l) => id === symbolReqID && setSymbols(l))
        .catch(() => id === symbolReqID && setSymbols([]))
        .finally(() => id === symbolReqID && setLoadingSymbols(false));
    },
  );

  const parsedFile = createMemo(() => parseFileQuery(query()));
  const fileMatches = createMemo(() => {
    if (!props.open || mode() !== "files") return [];
    const { fileQuery, line } = parsedFile();
    if (!fileQuery && line && props.activeFile) return [props.activeFile];
    if (!fileQuery) {
      const recent = props.recentFiles ?? [];
      const seen = new Set(recent);
      return [...recent, ...props.files.filter((f) => !seen.has(f))].slice(0, 30);
    }
    return fuzzyMatchFiles(props.files, fileQuery, 30);
  });
  const symbolMatches = createMemo(() => {
    if (!props.open || mode() !== "symbols") return [];
    const q = query().slice(1).trim().toLowerCase();
    return (
      q
        ? symbols().filter((s) =>
            `${s.name} ${s.container ?? ""} ${s.kind}`.toLowerCase().includes(q),
          )
        : symbols()
    )
      .slice(0, 50)
      .map((s, i) => ({ ...s, key: `${i}:${s.line}:${s.column}:${s.name}` }));
  });
  const commandMatches = createMemo(() => {
    if (!props.open || mode() !== "commands") return [];
    const q = query().slice(1).trim().toLowerCase();
    const list = props.commands ?? [];
    return q
      ? list.filter((c) => `${c.category ?? ""} ${c.label}`.toLowerCase().includes(q))
      : list;
  });

  const close = () => {
    splitOnAction = false;
    props.onClose();
  };
  const handleAction = (value: string) => {
    const beside = splitOnAction;
    const workspaceSymbol = value.startsWith("wsym:")
      ? workspaceSymbols()[Number.parseInt(value.slice(5), 10)]
      : undefined;
    splitOnAction = false;
    close();
    if (value.startsWith("cmd:"))
      return (props.commands ?? []).find((c) => c.id === value.slice(4))?.run();
    if (value.startsWith("sym:")) {
      const [, ln = "1", col = "1"] = value.split(":");
      return props.onJumpSymbol?.(Number.parseInt(ln, 10), Number.parseInt(col, 10));
    }
    if (value.startsWith("wsym:")) {
      if (workspaceSymbol)
        props.onJumpWorkspaceSymbol?.(
          workspaceSymbol.path,
          workspaceSymbol.line,
          workspaceSymbol.column,
        );
      return;
    }
    props.onSelectFile(value, beside, parsedFile().line);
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
            <Icon name={mode() === "commands" ? "terminal" : "search"} />
            <CommandInput
              type="text"
              class="h-6 min-h-0 min-w-0 flex-1 border-0 bg-transparent p-0 font-mono text-xs leading-[1.4] text-ink shadow-none outline-none placeholder:text-ink-faint"
              placeholder={t(
                mode() === "commands"
                  ? "workspace.ideCommandPalettePlaceholder"
                  : mode() === "symbols"
                    ? "workspace.ideGoToSymbolPlaceholder"
                    : mode() === "workspace-symbols"
                      ? "workspace.ideGoToWorkspaceSymbolPlaceholder"
                      : "workspace.ideQuickOpenPlaceholder",
              )}
              aria-label="Quick open file"
              autocomplete="off"
              spellcheck={false}
              onKeyDown={(e) => {
                splitOnAction = e.key === "Enter" && (e.metaKey || e.ctrlKey);
              }}
            />
            <Show when={mode() === "files" && parsedFile().line}>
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
            {mode() === "symbols"
              ? loadingSymbols()
                ? "Loading symbols…"
                : "No symbols found in active file."
              : mode() === "workspace-symbols"
                ? loadingWorkspaceSymbols()
                  ? "Loading symbols…"
                  : "No workspace symbols found."
                : mode() === "commands"
                  ? "No matching commands."
                  : "No matching files."}
          </CommandEmpty>
          <CommandList
            class="min-h-0 flex-1 overflow-y-auto overscroll-contain p-1.5"
            aria-label="Quick open results"
          >
            <Show when={mode() === "files"}>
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
            <Show when={mode() === "symbols"}>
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
            <Show when={mode() === "workspace-symbols"}>
              <For
                each={workspaceSymbols().map((symbol, index) => ({ ...symbol, index }))}
                keyed={(s) => `${s.path}:${s.line}:${s.column}:${s.name}`}
              >
                {(sym) => (
                  <CommandItem
                    value={`wsym:${sym().index}`}
                    label={sym().name}
                    class="min-h-8 gap-2 px-2.5 py-1.5 font-mono text-xs"
                  >
                    <span class="w-8 flex-none rounded-xs bg-accent/70 text-center text-[9.5px] font-semibold uppercase text-river-deep">
                      {sym().kind}
                    </span>
                    <span class="min-w-0 truncate font-medium text-ink">{sym().name}</span>
                    <Show when={sym().container}>
                      {(c) => (
                        <span class="min-w-0 truncate text-[11px] text-ink-faint">{c()}</span>
                      )}
                    </Show>
                    <span class="ms-auto min-w-0 truncate text-[11px] text-ink-muted">
                      {baseName(sym().path)}{" "}
                      <span class="text-ink-faint">{parentDir(sym().path)}</span>
                    </span>
                  </CommandItem>
                )}
              </For>
            </Show>
            <Show when={mode() === "commands"}>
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
              <span class="text-ink-muted">@</span> symbols · <span class="text-ink-muted">#</span>{" "}
              workspace symbols · <span class="text-ink-muted">&gt;</span> commands ·{" "}
              <span class="text-ink-muted">:line</span> go to line
            </span>
            <Show when={props.truncated && mode() === "files"}>
              <span>Indexed subset</span>
            </Show>
          </div>
        </Command>
      </DialogContent>
    </Dialog>
  );
}
