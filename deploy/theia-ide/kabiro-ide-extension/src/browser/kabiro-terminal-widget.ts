import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { el } from "./kabiro-dom";
import {
  createReconnectTimer,
  type KabiroRuntimeReference,
  kabiroRuntimeContext,
  kabiroTerminalClosePath,
  kabiroTerminalPath,
} from "./kabiro-runtime-context";
import { type KabiroThemeMode, kabiroTerminalThemeForMode } from "./kabiro-theme";

export type StoredTerminal = { readonly id: string; readonly name: string };

const storageKey = (rt: KabiroRuntimeReference) => `kabiro:terminals:${rt.attemptID}`;

export function readStoredTerminals(rt: KabiroRuntimeReference): StoredTerminal[] {
  try {
    const val = JSON.parse(localStorage.getItem(storageKey(rt)) ?? "[]") as unknown;
    if (!Array.isArray(val)) return [];
    return val
      .filter(
        (i): i is StoredTerminal =>
          typeof i === "object" &&
          i !== null &&
          typeof (i as StoredTerminal).id === "string" &&
          /^[a-zA-Z0-9_-]{1,64}$/.test((i as StoredTerminal).id) &&
          typeof (i as StoredTerminal).name === "string",
      )
      .slice(0, 8);
  } catch {
    return [];
  }
}

export function writeStoredTerminals(
  rt: KabiroRuntimeReference,
  terminals: readonly StoredTerminal[],
  activeID?: string,
) {
  try {
    const key = storageKey(rt);
    localStorage.setItem(key, JSON.stringify(terminals));
    if (activeID) localStorage.setItem(`${key}:active`, activeID);
    else localStorage.removeItem(`${key}:active`);
  } catch {}
}

export function nextStoredTerminal(existing: readonly StoredTerminal[]): StoredTerminal {
  let i = existing.length + 1;
  while (existing.some((t) => t.name === `Terminal ${i}`)) i++;
  return { id: crypto.randomUUID().replaceAll("-", ""), name: `Terminal ${i}` };
}

export const resolveTerminalThemeOptions = () => ({
  accent:
    getComputedStyle(document.documentElement).getPropertyValue("--kabiro-accent").trim() ||
    undefined,
  transparent:
    document.documentElement.dataset.kabiroEmbedded === "true" &&
    !window.matchMedia?.("(prefers-reduced-transparency: reduce)").matches,
});

export async function closeKabiroTerminalSession(
  rt: KabiroRuntimeReference,
  id: string,
): Promise<void> {
  const path = kabiroTerminalClosePath(rt, id);
  if (!path) throw new Error("Terminal context is unavailable");
  const res = await fetch(path, { method: "DELETE", credentials: "same-origin" });
  if (!res.ok) throw new Error("Terminal could not be closed");
}

function isShortcut(e: KeyboardEvent, key: string) {
  if (e.altKey || e.key.toLowerCase() !== key) return false;
  return (e.metaKey && !e.ctrlKey && !e.shiftKey) || (e.ctrlKey && e.shiftKey && !e.metaKey);
}

const searchBtn = (glyph: string, title: string, label: string, click: () => void) =>
  el(
    "button",
    {
      type: "button",
      class: "kabiro-terminal-search-btn",
      title,
      "aria-label": label,
      on: { click },
    },
    glyph,
  );

