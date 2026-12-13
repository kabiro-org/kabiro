import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { el } from "./kabiro-dom";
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

function isTerminalShortcut(event: KeyboardEvent, targetKey: string) {
  if (event.altKey || event.key.toLowerCase() !== targetKey) return false;
  return (
    (event.metaKey && !event.ctrlKey && !event.shiftKey) ||
    (event.ctrlKey && event.shiftKey && !event.metaKey)
  );
}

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
      keydown: (event) => {
        if (isTerminalShortcut(event, "f")) {
          event.preventDefault();
          event.stopPropagation();
          this.#searchInput.select();
        } else if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          this.closeSearch();
        } else if (event.key === "Enter") {
          event.preventDefault();
          event.stopPropagation();
          this.#find(event.shiftKey ? "prev" : "next");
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
    this.#searchBtn("↑", "Previous match (Shift+Enter)", "Previous match", () =>
      this.#find("prev"),
    ),
    this.#searchBtn("↓", "Next match (Enter)", "Next match", () => this.#find("next")),
    this.#searchBtn("×", "Close search (Esc)", "Close search", () => this.closeSearch()),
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
      if (isTerminalShortcut(event, "f")) {
        event.preventDefault();
        this.openSearch();
        return false;
      }
      if (isTerminalShortcut(event, "k")) {
        event.preventDefault();
        this.clear();
        return false;
      }
      const key = event.key.toLowerCase();
      if (event.ctrlKey && event.shiftKey && !event.metaKey && key === "c") {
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
      if (
        event.metaKey &&
        !event.ctrlKey &&
        !event.shiftKey &&
        key === "c" &&
        this.terminal.hasSelection()
      ) {
        // Let the browser's native copy handle selection (works in non-secure/iframe contexts).
        return false;
      }
      return true;
    });
    this.terminal.open(this.#screen);
    this.terminal.write("Connecting to the workspace terminal...\r\n");
    const encoder = new TextEncoder();
    const sendIfConnected = (payload: string | BufferSource) => {
      if (
        this.host.dataset.connectionState === "connected" &&
        this.#socket?.readyState === WebSocket.OPEN
      ) {
        this.#socket.send(payload);
      }
    };
    this.#inputDisposable = this.terminal.onData((data) => sendIfConnected(encoder.encode(data)));
    this.#resizeDisposable = this.terminal.onResize(({ cols, rows }) =>
      sendIfConnected(JSON.stringify({ type: "resize", columns: cols, rows })),
    );
    this.#resizeObserver = new ResizeObserver(() => {
      if (!this.host.hidden && this.#screen.clientWidth > 0 && this.#screen.clientHeight > 0)
        this.fit.fit();
    });
    this.#resizeObserver.observe(this.#screen);
    this.#connect();
  }

  #searchBtn(glyph: string, title: string, label: string, click: () => void) {
    return el(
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
  }

  #find(direction: "prev" | "next") {
    const term = this.#searchInput.value;
    if (!term) return;
    if (direction === "prev") this.search.findPrevious(term);
    else this.search.findNext(term);
  }

  #clearReconnectTimer() {
    if (this.#reconnectTimer !== undefined) {
      window.clearTimeout(this.#reconnectTimer);
      this.#reconnectTimer = undefined;
    }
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
    this.#clearReconnectTimer();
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
    this.#clearReconnectTimer();
    this.#reconnectAttempt = 0;
    this.terminal.write("\r\nReconnecting to terminal...\r\n");
    this.#connect();
  }

  #connect() {
    const path = kabiroTerminalPath(this.runtime, this.id);
    if (!path || this.#disposed) return;
    this.#clearReconnectTimer();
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
      this.#clearReconnectTimer();
      this.#reconnectTimer = window.setTimeout(() => {
        this.#reconnectTimer = undefined;
        this.#connect();
      }, delayMs);
    });
    this.#socket = socket;
  }
}
