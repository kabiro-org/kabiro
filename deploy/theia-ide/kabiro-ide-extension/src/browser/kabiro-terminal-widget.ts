import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import {
  type KabiroRuntimeReference,
  kabiroRuntimeContext,
  kabiroTerminalClosePath,
  kabiroTerminalPath,
} from "./kabiro-runtime-context";
import { type KabiroThemeMode, kabiroTerminalThemeForMode } from "./kabiro-theme";

export type StoredTerminal = {
  readonly id: string;
  readonly name: string;
};

export function terminalStorageKey(runtime: KabiroRuntimeReference) {
  return `kabiro:terminals:${runtime.attemptID}`;
}

export function readStoredTerminals(runtime: KabiroRuntimeReference): StoredTerminal[] {
  try {
    const value = JSON.parse(localStorage.getItem(terminalStorageKey(runtime)) ?? "[]") as unknown;
    if (!Array.isArray(value)) return [];
    return value
      .filter(
        (item): item is StoredTerminal =>
          typeof item === "object" &&
          item !== null &&
          typeof (item as StoredTerminal).id === "string" &&
          /^[a-zA-Z0-9_-]{1,64}$/.test((item as StoredTerminal).id) &&
          typeof (item as StoredTerminal).name === "string",
      )
      .slice(0, 8);
  } catch {
    return [];
  }
}

export function writeStoredTerminals(
  runtime: KabiroRuntimeReference,
  terminals: readonly StoredTerminal[],
  activeID?: string,
) {
  try {
    localStorage.setItem(terminalStorageKey(runtime), JSON.stringify(terminals));
    if (activeID) localStorage.setItem(`${terminalStorageKey(runtime)}:active`, activeID);
    else localStorage.removeItem(`${terminalStorageKey(runtime)}:active`);
  } catch {
    /* Storage failure must not prevent use of a live terminal. */
  }
}

export async function closeKabiroTerminalSession(
  runtime: KabiroRuntimeReference,
  id: string,
): Promise<void> {
  const path = kabiroTerminalClosePath(runtime, id);
  if (!path) throw new Error("Terminal context is unavailable");
  const response = await fetch(path, { method: "DELETE", credentials: "same-origin" });
  if (!response.ok) throw new Error("Terminal could not be closed");
}

const TERMINAL_RECONNECT_BASE_MS = 1_000;
const TERMINAL_RECONNECT_MAX_MS = 15_000;
const TERMINAL_RECONNECT_MAX_ATTEMPTS = 20;

export class TerminalView {
  readonly host = document.createElement("div");
  readonly terminal: Terminal;
  readonly fit = new FitAddon();
  readonly search = new SearchAddon();
  readonly #screen = document.createElement("div");
  readonly #searchBar = document.createElement("div");
  readonly #searchInput = document.createElement("input");
  #socket: WebSocket | undefined;
  #resizeObserver: ResizeObserver;
  #inputDisposable: { dispose(): void };
  #resizeDisposable: { dispose(): void };
  #reconnectTimer: number | undefined;
  #reconnectAttempt = 0;
  #disposed = false;
  #closing = false;

