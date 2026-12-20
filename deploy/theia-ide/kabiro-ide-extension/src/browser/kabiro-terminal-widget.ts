import type { FitAddon } from "@xterm/addon-fit";
import type { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { el } from "./kabiro-dom";
import * as rtCtx from "./kabiro-runtime-context";
import { type KabiroThemeMode, kabiroTerminalThemeForMode } from "./kabiro-theme";

type Ref = rtCtx.KabiroRuntimeReference;
type ThemeOpts = { accent?: string; transparent?: boolean };

let xtermMod:
  | Promise<
      [
        typeof import("@xterm/xterm"),
        typeof import("@xterm/addon-fit"),
        typeof import("@xterm/addon-web-links"),
      ]
    >
  | undefined;
const loadXterm = () =>
  (xtermMod ??= Promise.all([
    import("@xterm/xterm"),
    import("@xterm/addon-fit"),
    import("@xterm/addon-web-links"),
  ]).catch((err) => {
    xtermMod = undefined;
    throw err;
  }));

export const resolveTerminalThemeOptions = (): ThemeOpts => ({
  accent:
    getComputedStyle(document.documentElement).getPropertyValue("--kabiro-accent").trim() ||
    undefined,
  transparent:
    document.documentElement.dataset.kabiroEmbedded === "true" &&
    !window.matchMedia?.("(prefers-reduced-transparency: reduce)").matches,
});

export async function closeKabiroTerminalSession(rt: Ref, id: string) {
  if (
    !(
      await fetch(rtCtx.kabiroTerminalClosePath(rt, id), {
        method: "DELETE",
        credentials: "same-origin",
      })
    ).ok
  )
    throw new Error("Terminal could not be closed");
}

const resizePayload = (cols: number, rows: number) =>
  JSON.stringify({ type: "resize", columns: Math.max(2, cols), rows: Math.max(1, rows) });

export class TerminalView {
  #term?: Terminal;
  #fit?: FitAddon;
  #socket?: WebSocket;
  #ro?: ResizeObserver;
  #subs: Array<{ dispose(): void }> = [];
  #pendingFocus = false;
  #disposed = false;
  #closing = false;
  readonly #reconnect = rtCtx.createReconnectTimer({
    baseMs: 1_000,
    maxMs: 15_000,
    maxAttempts: 20,
  });
  readonly #screen = el("div", "kabiro-terminal-screen");
  readonly host: HTMLElement;

  constructor(
    readonly id: string,
    readonly runtime: Ref,
    styles: CSSStyleDeclaration,
    private mode: KabiroThemeMode,
    private opts?: ThemeOpts,
  ) {
    this.host = el("div", { class: "kabiro-terminal-host", hidden: true }, this.#screen);
    const font =
      styles.getPropertyValue("--theia-code-font-family").trim() ||
      "IBM Plex Mono, ui-monospace, monospace";
    void this.#init(font);
  }

  async #init(fontFamily: string) {
    const [{ Terminal }, { FitAddon }, { WebLinksAddon }] = await loadXterm();
    if (this.#disposed) return;
    const term = new Terminal({
      allowTransparency: Boolean(this.opts?.transparent),
      disableStdin: true,
      cursorBlink: true,
      cursorStyle: "bar",
      cursorInactiveStyle: "outline",
      macOptionIsMeta: true,
      scrollOnUserInput: true,
      fontFamily,
      fontSize: 13,
      lineHeight: 1.35,
      scrollback: 10_000,
      theme: kabiroTerminalThemeForMode(this.mode, this.opts),
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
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
      const k = e.key.toLowerCase();
      if (
        k === "k" &&
        ((e.metaKey && !e.ctrlKey && !e.shiftKey) || (e.ctrlKey && e.shiftKey && !e.metaKey))
      ) {
        e.preventDefault();
        term.clear();
        return false;
      }
      return !(e.metaKey && !e.ctrlKey && !e.shiftKey && k === "c" && term.hasSelection());
    });
    this.#term = term;
    this.#fit = fit;
    term.open(this.#screen);
    term.write("Connecting to the workspace terminal...\r\n");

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

  setTheme(mode: KabiroThemeMode, opts?: ThemeOpts) {
    this.mode = mode;
    this.opts = opts;
    if (this.#term) this.#term.options.theme = kabiroTerminalThemeForMode(mode, opts);
  }
  write = (data: string) => void (!this.#disposed && this.#term?.write(data));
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
    if (visible) queueMicrotask(() => this.#fit?.fit());
  }
  focus() {
    if (this.#term) this.#term.focus();
    else this.#pendingFocus = true;
  }
  dispose() {
    this.#disposed = true;
    this.#reconnect.cancel();
    for (const d of this.#subs) d.dispose();
    this.#subs = [];
    this.#ro?.disconnect();
    if (this.#socket && this.#socket.readyState < WebSocket.CLOSING)
      this.#socket.close(1000, "Terminal detached");
    this.#term?.dispose();
    this.#socket = this.#term = this.#fit = undefined;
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
    if (this.#disposed || !term) return;
    this.#reconnect.cancel();
    this.#setState("connecting", true, true);
    const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
    const socket = new WebSocket(
      `${proto}//${window.location.host}${rtCtx.kabiroTerminalPath(this.runtime, this.id)}`,
    );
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
          "\r\nDisconnected from workspace terminal. Select Terminal to reconnect.\r\n",
        );
      }
      term.write(`\r\nReconnecting to terminal in ${Math.round(delayMs / 1_000)}s...\r\n`);
    };
    this.#socket = socket;
  }
}
