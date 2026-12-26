import { createMemo, createSignal, For, onCleanup, onSettled, Show } from "solid-js";
import { t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import { Icon } from "../../app/ui/icon";
import { Input } from "../../app/ui/input";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "../../app/ui/menu";
import { createChangeEffect } from "../../shared/change-effect";
import type { RuntimeProcess, WorkspaceIDEClient } from "./ide-client";
import type { IDEDiagnostic } from "./ide-lsp";
import {
  type IDEThemeMode,
  parseAnsiOutput,
  xtermBackgroundForMode,
  xtermThemeForMode,
} from "./ide-theme";

export type ConsoleTab = "problems" | "services" | "terminal";

type TerminalSession = {
  readonly id: string;
  readonly name: string;
  readonly customName?: boolean | undefined;
  readonly initialCommand?: string | undefined;
};
type ConnState = "connecting" | "connected" | "disconnected";
type TermMatch = { readonly row: number; readonly col: number; readonly len: number };
type TermLayout = { readonly leftID: string; readonly rightID: string; readonly focusedID: string };
type TerminalHandle = {
  readonly clear: () => void;
  readonly reconnect: () => void;
  readonly sendInput: (text: string) => void;
  readonly focus: () => void;
};

const EMPTY_LAYOUT: TermLayout = { leftID: "", rightID: "", focusedID: "" };
const posixSingleQuote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;

const TERM_STORAGE_PREFIX = "kabiro:ide-terminals:";

function readStoredTerminals(key: string): TerminalSession[] {
  try {
    const raw = sessionStorage.getItem(`${TERM_STORAGE_PREFIX}${key}`);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (x): x is TerminalSession =>
          Boolean(x) &&
          typeof x === "object" &&
          typeof (x as TerminalSession).id === "string" &&
          typeof (x as TerminalSession).name === "string",
      )
      .slice(0, 8);
  } catch {
    return [];
  }
}

function writeStoredTerminals(key: string, list: readonly TerminalSession[]) {
  try {
    if (list.length === 0) sessionStorage.removeItem(`${TERM_STORAGE_PREFIX}${key}`);
    else
      sessionStorage.setItem(
        `${TERM_STORAGE_PREFIX}${key}`,
        JSON.stringify(
          list.map(({ id, name, customName }) => ({
            id,
            name,
            ...(customName ? { customName } : {}),
          })),
        ),
      );
  } catch {}
}

const resizeMsg = (cols: number, rows: number) =>
  JSON.stringify({ type: "resize", columns: Math.max(2, cols), rows: Math.max(1, rows) });