export class TerminalView {
  readonly terminal: Terminal;
  readonly fit = new FitAddon();
  readonly search = new SearchAddon();
  readonly #screen = el("div", "kabiro-terminal-screen");
  readonly #searchInput = el("input", {
    type: "search",
    class: "kabiro-terminal-search-input",
    placeholder: "Find in terminal…",
    "aria-label": "Find in terminal",
    on: {
      input: () =>
        this.#searchInput.value
          ? this.search.findNext(this.#searchInput.value, { incremental: true })
          : this.search.clearDecorations(),
      keydown: (e) => {
        if (isShortcut(e, "f")) {
          e.preventDefault();
          e.stopPropagation();
          this.#searchInput.select();
        } else if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          this.closeSearch();
        } else if (e.key === "Enter") {
          e.preventDefault();
          e.stopPropagation();
          this.#find(e.shiftKey ? "prev" : "next");
        }
      },
    },
  });
  readonly #searchBar = el(
    "div",
    {
      class: "kabiro-terminal-search",
      hidden: true,
      role: "search",
      "aria-label": "Find in terminal",
    },
    this.#searchInput,
    searchBtn("↑", "Previous match (Shift+Enter)", "Previous match", () => this.#find("prev")),
    searchBtn("↓", "Next match (Enter)", "Next match", () => this.#find("next")),
    searchBtn("×", "Close search (Esc)", "Close search", () => this.closeSearch()),
  );
  readonly host = el(
    "div",
    { class: "kabiro-terminal-host", hidden: true },
    this.#searchBar,
    this.#screen,
  );
  #socket: WebSocket | undefined;
  #resizeObserver: ResizeObserver;
  #inputDisposable: { dispose(): void };
  #resizeDisposable: { dispose(): void };
  readonly #reconnect = createReconnectTimer({ baseMs: 1_000, maxMs: 15_000, maxAttempts: 20 });
  #disposed = false;
  #closing = false;

  constructor(
    readonly id: string,
    readonly runtime: KabiroRuntimeReference,
    styles: CSSStyleDeclaration,
    themeMode: KabiroThemeMode,
    themeOptions?: { accent?: string; transparent?: boolean },
  ) {
    this.terminal = new Terminal({
      allowTransparency: Boolean(themeOptions?.transparent),
      disableStdin: true,
      convertEol: false,
      cursorBlink: true,
      cursorStyle: "bar",
      cursorInactiveStyle: "outline",
      macOptionIsMeta: true,
      scrollOnUserInput: true,
      smoothScrollDuration: 120,
      fontFamily:
        styles.getPropertyValue("--theia-code-font-family").trim() ||
        "IBM Plex Mono, ui-monospace, monospace",
      fontSize: 13,
      lineHeight: 1.35,
      scrollback: 10_000,
      theme: kabiroTerminalThemeForMode(themeMode, themeOptions),
    });
    this.terminal.loadAddon(this.fit);
    this.terminal.loadAddon(this.search);
    this.terminal.loadAddon(
      new WebLinksAddon((_ev, uri) => {
        try {
          const parsed = new URL(uri);
          if (parsed.protocol === "http:" || parsed.protocol === "https:")
            window.open(parsed.href, "_blank", "noopener,noreferrer");
        } catch {}
      }),
    );
    this.terminal.attachCustomKeyEventHandler((e) => {
      if (e.type !== "keydown" || e.altKey) return true;
      if (isShortcut(e, "f")) {
        e.preventDefault();
        this.openSearch();
        return false;
      }
      if (isShortcut(e, "k")) {
        e.preventDefault();
        this.clear();
        return false;
      }
      const key = e.key.toLowerCase();
      if (e.ctrlKey && e.shiftKey && !e.metaKey && key === "c") {
        e.preventDefault();
        const sel = this.terminal.hasSelection() ? this.terminal.getSelection() : "";
        if (sel) void navigator.clipboard?.writeText(sel).catch(() => {});
        return false;
      }
      return !(
        e.metaKey &&
        !e.ctrlKey &&
        !e.shiftKey &&
        key === "c" &&
        this.terminal.hasSelection()
      );
    });
    this.terminal.open(this.#screen);
    this.terminal.write("Connecting to the workspace terminal...\r\n");
    const enc = new TextEncoder();
    const send = (payload: string | BufferSource) => {
      if (
        this.host.dataset.connectionState === "connected" &&
        this.#socket?.readyState === WebSocket.OPEN
      )
        this.#socket.send(payload);
    };
    this.#inputDisposable = this.terminal.onData((data) => send(enc.encode(data)));
    this.#resizeDisposable = this.terminal.onResize(({ cols, rows }) =>
      send(JSON.stringify({ type: "resize", columns: cols, rows })),
    );
    this.#resizeObserver = new ResizeObserver(() => {
      if (!this.host.hidden && this.#screen.clientWidth > 0 && this.#screen.clientHeight > 0)
        this.fit.fit();
    });
    this.#resizeObserver.observe(this.#screen);
    this.#connect();
  }

  #find(dir: "prev" | "next") {
    const term = this.#searchInput.value;
    if (!term) return;
    if (dir === "prev") this.search.findPrevious(term);
    else this.search.findNext(term);
  }
  openSearch() {
    if (this.#disposed) return;
    this.#searchBar.hidden = false;
    const sel = this.terminal.getSelection().trim();
    if (sel && !sel.includes("\n")) this.#searchInput.value = sel;
    this.#searchInput.focus();
    this.#searchInput.select();
    if (this.#searchInput.value) this.search.findNext(this.#searchInput.value);
  }
  closeSearch() {
    if (this.#disposed) return;
    this.#searchBar.hidden = true;
    this.search.clearDecorations();
    this.terminal.focus();
  }
  setTheme(mode: KabiroThemeMode, opts?: { accent?: string; transparent?: boolean }) {
    this.terminal.options.theme = kabiroTerminalThemeForMode(mode, opts);
  }
  clear() {
    this.terminal.clear();
  }
  show(visible: boolean) {
    if (this.host.hidden === !visible) return;
    this.host.hidden = !visible;
    if (!visible && !this.#searchBar.hidden) {
      this.#searchBar.hidden = true;
      this.search.clearDecorations();
    }
    if (visible) queueMicrotask(() => this.fit.fit());
  }
  focus() {
    this.terminal.focus();
  }
  beginClose() {
    if (this.#disposed || this.#closing) return false;
    this.#closing = true;
    return true;
  }
  cancelClose() {
    this.#closing = false;
  }
  dispose() {
    this.#disposed = true;
    this.#reconnect.cancel();
    this.#inputDisposable.dispose();
    this.#resizeDisposable.dispose();
    this.#resizeObserver.disconnect();
    if (this.#socket && this.#socket.readyState < WebSocket.CLOSING)
      this.#socket.close(1000, "Terminal detached");
    this.#socket = undefined;
    this.terminal.dispose();
    this.host.remove();
  }
  reconnect() {
    if (this.#disposed || this.#closing || this.host.dataset.connectionState !== "disconnected")
      return;
    this.#reconnect.reset();
    this.terminal.write("\r\nReconnecting to terminal...\r\n");
    this.#connect();
  }
  #connect() {
    const path = kabiroTerminalPath(this.runtime, this.id);
    if (!path || this.#disposed) return;
    this.#reconnect.cancel();
    this.host.dataset.connectionState = "connecting";
    this.host.setAttribute("aria-busy", "true");
    this.terminal.options.disableStdin = true;
    const socket = new WebSocket(
      `${window.location.protocol === "https:" ? "wss:" : "ws:"}//${window.location.host}${path}`,
    );
    socket.binaryType = "arraybuffer";
    socket.addEventListener("open", () => {
      if (this.#socket !== socket || this.#disposed) return;
      this.#reconnect.reset();
      this.terminal.reset();
      if (!this.host.hidden) this.fit.fit();
      socket.send(
        JSON.stringify({
          type: "resize",
          columns: Math.max(2, this.terminal.cols),
          rows: Math.max(1, this.terminal.rows),
        }),
      );
    });
    socket.addEventListener("message", (event) => {
      if (this.#socket !== socket || this.#disposed) return;
      if (event.data === '{"type":"terminal-ready"}') {
        if (this.host.dataset.connectionState === "connected") return;
        this.host.dataset.connectionState = "connected";
        this.host.setAttribute("aria-busy", "false");
        this.terminal.options.disableStdin = false;
        if (!this.host.hidden) this.fit.fit();
      } else if (typeof event.data === "string") this.terminal.write(event.data);
      else this.terminal.write(new Uint8Array(event.data as ArrayBuffer));
    });
    socket.addEventListener("close", (event) => {
      if (this.#socket !== socket || this.#disposed) return;
      this.host.dataset.connectionState = "disconnected";
      this.host.setAttribute("aria-busy", "true");
      this.terminal.options.disableStdin = true;
      if (this.#closing) return;
      if ([1000, 1008, 1012].includes(event.code)) {
        this.terminal.write(
          "\r\nThis workspace session disconnected. Select Terminal to reconnect.\r\n",
        );
        kabiroRuntimeContext.refresh(this.runtime);
        return;
      }
      if (this.#disposed || event.code === 1000) return;
      const delayMs = this.#reconnect.schedule(() => this.#connect());
      if (delayMs === null) {
        this.host.setAttribute("aria-busy", "false");
        this.terminal.write(
          "\r\nDisconnected from workspace terminal after repeated reconnect attempts. Select Terminal to reconnect.\r\n",
        );
        return;
      }
      this.terminal.write(`\r\nReconnecting to terminal in ${Math.round(delayMs / 1_000)}s...\r\n`);
    });
    this.#socket = socket;
  }
}
