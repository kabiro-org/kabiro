import type { FitAddon } from "@xterm/addon-fit";
import type { SearchAddon } from "@xterm/addon-search";
import type { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { el } from "./kabiro-dom";
import * as rtCtx from "./kabiro-runtime-context";
import { type KabiroThemeMode, kabiroTerminalThemeForMode } from "./kabiro-theme";

type Ref = rtCtx.KabiroRuntimeReference;
type ThemeOpts = { accent?: string; transparent?: boolean };
export type StoredTerminal = { readonly id: string; readonly name: string };

const fetchXterm = () =>
  Promise.all([
    import("@xterm/xterm"),
    import("@xterm/addon-fit"),
    import("@xterm/addon-search"),
    import("@xterm/addon-web-links"),
  ]);
let xtermPromise: ReturnType<typeof fetchXterm> | undefined;
const loadXterm = () =>
  (xtermPromise ??= fetchXterm().catch((err) => {
    xtermPromise = undefined;
    throw err;
  }));

const keyOf = (rt: Ref) => `kabiro:terminals:${rt.attemptID}`;

export function readStoredTerminals(rt: Ref): StoredTerminal[] {
  try {
    const val = JSON.parse(localStorage.getItem(keyOf(rt)) ?? "[]") as unknown;
    return Array.isArray(val)
      ? val
          .filter(
            (i): i is StoredTerminal =>
              Boolean(i && typeof i === "object") &&
              typeof (i as StoredTerminal).id === "string" &&
              /^[a-zA-Z0-9_-]{1,64}$/.test((i as StoredTerminal).id) &&
              typeof (i as StoredTerminal).name === "string",
          )
          .slice(0, 8)
      : [];
  } catch {
    return [];
  }
}

export function writeStoredTerminals(
  rt: Ref,
  terminals: readonly StoredTerminal[],
  activeID?: string,
) {
  try {
    const k = keyOf(rt);
    localStorage.setItem(k, JSON.stringify(terminals));
    if (activeID) localStorage.setItem(`${k}:active`, activeID);
    else localStorage.removeItem(`${k}:active`);
  } catch {}
}

export function nextStoredTerminal(existing: readonly StoredTerminal[]): StoredTerminal {
  let i = existing.length + 1;
  while (existing.some((t) => t.name === `Terminal ${i}`)) i++;
  return { id: crypto.randomUUID().replaceAll("-", ""), name: `Terminal ${i}` };
}

export const resolveTerminalThemeOptions = (): ThemeOpts => ({
  accent:
    getComputedStyle(document.documentElement).getPropertyValue("--kabiro-accent").trim() ||
    undefined,
  transparent:
    document.documentElement.dataset.kabiroEmbedded === "true" &&
    !window.matchMedia?.("(prefers-reduced-transparency: reduce)").matches,
});

export async function closeKabiroTerminalSession(rt: Ref, id: string) {
  const path = rtCtx.kabiroTerminalClosePath(rt, id);
  if (!path) throw new Error("Terminal context is unavailable");
  if (!(await fetch(path, { method: "DELETE", credentials: "same-origin" })).ok)
    throw new Error("Terminal could not be closed");
}

const isShortcut = (e: KeyboardEvent, key: string) =>
  !e.altKey &&
  e.key.toLowerCase() === key &&
  ((e.metaKey && !e.ctrlKey && !e.shiftKey) || (e.ctrlKey && e.shiftKey && !e.metaKey));
const sBtn = (g: string, title: string, label: string, click: () => void) =>
  el(
    "button",
    {
      type: "button",
      class: "kabiro-terminal-search-btn",
      title,
      "aria-label": label,
      on: { click },
    },
    g,
  );
const resizePayload = (columns: number, rows: number) =>
  JSON.stringify({ type: "resize", columns: Math.max(2, columns), rows: Math.max(1, rows) });

export class TerminalView {
  #term?: Terminal;
  #fit?: FitAddon;
  #search?: SearchAddon;
  #socket?: WebSocket;
  #ro?: ResizeObserver;
  #subs: Array<{ dispose(): void }> = [];
  #pendingFocus = false;
  #disposed = false;
  #closing = false;
  readonly #queued: string[] = [];
  readonly #reconnect = rtCtx.createReconnectTimer({
    baseMs: 1_000,
    maxMs: 15_000,
    maxAttempts: 20,
  });
  readonly #screen = el("div", "kabiro-terminal-screen");
  readonly #input = el("input", {
    type: "search",
    class: "kabiro-terminal-search-input",
    placeholder: "Find in terminal…",
    "aria-label": "Find in terminal",
    on: {
      input: () =>
        this.#input.value
          ? this.#search?.findNext(this.#input.value, { incremental: true })
          : this.#search?.clearDecorations(),
      keydown: (e) => {
        if (!isShortcut(e, "f") && e.key !== "Escape" && e.key !== "Enter") return;
        e.preventDefault();
        e.stopPropagation();
        if (e.key === "Escape") this.closeSearch();
        else if (e.key === "Enter")
          this.#search?.[e.shiftKey ? "findPrevious" : "findNext"](this.#input.value);
        else this.#input.select();
      },
    },
  });
  readonly #searchBar: HTMLElement;
  readonly host: HTMLElement;

  constructor(
    readonly id: string,
    readonly runtime: Ref,
    styles: CSSStyleDeclaration,
    private mode: KabiroThemeMode,
    private opts?: ThemeOpts,
  ) {
    this.#searchBar = el(
      "div",
      {
        class: "kabiro-terminal-search",
        hidden: true,
        role: "search",
        "aria-label": "Find in terminal",
      },
      this.#input,
      sBtn("↑", "Previous match (Shift+Enter)", "Previous match", () =>
        this.#search?.findPrevious(this.#input.value),
      ),
      sBtn("↓", "Next match (Enter)", "Next match", () =>
        this.#search?.findNext(this.#input.value),
      ),
      sBtn("×", "Close search (Esc)", "Close search", () => this.closeSearch()),
    );
    this.host = el(
      "div",
      { class: "kabiro-terminal-host", hidden: true },
      this.#searchBar,
      this.#screen,
    );
    const font =
      styles.getPropertyValue("--theia-code-font-family").trim() ||
      "IBM Plex Mono, ui-monospace, monospace";
    void this.#init(font);
  }

  async #init(fontFamily: string) {
    const [{ Terminal }, { FitAddon }, { SearchAddon }, { WebLinksAddon }] = await loadXterm();
    if (this.#disposed) return;
    const term = new Terminal({
      allowTransparency: Boolean(this.opts?.transparent),
      disableStdin: true,
      convertEol: false,
      cursorBlink: true,
      cursorStyle: "bar",
      cursorInactiveStyle: "outline",
      macOptionIsMeta: true,
      scrollOnUserInput: true,
      smoothScrollDuration: 120,
      fontFamily,
      fontSize: 13,
      lineHeight: 1.35,
      scrollback: 10_000,
      theme: kabiroTerminalThemeForMode(this.mode, this.opts),
    });
    const [fit, search] = [new FitAddon(), new SearchAddon()];
    term.loadAddon(fit);
    term.loadAddon(search);
    term.loadAddon(
      new WebLinksAddon((_ev, uri) => {
        try {
          const u = new URL(uri);
          if (u.protocol === "http:" || u.protocol === "https:")
            window.open(u.href, "_blank", "noopener,noreferrer");
        } catch {}
      }),
    );
    term.attachCustomKeyEventHandler((e) => {
      if (e.type !== "keydown" || e.altKey) return true;
      if (isShortcut(e, "f") || isShortcut(e, "k")) {
        e.preventDefault();
        if (isShortcut(e, "f")) this.openSearch();
        else this.clear();
        return false;
      }
      const key = e.key.toLowerCase();
      if (e.ctrlKey && e.shiftKey && !e.metaKey && key === "c") {
        e.preventDefault();
        const sel = term.hasSelection() ? term.getSelection() : "";
        if (sel) void navigator.clipboard?.writeText(sel).catch(() => {});
        return false;
      }
      return !(e.metaKey && !e.ctrlKey && !e.shiftKey && key === "c" && term.hasSelection());
    });
    this.#term = term;
    this.#fit = fit;
    this.#search = search;
    term.open(this.#screen);
    term.write("Connecting to the workspace terminal...\r\n");
    for (const chunk of this.#queued) term.write(chunk);
    this.#queued.length = 0;

    const enc = new TextEncoder();
    const send = (payload: string | BufferSource) => {
      if (
        this.host.dataset.connectionState === "connected" &&
        this.#socket?.readyState === WebSocket.OPEN
      )
        this.#socket.send(payload);
    };
    this.#subs = [
      term.onData((d) => send(enc.encode(d))),
      term.onResize(({ cols, rows }) => send(resizePayload(cols, rows))),
    ];
    this.#ro = new ResizeObserver(() => {
      if (!this.host.hidden && this.#screen.clientWidth > 0 && this.#screen.clientHeight > 0)
        fit.fit();
    });
    this.#ro.observe(this.#screen);
    if (!this.host.hidden) queueMicrotask(() => fit.fit());
    if (this.#pendingFocus) {
      this.#pendingFocus = false;
      term.focus();
    }
    this.#connect();
  }

  openSearch() {
    if (this.#disposed || !this.#term || !this.#search) return;
    this.#searchBar.hidden = false;
    const sel = this.#term.getSelection().trim();
    if (sel && !sel.includes("\n")) this.#input.value = sel;
    this.#input.focus();
    this.#input.select();
    if (this.#input.value) this.#search.findNext(this.#input.value);
  }
  closeSearch() {
    if (this.#disposed) return;
    this.#searchBar.hidden = true;
    this.#search?.clearDecorations();
    this.#term?.focus();
  }
  setTheme(mode: KabiroThemeMode, opts?: ThemeOpts) {
    this.mode = mode;
    this.opts = opts;
    if (this.#term) this.#term.options.theme = kabiroTerminalThemeForMode(mode, opts);
  }
  write(data: string) {
    if (!this.#disposed) this.#term ? this.#term.write(data) : this.#queued.push(data);
  }
  clear = () => this.#term?.clear();
  cancelClose = () => {
    this.#closing = false;
  };
  beginClose() {
    if (this.#disposed || this.#closing) return false;
    this.#closing = true;
    return true;
  }
  show(visible: boolean) {
    if (this.host.hidden === !visible) return;
    this.host.hidden = !visible;
    if (!visible && !this.#searchBar.hidden) {
      this.#searchBar.hidden = true;
      this.#search?.clearDecorations();
    }
    if (visible) queueMicrotask(() => this.#fit?.fit());
  }
  focus() {
    if (this.#term) this.#term.focus();
    else this.#pendingFocus = true;
  }
  dispose() {
    this.#disposed = true;
    this.#pendingFocus = false;
    this.#queued.length = 0;
    this.#reconnect.cancel();
    for (const d of this.#subs) d.dispose();
    this.#subs = [];
    this.#ro?.disconnect();
    if (this.#socket && this.#socket.readyState < WebSocket.CLOSING)
      this.#socket.close(1000, "Terminal detached");
    this.#term?.dispose();
    this.#socket = this.#term = this.#fit = this.#search = undefined;
    this.host.remove();
  }
  reconnect() {
    if (
      this.#disposed ||
      this.#closing ||
      !this.#term ||
      this.host.dataset.connectionState !== "disconnected"
    )
      return;
    this.#reconnect.reset();
    this.#term.write("\r\nReconnecting to terminal...\r\n");
    this.#connect();
  }

  #setState(state: string, busy: boolean, disableStdin: boolean) {
    this.host.dataset.connectionState = state;
    this.host.setAttribute("aria-busy", String(busy));
    if (this.#term) this.#term.options.disableStdin = disableStdin;
  }

  #connect() {
    const term = this.#term;
    const path = rtCtx.kabiroTerminalPath(this.runtime, this.id);
    if (!path || this.#disposed || !term) return;
    this.#reconnect.cancel();
    this.#setState("connecting", true, true);
    const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
    const socket = new WebSocket(`${proto}//${window.location.host}${path}`);
    socket.binaryType = "arraybuffer";
    const active = () => this.#socket === socket && !this.#disposed;
    socket.onopen = () => {
      if (!active()) return;
      this.#reconnect.reset();
      term.reset();
      if (!this.host.hidden) this.#fit?.fit();
      socket.send(resizePayload(term.cols, term.rows));
    };
    socket.onmessage = (ev) => {
      if (!active()) return;
      if (ev.data === '{"type":"terminal-ready"}') {
        if (this.host.dataset.connectionState === "connected") return;
        this.#setState("connected", false, false);
        if (!this.host.hidden) this.#fit?.fit();
      } else
        term.write(typeof ev.data === "string" ? ev.data : new Uint8Array(ev.data as ArrayBuffer));
    };
    socket.onclose = (ev) => {
      if (!active()) return;
      this.#setState("disconnected", true, true);
      if (this.#closing) return;
      if ([1000, 1008, 1012].includes(ev.code)) {
        term.write("\r\nThis workspace session disconnected. Select Terminal to reconnect.\r\n");
        return void rtCtx.kabiroRuntimeContext.refresh(this.runtime);
      }
      const delayMs = this.#reconnect.schedule(() => this.#connect());
      if (delayMs === null) {
        this.host.setAttribute("aria-busy", "false");
        return term.write(
          "\r\nDisconnected from workspace terminal after repeated reconnect attempts. Select Terminal to reconnect.\r\n",
        );
      }
      term.write(`\r\nReconnecting to terminal in ${Math.round(delayMs / 1_000)}s...\r\n`);
    };
    this.#socket = socket;
  }
}