const FILE_LINK_RE =
  /(?:^|[\s("'`])((?:\.?\/)?[A-Za-z0-9_./-]+\.[A-Za-z][A-Za-z0-9]{0,9}):(\d+)(?::(\d+))?/g;

function extractFileLinks(
  line: string,
  lineNumber: number,
  openLink: (path: string, line: number, col: number) => void,
): import("@xterm/xterm").ILink[] {
  const links: import("@xterm/xterm").ILink[] = [];
  for (const m of line.matchAll(FILE_LINK_RE)) {
    const rawPath = m[1];
    const ln = Number.parseInt(m[2] ?? "1", 10);
    const col = Number.parseInt(m[3] ?? "1", 10);
    if (!rawPath || !Number.isFinite(ln)) continue;
    const matchIndex = (m.index ?? 0) + m[0].indexOf(rawPath);
    const full = `${rawPath}:${m[2]}${m[3] ? `:${m[3]}` : ""}`;
    const cleanPath = rawPath.replace(/^\.\//, "");
    links.push({
      text: full,
      range: {
        start: { x: matchIndex + 1, y: lineNumber },
        end: { x: matchIndex + full.length, y: lineNumber },
      },
      activate: () => openLink(cleanPath, ln, Number.isFinite(col) ? col : 1),
    });
  }
  return links;
}

function findBufferMatches(
  term: import("@xterm/xterm").Terminal | undefined,
  query: string,
): TermMatch[] {
  const needle = query.trim().toLowerCase();
  if (!term || !needle) return [];
  const buf = term.buffer.active;
  const out: TermMatch[] = [];
  for (let row = 0; row < buf.length && out.length < 500; row++) {
    const text = buf.getLine(row)?.translateToString(true);
    if (!text) continue;
    const lower = text.toLowerCase();
    let from = 0;
    let idx = lower.indexOf(needle, from);
    while (idx >= 0 && out.length < 500) {
      out.push({ row, col: idx, len: needle.length });
      from = idx + Math.max(1, needle.length);
      idx = lower.indexOf(needle, from);
    }
  }
  return out;
}

function isIDEShortcutKey(ev: KeyboardEvent, k: string): boolean {
  return (
    (k === "`" && (ev.ctrlKey || ev.altKey) && !ev.metaKey) ||
    ((k === "p" || k === "s") && (ev.metaKey || ev.ctrlKey) && !ev.altKey)
  );
}

function handleTerminalShortcutKey(
  ev: KeyboardEvent,
  term: import("@xterm/xterm").Terminal,
  onRequestSearch: () => void,
  sendInput: (text: string) => void,
): boolean {
  if (ev.type !== "keydown") return true;
  const k = ev.key.toLowerCase();
  if (isIDEShortcutKey(ev, k)) return false;
  if (k === "f" && ((ev.metaKey && !ev.ctrlKey) || (ev.ctrlKey && ev.shiftKey))) {
    ev.preventDefault();
    onRequestSearch();
    return false;
  }
  const metaOnly = ev.metaKey && !ev.ctrlKey && !ev.altKey;
  if (metaOnly && k === "k") {
    ev.preventDefault();
    term.clear();
    return false;
  }
  if (metaOnly && k === "c" && term.hasSelection()) {
    ev.preventDefault();
    void navigator.clipboard?.writeText(term.getSelection()).catch(() => {});
    return false;
  }
  if (!ev.ctrlKey || !ev.shiftKey || ev.metaKey || ev.altKey) return true;
  if (k === "c" && term.hasSelection()) {
    void navigator.clipboard?.writeText(term.getSelection()).catch(() => {});
    return false;
  }
  if (k === "v") {
    void navigator.clipboard
      ?.readText()
      .then((txt) => {
        if (txt) sendInput(txt);
      })
      .catch(() => {});
    return false;
  }
  return true;
}

function formatOscTitle(raw: string): string {
  const trimmed = raw.trim().replace(/^[^:]+:\s*/, "");
  return trimmed.length > 22 ? `…${trimmed.slice(-21)}` : trimmed;
}

function XTermPane(props: {
  client: WorkspaceIDEClient;
  attemptID: string;
  terminalID: string;
  theme: IDEThemeMode;
  themeRevision: number;
  visible: boolean;
  searchOpen: boolean;
  initialCommand?: string | undefined;
  onHandle?: (handle: TerminalHandle | undefined) => void;
  onRequestSearch: () => void;
  onCloseSearch: () => void;
  onTitleChange?: (title: string) => void;
  onStateChange?: (state: ConnState) => void;
  onOpenFileLink?: (path: string, line: number, col: number) => void;
  onFocus?: () => void;
}) {
  let hostEl: HTMLDivElement | undefined;
  const [connState, setConnState] = createSignal<ConnState>("connecting");
  const [searchQuery, setSearchQuery] = createSignal("");
  const [matches, setMatches] = createSignal<TermMatch[]>([]);
  const [matchIndex, setMatchIndex] = createSignal(0);
  let termRef: import("@xterm/xterm").Terminal | undefined;
  let fitRef: import("@xterm/addon-fit").FitAddon | undefined;
  let triggerConnect: (() => void) | undefined;
  let socket: WebSocket | undefined;
  let queuedCommand = props.initialCommand ? `${props.initialCommand}\r` : "";
  const encoder = new TextEncoder();

  const sendInput = (text: string) => {
    if (socket?.readyState === WebSocket.OPEN) {
      socket.send(encoder.encode(text));
    } else {
      queuedCommand += text;
    }
  };

  const bgColor = () => {
    void props.themeRevision;
    return xtermBackgroundForMode(props.theme);
  };

  const updateState = (next: ConnState) => {
    setConnState(next);
    props.onStateChange?.(next);
  };

  const jumpMatch = (list: readonly TermMatch[], idx: number) => {
    const item = list[idx];
    if (!item || !termRef) return;
    termRef.scrollToLine(Math.max(0, item.row - 3));
    termRef.select(item.col, item.row, item.len);
  };

  const runSearch = (nextQuery: string) => {
    setSearchQuery(nextQuery);
    const list = findBufferMatches(termRef, nextQuery);
    setMatches(list);
    const nextIdx = list.length > 0 ? list.length - 1 : 0;
    setMatchIndex(nextIdx);
    if (list.length > 0) jumpMatch(list, nextIdx);
    else termRef?.clearSelection();
  };

  const stepSearch = (delta: number) => {
    const list = matches();
    if (list.length === 0) return;
    const next = (matchIndex() + delta + list.length) % list.length;
    setMatchIndex(next);
    jumpMatch(list, next);
  };

  createChangeEffect(
    () => `${props.theme}:${props.themeRevision}`,
    () => {
      if (termRef) termRef.options.theme = xtermThemeForMode(props.theme);
    },
  );

  createChangeEffect(
    () => props.visible,
    (vis) => {
      if (vis && fitRef) {
        requestAnimationFrame(() => {
          fitRef?.fit();
          termRef?.focus();
        });
      }
    },
  );

  onSettled(() => {
    const el = hostEl;
    if (!el) return;
    let disposed = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let retryAttempt = 0;
    let ro: ResizeObserver | undefined;

    props.onHandle?.({
      clear: () => termRef?.clear(),
      reconnect: () => triggerConnect?.(),
      sendInput,
      focus: () => termRef?.focus(),
    });

    void (async () => {
      const [{ Terminal }, { FitAddon }, { WebLinksAddon }] = await Promise.all([
        import("@xterm/xterm"),
        import("@xterm/addon-fit"),
        import("@xterm/addon-web-links"),
        import("@xterm/xterm/css/xterm.css"),
      ]);
      if (disposed) return;
      const term = new Terminal({
        cursorBlink: true,
        cursorStyle: "bar",
        cursorWidth: 2,
        macOptionIsMeta: true,
        fontFamily: "'IBM Plex Mono', ui-monospace, SFMono-Regular, Menlo, monospace",
        fontSize: 12.5,
        lineHeight: 1.42,
        scrollback: 5_000,
        theme: xtermThemeForMode(props.theme),
      });
      const fit = new FitAddon();
      term.loadAddon(fit);
      term.loadAddon(new WebLinksAddon());
      term.open(el);
      fit.fit();
      termRef = term;
      fitRef = fit;

      term.onTitleChange((rawTitle) => {
        const clean = formatOscTitle(rawTitle);
        if (clean) props.onTitleChange?.(clean);
      });

      term.attachCustomKeyEventHandler((ev) =>
        handleTerminalShortcutKey(ev, term, props.onRequestSearch, sendInput),
      );

      if (props.onOpenFileLink) {
        const openLink = props.onOpenFileLink;
        term.registerLinkProvider({
          provideLinks(lineNumber, cb) {
            const line = term.buffer.active.getLine(lineNumber - 1)?.translateToString(true) ?? "";
            const links = line ? extractFileLinks(line, lineNumber, openLink) : [];
            cb(links.length > 0 ? links : undefined);
          },
        });
      }

      term.onData((data) => {
        if (socket?.readyState === WebSocket.OPEN) socket.send(encoder.encode(data));
      });
      term.onResize(({ cols, rows }) => {
        if (socket?.readyState === WebSocket.OPEN) socket.send(resizeMsg(cols, rows));
      });

      ro = new ResizeObserver(() => {
        if (!disposed && el.offsetParent !== null) fit.fit();
      });
      ro.observe(el);

      let hasConnectedOnce = false;
      const connect = () => {
        if (disposed) return;
        clearTimeout(retryTimer);
        if (socket && socket.readyState <= WebSocket.OPEN) socket.close(1000);
        updateState("connecting");
        const ws = new WebSocket(props.client.terminalSocketURL(props.attemptID, props.terminalID));
        ws.binaryType = "arraybuffer";
        socket = ws;
        ws.onopen = () => {
          if (disposed || socket !== ws) return;
          retryAttempt = 0;
          updateState("connected");
          // Reset on reconnect right before server replays its 64 KiB buffer so scrollback never duplicates.
          if (hasConnectedOnce) term.reset();
          hasConnectedOnce = true;
          if (el.offsetParent !== null) fit.fit();
          ws.send(resizeMsg(term.cols, term.rows));
          if (queuedCommand) {
            ws.send(encoder.encode(queuedCommand));
            queuedCommand = "";
          }
          term.focus();
        };
        ws.onmessage = (ev) => {
          if (disposed || socket !== ws) return;
          term.write(
            typeof ev.data === "string" ? ev.data : new Uint8Array(ev.data as ArrayBuffer),
          );
        };
        ws.onclose = (ev) => {
          if (disposed || socket !== ws) return;
          updateState("disconnected");
          if (ev.code === 4000) {
            term.write("\r\nTerminal attached in another tab. Click Restart to attach here.\r\n");
            return;
          }
          if ([1000, 1008, 1012].includes(ev.code)) {
            term.write("\r\nWorkspace terminal exited. Click Restart to open a fresh shell.\r\n");
            return;
          }
          const delay = Math.min(10_000, 1_000 * 2 ** Math.min(retryAttempt++, 3));
          term.write(`\r\nReconnecting in ${Math.round(delay / 1000)}s…\r\n`);
          retryTimer = setTimeout(connect, delay);
        };
      };
      triggerConnect = connect;
      connect();
    })();

    return () => {
      disposed = true;
      props.onHandle?.(undefined);
      triggerConnect = undefined;
      clearTimeout(retryTimer);
      ro?.disconnect();
      socket?.close(1000);
      socket = undefined;
      termRef?.dispose();
      termRef = undefined;
      fitRef = undefined;
    };
  });

  return (
    <div
      class="relative min-h-0 min-w-0 flex-1 overflow-hidden px-3 py-2"
      style={{ background: bgColor() }}
      data-connection-state={connState()}
      hidden={!props.visible}
      onPointerDown={() => props.onFocus?.()}
    >
      <div ref={hostEl} class="size-full" />
      <Show when={props.searchOpen && props.visible}>
        <div class="glass-menu absolute top-2 right-3 z-20 flex items-center gap-1 rounded-sm border border-line-default px-2 py-1 shadow-float">
          <Input
            ref={(el: HTMLInputElement) => requestAnimationFrame(() => el.focus())}
            type="text"
            aria-label="Search terminal"
            placeholder="Find in terminal…"
            class="h-6 w-40 border-0 bg-transparent px-1 font-mono text-[11px] text-ink outline-none"
            value={searchQuery()}
            onValueChange={runSearch}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                termRef?.clearSelection();
                props.onCloseSearch();
                termRef?.focus();
              } else if (e.key === "Enter") {
                e.preventDefault();
                stepSearch(e.shiftKey ? -1 : 1);
              }
            }}
          />
          <span class="font-mono text-[10px] tabular-nums text-ink-faint">
            {matches().length > 0 ? `${matchIndex() + 1}/${matches().length}` : "0/0"}
          </span>
          <Button
            variant="icon"
            size="xs"
            aria-label="Previous match"
            class="size-5 min-h-0 [&_svg]:size-3"
            onClick={() => stepSearch(-1)}
          >
            <Icon name="chevron-left" />
          </Button>
          <Button
            variant="icon"
            size="xs"
            aria-label="Next match"
            class="size-5 min-h-0 [&_svg]:size-3"
            onClick={() => stepSearch(1)}
          >
            <Icon name="chevron-right" />
          </Button>
          <Button
            variant="icon"
            size="xs"
            aria-label="Close terminal search"
            class="size-5 min-h-0 [&_svg]:size-3"
            onClick={() => {
              termRef?.clearSelection();
              props.onCloseSearch();
              termRef?.focus();
            }}
          >
            <Icon name="close" />
          </Button>
        </div>
      </Show>
    </div>
  );
}

function ConsoleTabBtn(props: {
  label: string;
  active: boolean;
  count: number;
  onClick: () => void;
}) {
  return (
    <Button
      variant="ghost"
      size="xs"
      role="tab"
      aria-selected={props.active ? "true" : "false"}
      class={`h-6 gap-1.5 rounded-sm px-2 text-xs font-medium ${props.active ? "bg-accent text-ink" : "text-ink-muted"}`}
      onClick={props.onClick}
    >
      <span>{props.label}</span>
      <Show when={props.count > 0}>
        <span class="rounded-pill bg-[color-mix(in_srgb,var(--color-ink)_8%,transparent)] px-1.5 py-px font-mono text-[10px] tabular-nums text-ink-soft">
          {props.count}
        </span>
      </Show>
    </Button>
  );
}

export function IDEConsoleDrawer(props: {
  open: boolean;
  maximized: boolean;
  client: WorkspaceIDEClient;
  attemptID: string | null;
  canWrite: boolean;
  theme: IDEThemeMode;
  themeRevision: number;
  activeTab: ConsoleTab;
  focusProcess?: string | undefined;
  packageScripts?: Readonly<Record<string, string>> | undefined;
  scriptRunner?: "bun" | "pnpm" | "yarn" | "npm" | undefined;
  onTabChange: (tab: ConsoleTab) => void;
  onToggleMaximize: () => void;
  diagnostics: readonly IDEDiagnostic[];
  processes: readonly RuntimeProcess[];
  processStatus: string | null;
  onJumpDiagnostic: (path: string, line: number, col: number) => void;
  onFixDiagnostic?: ((diag: IDEDiagnostic) => void) | undefined;
  onFixProcessLogs?: ((processName: string, logs: string) => void) | undefined;
  onOpenPreview: (process: string, label: string) => void;
  onClose: () => void;
  onNotice: (msg: string, tone?: "info" | "success" | "error") => void;
}) {
  const [selectedService, setSelectedService] = createSignal<string>("");
  const [serviceFilter, setServiceFilter] = createSignal("");
  const [problemFilter, setProblemFilter] = createSignal<"all" | "error" | "warning">("all");
  const [clearedAtBytes, setClearedAtBytes] = createSignal<Record<string, number>>({});
  const [busyProcess, setBusyProcess] = createSignal<string | null>(null);
  const [terminals, setTerminals] = createSignal<TerminalSession[]>([]);
  const [layout, setLayout] = createSignal<TermLayout>(EMPTY_LAYOUT);
  const [renamingTermID, setRenamingTermID] = createSignal<string | null>(null);
  const [renameDraft, setRenameDraft] = createSignal("");
  const [searchOpen, setSearchOpen] = createSignal(false);
  const [termStates, setTermStates] = createSignal<Record<string, ConnState>>({});
  const termHandles = new Map<string, TerminalHandle>();
  let serviceLogEl: HTMLPreElement | undefined;
  let stickToBottom = true;
  let termSeq = 0;

  const sessionStorageKey = () =>
    props.attemptID ? `${props.client.workspaceID}:${props.attemptID}` : "";

  const scriptEntries = createMemo(() => Object.entries(props.packageScripts ?? {}));
  const terminalContainerBg = () => {
    void props.themeRevision;
    return xtermBackgroundForMode(props.theme);
  };

  const keyedDiagnostics = createMemo(() => {
    const f = problemFilter();
    const list =
      f === "all" ? props.diagnostics : props.diagnostics.filter((d) => d.severity === f);
    return list.map((d, i) => ({ ...d, _key: `${i}:${d.path}:${d.line}:${d.column}` }));
  });

  const renderLinkifiedText = (text: string) => {
    const matches = Array.from(text.matchAll(FILE_LINK_RE));
    if (matches.length === 0) return text;
    const parts: Array<string | { path: string; line: number; col: number; label: string }> = [];
    let last = 0;
    for (const m of matches) {
      const rawPath = m[1];
      const ln = Number.parseInt(m[2] ?? "1", 10);
      const col = Number.parseInt(m[3] ?? "1", 10);
      if (!rawPath || !Number.isFinite(ln)) continue;
      const start = (m.index ?? 0) + m[0].indexOf(rawPath);
      const label = `${rawPath}:${m[2]}${m[3] ? `:${m[3]}` : ""}`;
      if (start > last) parts.push(text.slice(last, start));
      parts.push({
        path: rawPath.replace(/^\.\//, ""),
        line: ln,
        col: Number.isFinite(col) ? col : 1,
        label,
      });
      last = start + label.length;
    }
    if (last < text.length) parts.push(text.slice(last));
    return parts.map((p) =>
      typeof p === "string" ? (
        p
      ) : (
        <button
          type="button"
          class="inline cursor-pointer border-0 bg-transparent p-0 font-mono text-inherit underline decoration-line-accent/70 hover:text-river-deep"
          onClick={() => props.onJumpDiagnostic(p.path, p.line, p.col)}
        >
          {p.label}
        </button>
      ),
    );
  };

  createChangeEffect(
    () => props.focusProcess,
    (proc) => {
      if (proc) setSelectedService(proc);
    },
  );

  createChangeEffect(
    () => sessionStorageKey(),
    (key) => {
      setTermStates({});
      setClearedAtBytes({});
      setSearchOpen(false);
      setRenamingTermID(null);
      if (!key) {
        setTerminals([]);
        setLayout(EMPTY_LAYOUT);
        return;
      }
      const restored = readStoredTerminals(key);
      termSeq = restored.length;
      setTerminals(restored);
      const first = restored[0]?.id ?? "";
      setLayout({ leftID: first, rightID: "", focusedID: first });
    },
  );

  onCleanup(() => {
    setTermStates({});
    termHandles.clear();
  });

  const currentService = () => {
    const list = props.processes;
    return list.find((p) => p.name === selectedService()) ?? list[0];
  };

  const visibleServiceOutput = createMemo(() => {
    const svc = currentService();
    if (!svc) return props.processStatus || "No output yet.";
    const raw = svc.output || props.processStatus || "No output yet.";
    const total = svc.totalBytes ?? raw.length;
    const clearedAt = clearedAtBytes()[svc.name] ?? 0;
    const bufferStart = Math.max(0, total - raw.length);
    const drop = clearedAt > bufferStart ? Math.min(raw.length, clearedAt - bufferStart) : 0;
    const sliced = drop > 0 ? raw.slice(drop) : raw;
    const q = serviceFilter().trim().toLowerCase();
    if (!q) return sliced || "Cleared.";
    return sliced
      .split("\n")
      .filter((line) => line.toLowerCase().includes(q))
      .join("\n");
  });

  const serviceSpans = createMemo(() => parseAnsiOutput(visibleServiceOutput()));

  createChangeEffect(
    () =>
      `${currentService()?.name ?? ""}:${currentService()?.totalBytes ?? currentService()?.output.length ?? 0}`,
    () => {
      if (stickToBottom && serviceLogEl) {
        queueMicrotask(() => {
          if (serviceLogEl) serviceLogEl.scrollTop = serviceLogEl.scrollHeight;
        });
      }
    },
  );

  const persistTerminals = (list: readonly TerminalSession[]) => {
    const key = sessionStorageKey();
    if (key) writeStoredTerminals(key, list);
  };

  function selectTerminalPill(id: string) {
    setLayout((prev) => {
      if (prev.leftID === id || prev.rightID === id) return { ...prev, focusedID: id };
      if (prev.rightID && prev.focusedID === prev.rightID)
        return { ...prev, rightID: id, focusedID: id };
      return { ...prev, leftID: id, focusedID: id };
    });
    termHandles.get(id)?.focus();
  }

  function createTerminal(opts?: {
    name?: string;
    asSplit?: boolean;
    command?: string;
  }): string | undefined {
    if (!props.canWrite || !props.attemptID) return undefined;
    if (terminals().length >= 8) {
      props.onNotice("Maximum of 8 open terminals reached. Close one to open another.", "info");
      return undefined;
    }
    const next: TerminalSession = {
      id: crypto.randomUUID().replaceAll("-", ""),
      name: opts?.name ?? `${t("workspace.ideTerminal")} ${++termSeq}`,
      ...(opts?.name ? { customName: true } : {}),
      ...(opts?.command ? { initialCommand: opts.command } : {}),
    };
    const updated = [...terminals(), next];
    setTerminals(updated);
    persistTerminals(updated);
    setLayout((prev) => {
      if (opts?.asSplit && prev.leftID && prev.leftID !== next.id) {
        return { leftID: prev.leftID, rightID: next.id, focusedID: next.id };
      }
      if (prev.rightID && prev.focusedID === prev.rightID) {
        return { leftID: prev.leftID, rightID: next.id, focusedID: next.id };
      }
      return {
        leftID: next.id,
        rightID: prev.rightID === next.id ? "" : prev.rightID,
        focusedID: next.id,
      };
    });
    props.onTabChange("terminal");
    return next.id;
  }

  function toggleSplitTerminal() {
    const cur = layout();
    if (cur.rightID) {
      const keep = cur.focusedID || cur.leftID;
      setLayout({ leftID: keep, rightID: "", focusedID: keep });
      return;
    }
    const alt = terminals().find((term) => term.id !== cur.leftID);
    if (alt && cur.leftID) {
      setLayout({ leftID: cur.leftID, rightID: alt.id, focusedID: alt.id });
      return;
    }
    createTerminal({ asSplit: true });
  }

  function commitRenameTerminal() {
    const id = renamingTermID();
    const nextName = renameDraft().trim();
    setRenamingTermID(null);
    if (!id || !nextName) return;
    const updated = terminals().map((term) =>
      term.id === id ? { ...term, name: nextName, customName: true } : term,
    );
    setTerminals(updated);
    persistTerminals(updated);
  }

  function updateTerminalTitle(id: string, title: string) {
    const existing = terminals().find((term) => term.id === id);
    if (!existing || existing.customName || existing.name === title) return;
    const updated = terminals().map((term) => (term.id === id ? { ...term, name: title } : term));
    setTerminals(updated);
    persistTerminals(updated);
  }

  createChangeEffect(
    () =>
      Boolean(props.open && props.activeTab === "terminal" && props.attemptID && props.canWrite),
    (shouldSpawn) => {
      if (shouldSpawn && terminals().length === 0) createTerminal();
    },
  );

  async function closeTerminal(id: string) {
    const remaining = terminals().filter((term) => term.id !== id);
    setTerminals(remaining);
    persistTerminals(remaining);
    termHandles.delete(id);
    setTermStates((prev) => {
      const next = { ...prev };
      delete next[id];
      return next;
    });
    setLayout((prev) => {
      if (prev.rightID === id) {
        return { leftID: prev.leftID, rightID: "", focusedID: prev.leftID };
      }
      if (prev.leftID === id) {
        const nextLeft = prev.rightID || (remaining[0]?.id ?? "");
        return { leftID: nextLeft, rightID: "", focusedID: nextLeft };
      }
      return prev;
    });
    if (props.attemptID) await props.client.closeTerminal(props.attemptID, id).catch(() => {});
  }

  async function runServiceAction(proc: RuntimeProcess, action: "start" | "stop" | "restart") {
    if (!props.attemptID || !props.canWrite || busyProcess()) return;
    setBusyProcess(proc.name);
    try {
      await props.client.processAction(props.attemptID, proc.name, action);
    } catch (cause) {
      props.onNotice(
        cause instanceof Error ? cause.message : `Could not ${action} ${proc.name}.`,
        "error",
      );
    } finally {
      setBusyProcess(null);
    }
  }

  const focusedTermID = () => layout().focusedID || layout().leftID;
  const activeTermState = () => termStates()[focusedTermID()];

  return (
    <div class="flex h-full min-h-0 flex-col border-t border-line-subtle bg-subpane">
      {/* Console Header Bar */}
      <div class="flex h-9 flex-none items-center justify-between gap-2 border-b border-line-subtle px-2.5">
        <div class="flex min-w-0 items-center gap-1" role="tablist" aria-label="Console views">
          <ConsoleTabBtn
            label={t("workspace.ideTerminal")}
            active={props.activeTab === "terminal"}
            count={terminals().length}
            onClick={() => props.onTabChange("terminal")}
          />
          <ConsoleTabBtn
            label={t("workspace.ideProblems")}
            active={props.activeTab === "problems"}
            count={props.diagnostics.length}
            onClick={() => props.onTabChange("problems")}
          />
          <ConsoleTabBtn
            label={t("workspace.ideServices")}
            active={props.activeTab === "services"}
            count={props.processes.length}
            onClick={() => props.onTabChange("services")}
          />

          {/* Inline Terminal Session Pills (dynamic OSC titles + double-click rename) */}
          <Show when={props.activeTab === "terminal" && terminals().length > 0}>
            <span class="mx-1 h-3.5 w-px flex-none bg-line-subtle" aria-hidden="true" />
            <div class="flex min-w-0 items-center gap-1 overflow-x-auto overflow-y-hidden [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
              <For each={terminals()} keyed={(term) => term.id}>
                {(term) => {
                  const isActive = () =>
                    layout().leftID === term().id || layout().rightID === term().id;
                  const state = () => termStates()[term().id];
                  const isRenaming = () => renamingTermID() === term().id;
                  return (
                    <div
                      class={[
                        "inline-flex h-6 flex-none items-center gap-1 rounded-sm border px-1.5 font-mono text-[11px] transition-colors",
                        isActive()
                          ? "border-line-default bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] text-ink"
                          : "border-transparent bg-transparent text-ink-muted hover:bg-row-hover hover:text-ink",
                      ]}
                    >
                      <Show
                        when={!isRenaming()}
                        fallback={
                          <Input
                            ref={(el: HTMLInputElement) =>
                              requestAnimationFrame(() => {
                                el.focus();
                                el.select();
                              })
                            }
                            type="text"
                            class="h-4 w-24 border-0 bg-transparent p-0 font-mono text-[11px] text-ink outline-none"
                            value={renameDraft()}
                            onValueChange={setRenameDraft}
                            onBlur={commitRenameTerminal}
                            onKeyDown={(e) => {
                              if (e.key === "Enter") {
                                e.preventDefault();
                                commitRenameTerminal();
                              } else if (e.key === "Escape") {
                                e.preventDefault();
                                setRenamingTermID(null);
                              }
                            }}
                          />
                        }
                      >
                        <button
                          type="button"
                          data-tip="Double-click to rename"
                          class="inline-flex cursor-pointer items-center gap-1.5 border-0 bg-transparent p-0 font-mono text-[11px] text-inherit"
                          onClick={() => selectTerminalPill(term().id)}
                          onDblClick={() => {
                            setRenamingTermID(term().id);
                            setRenameDraft(term().name);
                          }}
                        >
                          <span
                            class={[
                              "size-1.5 flex-none rounded-full",
                              state() === "connected"
                                ? "bg-success"
                                : state() === "disconnected"
                                  ? "bg-danger"
                                  : "bg-warning",
                            ]}
                            aria-hidden="true"
                          />
                          <span class="max-w-[140px] truncate">{term().name}</span>
                        </button>
                      </Show>
                      <Button
                        variant="icon"
                        size="xs"
                        aria-label={`Close ${term().name}`}
                        class="size-4 min-h-0 rounded-xs text-ink-faint hover:text-ink [&_svg]:size-2.5"
                        onClick={() => void closeTerminal(term().id)}
                      >
                        <Icon name="close" />
                      </Button>
                    </div>
                  );
                }}
              </For>
            </div>
          </Show>
        </div>

        <div class="flex flex-none items-center gap-0.5">
          <Show
            when={
              props.activeTab === "terminal" &&
              props.canWrite &&
              props.attemptID &&
              scriptEntries().length > 0
            }
          >
            <Menu>
              <MenuTrigger
                aria-label={t("workspace.ideRunScript")}
                data-tip={t("workspace.ideRunScript")}
                data-tip-speed="quick"
                class="me-0.5 inline-flex h-6 cursor-pointer items-center gap-1 rounded-sm border border-line-subtle bg-transparent px-2 font-mono text-[10.5px] font-medium text-ink-muted transition-colors hover:bg-row-hover hover:text-ink [&_svg]:size-3"
              >
                <Icon name="play" />
                <span>Scripts</span>
              </MenuTrigger>
              <MenuContent align="end">
                <For each={scriptEntries()} keyed={([name]) => name}>
                  {(entry) => (
                    <MenuItem
                      onSelect={() => {
                        const [name] = entry();
                        const runner = props.scriptRunner ?? "bun";
                        const cmd =
                          runner === "yarn"
                            ? `yarn run ${posixSingleQuote(name)}`
                            : `${runner} run -- ${posixSingleQuote(name)}`;
                        createTerminal({ name, command: cmd });
                      }}
                    >
                      <Icon name="play" />
                      <span class="font-mono text-xs">{entry()[0]}</span>
                    </MenuItem>
                  )}
                </For>
              </MenuContent>
            </Menu>
          </Show>
          <Show when={props.activeTab === "terminal" && activeTermState() === "disconnected"}>
            <Button
              variant="pill"
              size="xs"
              class="me-1 h-6 min-h-0 gap-1 px-2 text-[11px] text-river-deep"
              onClick={() => termHandles.get(focusedTermID())?.reconnect()}
            >
              <Icon name="refresh" />
              <span>Restart</span>
            </Button>
          </Show>
          <Show when={props.activeTab === "terminal" && focusedTermID()}>
            <Button
              variant="icon"
              size="xs"
              aria-label="Search terminal"
              data-tip="Search terminal (⌘F)"
              data-tip-speed="quick"
              class={searchOpen() ? "bg-accent text-river-deep" : undefined}
              onClick={() => setSearchOpen((v) => !v)}
            >
              <Icon name="search" />
            </Button>
            <Show when={props.canWrite && props.attemptID}>
              <Button
                variant="icon"
                size="xs"
                aria-label={t("workspace.ideSplitTerminal")}
                data-tip={t("workspace.ideSplitTerminal")}
                data-tip-speed="quick"
                class={layout().rightID ? "bg-accent text-river-deep" : undefined}
                onClick={toggleSplitTerminal}
              >
                <Icon name="columns" />
              </Button>
            </Show>
            <Button
              variant="icon"
              size="xs"
              aria-label={t("workspace.ideClearTerminal")}
              data-tip={t("workspace.ideClearTerminal")}
              data-tip-speed="quick"
              onClick={() => termHandles.get(focusedTermID())?.clear()}
            >
              <Icon name="clear-all" />
            </Button>
          </Show>
          <Show when={props.activeTab === "terminal" && props.canWrite && props.attemptID}>
            <Button
              variant="icon"
              size="xs"
              aria-label={t("workspace.ideNewTerminal")}
              data-tip={t("workspace.ideNewTerminal")}
              data-tip-speed="quick"
              onClick={() => createTerminal()}
            >
              <Icon name="plus" />
            </Button>
          </Show>
          <Button
            variant="icon"
            size="xs"
            aria-label={
              props.maximized ? t("workspace.ideRestoreConsole") : t("workspace.ideMaximizeConsole")
            }
            data-tip={
              props.maximized ? t("workspace.ideRestoreConsole") : t("workspace.ideMaximizeConsole")
            }
            data-tip-speed="quick"
            onClick={() => props.onToggleMaximize()}
          >
            <Icon name={props.maximized ? "dock-window" : "expand-window"} />
          </Button>
          <Button
            variant="icon"
            size="xs"
            aria-label={t("common.close")}
            data-tip={t("common.close")}
            data-tip-speed="quick"
            onClick={() => props.onClose()}
          >
            <Icon name="close" />
          </Button>
        </div>
      </div>

      {/* Console Body */}
      <div class="min-h-0 flex-1 overflow-hidden">
        <Show when={props.activeTab === "problems"}>
          <div class="flex h-full min-h-0 flex-col">
            <Show when={props.diagnostics.length > 0}>
              <div class="flex flex-none items-center gap-1 border-b border-line-subtle px-2.5 py-1">
                {(["all", "error", "warning"] as const).map((kind) => (
                  <Button
                    variant="ghost"
                    size="xs"
                    class={`h-5 min-h-0 rounded-xs px-2 font-mono text-[10.5px] capitalize ${problemFilter() === kind ? "bg-accent text-river-deep" : "text-ink-muted"}`}
                    onClick={() => setProblemFilter(kind)}
                  >
                    {kind === "all"
                      ? `All (${props.diagnostics.length})`
                      : `${kind}s (${props.diagnostics.filter((d) => d.severity === kind).length})`}
                  </Button>
                ))}
              </div>
            </Show>
            <div class="min-h-0 flex-1 overflow-y-auto p-1">
              <Show
                when={keyedDiagnostics().length > 0}
                fallback={<p class="m-0 p-3 text-xs text-ink-faint">No problems detected.</p>}
              >
                <For each={keyedDiagnostics()} keyed={(d) => d._key}>
                  {(d) => (
                    <div class="group/diag flex w-full items-center gap-1 rounded-xs px-1 transition-colors hover:bg-row-hover">
                      <Button
                        variant="ghost"
                        size="xs"
                        class="flex min-w-0 flex-1 justify-start gap-2 rounded-xs px-1.5 py-1 text-left font-mono text-[11.5px] font-normal hover:bg-transparent"
                        onClick={() => props.onJumpDiagnostic(d().path, d().line, d().column)}
                      >
                        <span
                          class={[
                            "inline-flex flex-none items-center [&_svg]:size-3.5",
                            d().severity === "error"
                              ? "text-danger"
                              : d().severity === "warning"
                                ? "text-warning"
                                : "text-river-deep",
                          ]}
                        >
                          <Icon
                            name={
                              d().severity === "error"
                                ? "x-circle"
                                : d().severity === "warning"
                                  ? "warning"
                                  : "info"
                            }
                          />
                        </span>
                        <span class="min-w-0 flex-1 truncate text-ink">{d().message}</span>
                        <span class="flex-none text-[10.5px] tabular-nums text-ink-faint">
                          {d().path}:{d().line}:{d().column}
                        </span>
                      </Button>
                      <Show when={props.onFixDiagnostic}>
                        {(fix) => (
                          <Button
                            variant="icon"
                            size="xs"
                            class="size-6 min-h-0 min-w-0 flex-none rounded-pill text-ink-muted opacity-0 transition-opacity group-hover/diag:opacity-100 focus-visible:opacity-100 hover:text-river-deep"
                            aria-label={t("workspace.ideAgentFixDiagnostic")}
                            data-tip={t("workspace.ideAgentFixDiagnostic")}
                            onClick={() => fix()(d())}
                          >
                            <Icon name="agent" />
                          </Button>
                        )}
                      </Show>
                    </div>
                  )}
                </For>
              </Show>
            </div>
          </div>
        </Show>

        <Show when={props.activeTab === "services"}>
          <div class="grid h-full min-h-0 grid-cols-[minmax(8.5rem,11rem)_minmax(0,1fr)]">
            <div class="min-h-0 overflow-y-auto border-e border-line-subtle p-1.5">
              <For each={props.processes} keyed={(p) => p.name}>
                {(proc) => (
                  <Button
                    variant="ghost"
                    size="xs"
                    class={`flex w-full justify-between gap-2 rounded-xs px-2 py-1 text-left text-xs ${currentService()?.name === proc().name ? "bg-accent text-ink" : "text-ink-soft"}`}
                    onClick={() => {
                      stickToBottom = true;
                      setSelectedService(proc().name);
                    }}
                  >
                    <span class="truncate font-medium">{proc().label ?? proc().name}</span>
                    <span
                      class={[
                        "size-2 flex-none rounded-full",
                        proc().state === "running"
                          ? "bg-success"
                          : proc().state === "failed"
                            ? "bg-danger"
                            : "bg-ink-faint",
                      ]}
                    />
                  </Button>
                )}
              </For>
            </div>
            <div class="flex min-h-0 flex-col">
              <Show when={currentService()}>
                {(svc) => (
                  <>
                    <div class="flex flex-none flex-wrap items-center justify-between gap-2 border-b border-line-subtle px-2.5 py-1 text-xs">
                      <div class="flex min-w-0 items-center gap-2">
                        <span
                          class={[
                            "size-2 flex-none rounded-full",
                            svc().state === "running"
                              ? "bg-success"
                              : svc().state === "failed"
                                ? "bg-danger"
                                : "bg-ink-faint",
                          ]}
                        />
                        <strong class="truncate font-medium text-ink">
                          {svc().label ?? svc().name}
                        </strong>
                        <span class="font-mono text-[10.5px] text-ink-faint">
                          {svc().state}
                          {svc().exitCode !== undefined ? ` (exit ${svc().exitCode})` : ""}
                        </span>
                      </div>
                      <div class="flex flex-none items-center gap-1">
                        <Show when={serviceSpans().length > 0 ? props.onFixProcessLogs : undefined}>
                          {(fixLogs) => (
                            <Button
                              variant="ghost"
                              size="xs"
                              class="h-6 min-h-6 gap-1 px-2 text-xs text-river-deep"
                              data-tip={t("workspace.ideAgentFixLogs")}
                              onClick={() =>
                                fixLogs()(
                                  svc().label ?? svc().name,
                                  serviceSpans()
                                    .map((s) => s.text)
                                    .join("")
                                    .slice(-2_400),
                                )
                              }
                            >
                              <Icon name="agent" />
                              <span>{t("workspace.ideTabAgent")}</span>
                            </Button>
                          )}
                        </Show>
                        <Input
                          type="text"
                          aria-label="Filter service logs"
                          placeholder="Filter logs…"
                          class="h-6 w-32 rounded-xs border border-line-subtle bg-input px-1.5 font-mono text-[11px] text-ink outline-none focus:border-line-accent"
                          value={serviceFilter()}
                          onValueChange={setServiceFilter}
                        />
                        <Button
                          variant="icon"
                          size="xs"
                          aria-label="Copy logs"
                          data-tip="Copy logs"
                          data-tip-speed="quick"
                          onClick={() =>
                            void navigator.clipboard
                              ?.writeText(visibleServiceOutput())
                              .then(() => props.onNotice("Copied service logs.", "info"))
                              .catch(() => {})
                          }
                        >
                          <Icon name="copy" />
                        </Button>
                        <Button
                          variant="icon"
                          size="xs"
                          aria-label="Clear logs"
                          data-tip="Clear logs"
                          data-tip-speed="quick"
                          onClick={() =>
                            setClearedAtBytes((prev) => ({
                              ...prev,
                              [svc().name]: svc().totalBytes ?? svc().output.length,
                            }))
                          }
                        >
                          <Icon name="clear-all" />
                        </Button>
                        <Show when={svc().state === "running" && svc().name.startsWith("app")}>
                          <Button
                            variant="pill"
                            size="xs"
                            class="h-6 min-h-6 px-2 text-[11px]"
                            onClick={() =>
                              props.onOpenPreview(svc().name, svc().label ?? svc().name)
                            }
                          >
                            <span>{t("common.preview")}</span>
                            <Icon name="arrow-up-right" />
                          </Button>
                        </Show>
                        <Show when={props.canWrite}>
                          <Button
                            variant="ghost"
                            size="xs"
                            disabled={busyProcess() === svc().name}
                            class="h-6 min-h-6 px-2 text-[11px]"
                            onClick={() =>
                              void runServiceAction(
                                svc(),
                                svc().state === "stopped" || svc().state === "failed"
                                  ? "start"
                                  : "stop",
                              )
                            }
                          >
                            {svc().state === "stopped" || svc().state === "failed"
                              ? "Start"
                              : "Stop"}
                          </Button>
                          <Button
                            variant="ghost"
                            size="xs"
                            disabled={busyProcess() === svc().name}
                            class="h-6 min-h-6 px-2 text-[11px]"
                            onClick={() => void runServiceAction(svc(), "restart")}
                          >
                            Restart
                          </Button>
                        </Show>
                      </div>
                    </div>
                    <pre
                      ref={serviceLogEl}
                      onScroll={(e) => {
                        const el = e.currentTarget;
                        stickToBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
                      }}
                      class="m-0 min-h-0 flex-1 overflow-auto whitespace-pre-wrap p-3 font-mono text-[11.5px] leading-relaxed text-ink-soft"
                    >
                      <For each={serviceSpans()} keyed={(s) => s.key}>
                        {(span) => (
                          <span class={span().cls}>{renderLinkifiedText(span().text)}</span>
                        )}
                      </For>
                    </pre>
                  </>
                )}
              </Show>
              <Show when={!currentService()}>
                <p class="m-0 p-3 text-xs text-ink-faint">
                  {props.processStatus || "No workspace services declared."}
                </p>
              </Show>
            </div>
          </div>
        </Show>

        <div
          class="flex h-full min-h-0 divide-x divide-line-subtle overflow-hidden"
          style={{ background: terminalContainerBg() }}
          hidden={props.activeTab !== "terminal"}
        >
          <Show
            when={props.attemptID && terminals().length > 0}
            fallback={
              <p class="m-0 p-3 text-xs text-ink-faint">
                {props.attemptID
                  ? "Click + to open a Linux terminal."
                  : "Start the workspace to open a terminal."}
              </p>
            }
          >
            <For each={terminals()} keyed={(term) => term.id}>
              {(term) => {
                const isVis = () =>
                  props.open &&
                  props.activeTab === "terminal" &&
                  (layout().leftID === term().id || layout().rightID === term().id);
                return (
                  <XTermPane
                    client={props.client}
                    attemptID={props.attemptID as string}
                    terminalID={term().id}
                    theme={props.theme}
                    themeRevision={props.themeRevision}
                    searchOpen={searchOpen() && focusedTermID() === term().id}
                    initialCommand={term().initialCommand}
                    onHandle={(h) => {
                      if (h) termHandles.set(term().id, h);
                      else termHandles.delete(term().id);
                    }}
                    onRequestSearch={() => {
                      setLayout((prev) => ({ ...prev, focusedID: term().id }));
                      setSearchOpen(true);
                    }}
                    onCloseSearch={() => setSearchOpen(false)}
                    onTitleChange={(title) => updateTerminalTitle(term().id, title)}
                    onStateChange={(st) => setTermStates((prev) => ({ ...prev, [term().id]: st }))}
                    onOpenFileLink={(p, ln, col) => props.onJumpDiagnostic(p, ln, col)}
                    onFocus={() => setLayout((prev) => ({ ...prev, focusedID: term().id }))}
                    visible={isVis()}
                  />
                );
              }}
            </For>
          </Show>
        </div>
      </div>
    </div>
  );
}