  constructor(
    readonly id: string,
    readonly runtime: KabiroRuntimeReference,
    styles: CSSStyleDeclaration,
    themeMode: KabiroThemeMode,
    themeOptions?: { accent?: string; transparent?: boolean },
  ) {
    this.host.className = "kabiro-terminal-host";
    this.host.hidden = true;
    this.#screen.className = "kabiro-terminal-screen";
    this.#buildSearchBar();
    this.host.append(this.#searchBar, this.#screen);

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
      new WebLinksAddon((_event, uri) => {
        try {
          const parsed = new URL(uri);
          if (parsed.protocol === "http:" || parsed.protocol === "https:") {
            window.open(parsed.href, "_blank", "noopener,noreferrer");
          }
        } catch {
          /* Ignore malformed links inside terminal output. */
        }
      }),
    );
    this.terminal.attachCustomKeyEventHandler((event) => {
      if (event.type !== "keydown" || event.altKey) return true;
      const key = event.key.toLowerCase();
      const isCmdOnly = event.metaKey && !event.ctrlKey && !event.shiftKey;
      const isCtrlShift = event.ctrlKey && event.shiftKey && !event.metaKey;
      if ((isCmdOnly || isCtrlShift) && key === "f") {
        event.preventDefault();
        this.openSearch();
        return false;
      }
      if ((isCmdOnly || isCtrlShift) && key === "k") {
        event.preventDefault();
        this.clear();
        return false;
      }
      if (isCtrlShift && key === "c") {
        // Never fall through to SIGINT (\x03) on Ctrl+Shift+C.
        event.preventDefault();
        if (this.terminal.hasSelection()) {
          const selected = this.terminal.getSelection();
          if (selected && navigator.clipboard?.writeText) {
            void navigator.clipboard.writeText(selected).catch(() => {});
          }
        }
        return false;
      }
      if (isCmdOnly && key === "c" && this.terminal.hasSelection()) {
        // Let the browser's native copy handle selection (works in non-secure/iframe contexts).
        return false;
      }
      return true;
    });
    this.terminal.open(this.#screen);
    this.terminal.write("Connecting to the workspace terminal...\r\n");
    const encoder = new TextEncoder();
    this.#inputDisposable = this.terminal.onData((data) => {
      if (
        this.host.dataset.connectionState === "connected" &&
        this.#socket?.readyState === WebSocket.OPEN
      ) {
        this.#socket.send(encoder.encode(data));
      }
    });
    this.#resizeDisposable = this.terminal.onResize(({ cols, rows }) => {
      if (
        this.host.dataset.connectionState === "connected" &&
        this.#socket?.readyState === WebSocket.OPEN
      ) {
        this.#socket.send(JSON.stringify({ type: "resize", columns: cols, rows }));
      }
    });
    this.#resizeObserver = new ResizeObserver(() => {
      if (!this.host.hidden && this.#screen.clientWidth > 0 && this.#screen.clientHeight > 0)
        this.fit.fit();
    });
    this.#resizeObserver.observe(this.#screen);
    this.#connect();
  }

  #buildSearchBar() {
    this.#searchBar.className = "kabiro-terminal-search";
    this.#searchBar.hidden = true;
    this.#searchBar.setAttribute("role", "search");
    this.#searchBar.setAttribute("aria-label", "Find in terminal");

    this.#searchInput.type = "search";
    this.#searchInput.className = "kabiro-terminal-search-input";
    this.#searchInput.placeholder = "Find in terminal…";
    this.#searchInput.setAttribute("aria-label", "Find in terminal");
    this.#searchInput.addEventListener("input", () => {
      const term = this.#searchInput.value;
      if (term) this.search.findNext(term, { incremental: true });
      else this.search.clearDecorations();
    });
    this.#searchInput.addEventListener("keydown", (event) => {
      const key = event.key.toLowerCase();
      if (
        !event.altKey &&
        key === "f" &&
        ((event.metaKey && !event.ctrlKey && !event.shiftKey) ||
          (event.ctrlKey && event.shiftKey && !event.metaKey))
      ) {
        event.preventDefault();
        event.stopPropagation();
        this.#searchInput.select();
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        this.closeSearch();
        return;
      }
      if (event.key === "Enter") {
        event.preventDefault();
        event.stopPropagation();
        const term = this.#searchInput.value;
        if (!term) return;
        if (event.shiftKey) this.search.findPrevious(term);
        else this.search.findNext(term);
      }
    });

    const prev = document.createElement("button");
    prev.type = "button";
    prev.className = "kabiro-terminal-search-btn";
    prev.textContent = "↑";
    prev.title = "Previous match (Shift+Enter)";
    prev.setAttribute("aria-label", "Previous match");
    prev.addEventListener("click", () => {
      if (this.#searchInput.value) this.search.findPrevious(this.#searchInput.value);
    });

    const next = document.createElement("button");
    next.type = "button";
    next.className = "kabiro-terminal-search-btn";
    next.textContent = "↓";
    next.title = "Next match (Enter)";
    next.setAttribute("aria-label", "Next match");
    next.addEventListener("click", () => {
      if (this.#searchInput.value) this.search.findNext(this.#searchInput.value);
    });

    const close = document.createElement("button");
    close.type = "button";
    close.className = "kabiro-terminal-search-btn";
    close.textContent = "×";
    close.title = "Close search (Esc)";
    close.setAttribute("aria-label", "Close search");
    close.addEventListener("click", () => this.closeSearch());

    this.#searchBar.append(this.#searchInput, prev, next, close);
  }

  openSearch() {
    if (this.#disposed) return;
    this.#searchBar.hidden = false;
    const selected = this.terminal.getSelection().trim();
    if (selected && !selected.includes("\n")) this.#searchInput.value = selected;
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

  setTheme(mode: KabiroThemeMode, options?: { accent?: string; transparent?: boolean }) {
    this.terminal.options.theme = kabiroTerminalThemeForMode(mode, options);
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
    if (this.#reconnectTimer !== undefined) {
      window.clearTimeout(this.#reconnectTimer);
      this.#reconnectTimer = undefined;
    }
    this.#inputDisposable.dispose();
    this.#resizeDisposable.dispose();
    this.#resizeObserver.disconnect();
    if (this.#socket && this.#socket.readyState < WebSocket.CLOSING) {
      this.#socket.close(1000, "Terminal detached");
    }
    this.#socket = undefined;
    this.terminal.dispose();
    this.host.remove();
  }

  reconnect() {
    if (this.#disposed || this.#closing) return;
    if (this.host.dataset.connectionState !== "disconnected") return;
    if (this.#reconnectTimer !== undefined) {
      window.clearTimeout(this.#reconnectTimer);
      this.#reconnectTimer = undefined;
    }
    this.#reconnectAttempt = 0;
    this.terminal.write("\r\nReconnecting to terminal...\r\n");
    this.#connect();
  }

  #connect() {
    const path = kabiroTerminalPath(this.runtime, this.id);
    if (!path || this.#disposed) return;
    if (this.#reconnectTimer !== undefined) {
      window.clearTimeout(this.#reconnectTimer);
      this.#reconnectTimer = undefined;
    }
    this.host.dataset.connectionState = "connecting";
    this.host.setAttribute("aria-busy", "true");
    this.terminal.options.disableStdin = true;
    const socket = new WebSocket(
      `${window.location.protocol === "https:" ? "wss:" : "ws:"}//${window.location.host}${path}`,
    );
    socket.binaryType = "arraybuffer";
    socket.addEventListener("open", () => {
      if (this.#socket !== socket || this.#disposed) return;
      this.#reconnectAttempt = 0;
      // Clear connection copy before any PTY output; the ACK alone enables input.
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
      // Deleting this session closes its socket before the HTTP result can arrive.
      // That is not a compute disconnect and must not rebuild the active view.
      if (this.#closing) return;
      if ([1000, 1008, 1012].includes(event.code)) {
        this.terminal.write(
          "\r\nThis workspace session disconnected. Select Terminal to reconnect.\r\n",
        );
        kabiroRuntimeContext.refresh(this.runtime);
        return;
      }
      if (this.#disposed || event.code === 1000) return;
      if (this.#reconnectAttempt >= TERMINAL_RECONNECT_MAX_ATTEMPTS) {
        this.host.setAttribute("aria-busy", "false");
        this.terminal.write(
          "\r\nDisconnected from workspace terminal after repeated reconnect attempts. Select Terminal to reconnect.\r\n",
        );
        return;
      }
      const delayMs = Math.min(
        TERMINAL_RECONNECT_BASE_MS * 2 ** Math.min(this.#reconnectAttempt, 4),
        TERMINAL_RECONNECT_MAX_MS,
      );
      this.#reconnectAttempt += 1;
      const delaySec = Math.round(delayMs / 1_000);
      this.terminal.write(`\r\nReconnecting to terminal in ${delaySec}s...\r\n`);
      if (this.#reconnectTimer !== undefined) window.clearTimeout(this.#reconnectTimer);
      this.#reconnectTimer = window.setTimeout(() => {
        this.#reconnectTimer = undefined;
        this.#connect();
      }, delayMs);
    });
    this.#socket = socket;
  }
}
