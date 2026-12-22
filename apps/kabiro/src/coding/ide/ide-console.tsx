import { createMemo, createSignal, For, onCleanup, onSettled, Show, untrack } from "solid-js";
import { Icon } from "../../app/ui/icon";
import { createChangeEffect } from "../../shared/change-effect";
import type { RuntimeProcess, WorkspaceIDEClient } from "./ide-client";
import type { IDEDiagnostic } from "./ide-lsp";
import { type IDEThemeMode, xtermThemeForMode } from "./ide-theme";

export type ConsoleTab = "problems" | "services" | "terminal";

type TerminalSession = { readonly id: string; readonly name: string };

const resizeMsg = (cols: number, rows: number) =>
  JSON.stringify({ type: "resize", columns: Math.max(2, cols), rows: Math.max(1, rows) });

function XTermPane(props: {
  client: WorkspaceIDEClient;
  attemptID: string;
  terminalID: string;
  theme: IDEThemeMode;
  visible: boolean;
}) {
  let hostEl: HTMLDivElement | undefined;
  const [connState, setConnState] = createSignal<"connecting" | "connected" | "disconnected">(
    "connecting",
  );
  let termRef: import("@xterm/xterm").Terminal | undefined;
  let fitRef: import("@xterm/addon-fit").FitAddon | undefined;

  createChangeEffect(
    () => props.theme,
    (mode) => {
      if (termRef) termRef.options.theme = xtermThemeForMode(mode);
    },
  );

  createChangeEffect(
    () => props.visible,
    (vis) => {
      if (vis && fitRef) queueMicrotask(() => fitRef?.fit());
    },
  );

  onSettled(() => {
    const el = hostEl;
    if (!el) return;
    let disposed = false;
    let socket: WebSocket | undefined;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let retryAttempt = 0;
    let ro: ResizeObserver | undefined;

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
        fontFamily: "'IBM Plex Mono', ui-monospace, SFMono-Regular, Menlo, monospace",
        fontSize: 12.5,
        lineHeight: 1.35,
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

      const encoder = new TextEncoder();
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

      const connect = () => {
        if (disposed) return;
        setConnState("connecting");
        const ws = new WebSocket(props.client.terminalSocketURL(props.attemptID, props.terminalID));
        ws.binaryType = "arraybuffer";
        socket = ws;
        ws.onopen = () => {
          if (disposed || socket !== ws) return;
          retryAttempt = 0;
          setConnState("connected");
          term.reset();
          if (el.offsetParent !== null) fit.fit();
          ws.send(resizeMsg(term.cols, term.rows));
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
          setConnState("disconnected");
          if ([1000, 1008, 1012].includes(ev.code)) {
            term.write("\r\nWorkspace terminal disconnected.\r\n");
            return;
          }
          const delay = Math.min(10_000, 1_000 * 2 ** Math.min(retryAttempt++, 3));
          term.write(`\r\nReconnecting in ${Math.round(delay / 1000)}s…\r\n`);
          retryTimer = setTimeout(connect, delay);
        };
      };
      connect();
    })();

    return () => {
      disposed = true;
      clearTimeout(retryTimer);
      ro?.disconnect();
      socket?.close(1000);
      termRef?.dispose();
      termRef = undefined;
      fitRef = undefined;
    };
  });

  return (
    <div
      class="absolute inset-0 overflow-hidden"
      data-connection-state={connState()}
      hidden={!props.visible}
    >
      <div ref={hostEl} class="absolute inset-1.5" />
    </div>
  );
}

export function IDEConsoleDrawer(props: {
  open: boolean;
  client: WorkspaceIDEClient;
  attemptID: string | null;
  canWrite: boolean;
  theme: IDEThemeMode;
  activeTab: ConsoleTab;
  focusProcess?: string | undefined;
  onTabChange: (tab: ConsoleTab) => void;
  diagnostics: readonly IDEDiagnostic[];
  processes: readonly RuntimeProcess[];
  processStatus: string | null;
  onJumpDiagnostic: (path: string, line: number, col: number) => void;
  onOpenPreview: (process: string, label: string) => void;
  onClose: () => void;
  onNotice: (msg: string) => void;
}) {
  const [selectedService, setSelectedService] = createSignal<string>("");
  const [busyProcess, setBusyProcess] = createSignal<string | null>(null);
  const [terminals, setTerminals] = createSignal<TerminalSession[]>([]);
  const [activeTermID, setActiveTermID] = createSignal<string>("");
  let termSeq = 0;

  const keyedDiagnostics = createMemo(() =>
    props.diagnostics.map((d, i) => ({ ...d, _key: `${i}:${d.path}:${d.line}:${d.column}` })),
  );

  createChangeEffect(
    () => props.focusProcess,
    (proc) => {
      if (proc) setSelectedService(proc);
    },
  );

  // Close all open PTY sessions when switching workspaces/attempts or unmounting
  const closeAllTerminals = (c: WorkspaceIDEClient, attemptID: string | null) => {
    const open = untrack(terminals);
    setTerminals([]);
    setActiveTermID("");
    if (attemptID) {
      for (const t of open) void c.closeTerminal(attemptID, t.id).catch(() => {});
    }
  };

  createChangeEffect(
    () => `${props.client.workspaceID}:${props.attemptID ?? ""}`,
    () => {
      const c = props.client;
      const aid = props.attemptID;
      const onPageHide = () => closeAllTerminals(c, aid);
      window.addEventListener("pagehide", onPageHide);
      return () => {
        window.removeEventListener("pagehide", onPageHide);
        closeAllTerminals(c, aid);
      };
    },
  );

  onCleanup(() => closeAllTerminals(props.client, props.attemptID));

  const currentService = () => {
    const list = props.processes;
    return list.find((p) => p.name === selectedService()) ?? list[0];
  };

  function createTerminal() {
    if (!props.canWrite || !props.attemptID || terminals().length >= 8) return;
    const next: TerminalSession = {
      id: crypto.randomUUID().replaceAll("-", ""),
      name: `Terminal ${++termSeq}`,
    };
    setTerminals((prev) => [...prev, next]);
    setActiveTermID(next.id);
    props.onTabChange("terminal");
  }

  // Auto-spawn first terminal when opening Terminal tab if none open
  createChangeEffect(
    () =>
      Boolean(props.open && props.activeTab === "terminal" && props.attemptID && props.canWrite),
    (shouldSpawn) => {
      if (shouldSpawn && terminals().length === 0) createTerminal();
    },
  );

  async function closeTerminal(id: string) {
    setTerminals((prev) => prev.filter((t) => t.id !== id));
    if (activeTermID() === id) setActiveTermID(terminals()[0]?.id ?? "");
    if (props.attemptID) await props.client.closeTerminal(props.attemptID, id).catch(() => {});
  }

  async function runServiceAction(proc: RuntimeProcess, action: "start" | "stop" | "restart") {
    if (!props.attemptID || !props.canWrite || busyProcess()) return;
    setBusyProcess(proc.name);
    try {
      await props.client.processAction(props.attemptID, proc.name, action);
    } catch (cause) {
      props.onNotice(cause instanceof Error ? cause.message : `Could not ${action} ${proc.name}.`);
    } finally {
      setBusyProcess(null);
    }
  }

  return (
    <div class="flex h-full min-h-0 flex-col border-t border-line-subtle bg-subpane">
      <div class="flex h-8 flex-none items-center justify-between border-b border-line-subtle px-2.5">
        <div class="flex items-center gap-1" role="tablist" aria-label="Console views">
          {(
            [
              ["problems", `Problems (${props.diagnostics.length})`],
              ["services", `Services (${props.processes.length})`],
              ["terminal", `Terminal${terminals().length ? ` (${terminals().length})` : ""}`],
            ] as const
          ).map(([id, label]) => (
            <button
              type="button"
              role="tab"
              aria-selected={props.activeTab === id ? "true" : "false"}
              class={[
                "cursor-pointer rounded-[5px] border-0 px-2 py-0.5 font-sans text-[11.5px] font-medium transition-colors",
                props.activeTab === id
                  ? "bg-accent text-ink"
                  : "bg-transparent text-ink-muted hover:bg-row-hover hover:text-ink",
              ]}
              onClick={() => props.onTabChange(id)}
            >
              {label}
            </button>
          ))}
        </div>
        <div class="flex items-center gap-1">
          <Show when={props.activeTab === "terminal" && props.canWrite && props.attemptID}>
            <button
              type="button"
              title="New terminal"
              aria-label="New terminal"
              class="inline-flex h-6 cursor-pointer items-center gap-1 rounded-[4px] border-0 bg-transparent px-1.5 font-mono text-[10.5px] text-ink-muted hover:bg-row-hover hover:text-ink [&_svg]:size-3"
              onClick={createTerminal}
            >
              <Icon name="plus" />
              <span>New</span>
            </button>
          </Show>
          <button
            type="button"
            title="Close console"
            aria-label="Close console"
            class="inline-grid size-6 cursor-pointer place-items-center rounded-[4px] border-0 bg-transparent p-0 text-ink-muted hover:bg-row-hover hover:text-ink [&_svg]:size-3.5"
            onClick={() => props.onClose()}
          >
            <Icon name="close" />
          </button>
        </div>
      </div>

      <div class="min-h-0 flex-1 overflow-hidden">
        <Show when={props.activeTab === "problems"}>
          <div class="h-full overflow-y-auto p-1">
            <Show
              when={props.diagnostics.length > 0}
              fallback={<p class="m-0 p-3 text-xs text-ink-faint">No problems detected.</p>}
            >
              <For each={keyedDiagnostics()} keyed={(d) => d._key}>
                {(d) => (
                  <button
                    type="button"
                    class="flex w-full cursor-pointer items-baseline gap-2 rounded-[4px] border-0 bg-transparent px-2.5 py-1 text-left font-mono text-[11.5px] hover:bg-row-hover"
                    onClick={() => props.onJumpDiagnostic(d().path, d().line, d().column)}
                  >
                    <span
                      class={[
                        "w-3 flex-none font-semibold",
                        d().severity === "error"
                          ? "text-danger"
                          : d().severity === "warning"
                            ? "text-warning"
                            : "text-river-deep",
                      ]}
                    >
                      {d().severity === "error" ? "✕" : d().severity === "warning" ? "▲" : "i"}
                    </span>
                    <span class="min-w-0 flex-1 truncate text-ink">{d().message}</span>
                    <span class="flex-none text-[10.5px] tabular-nums text-ink-faint">
                      {d().path}:{d().line}:{d().column}
                    </span>
                  </button>
                )}
              </For>
            </Show>
          </div>
        </Show>

        <Show when={props.activeTab === "services"}>
          <div class="grid h-full min-h-0 grid-cols-[minmax(0,1fr)_12rem]">
            <div class="flex min-h-0 flex-col border-e border-line-subtle">
              <Show when={currentService()}>
                {(svc) => (
                  <>
                    <div class="flex flex-none items-center justify-between gap-2 border-b border-line-subtle px-3 py-1 text-xs">
                      <div class="flex items-center gap-2">
                        <span
                          class={[
                            "size-2 rounded-full",
                            svc().state === "running"
                              ? "bg-success"
                              : svc().state === "failed"
                                ? "bg-danger"
                                : "bg-ink-faint",
                          ]}
                        />
                        <strong class="font-medium text-ink">{svc().label ?? svc().name}</strong>
                        <span class="font-mono text-[10.5px] text-ink-faint">{svc().state}</span>
                      </div>
                      <div class="flex items-center gap-1">
                        <Show when={svc().state === "running" && svc().name.startsWith("app")}>
                          <button
                            type="button"
                            class="cursor-pointer rounded-[4px] border border-line-subtle bg-transparent px-2 py-0.5 text-[11px] text-ink hover:bg-row-hover"
                            onClick={() =>
                              props.onOpenPreview(svc().name, svc().label ?? svc().name)
                            }
                          >
                            Preview ↗
                          </button>
                        </Show>
                        <Show when={props.canWrite}>
                          <button
                            type="button"
                            disabled={busyProcess() === svc().name}
                            class="cursor-pointer rounded-[4px] border border-line-subtle bg-transparent px-2 py-0.5 text-[11px] text-ink-muted hover:bg-row-hover hover:text-ink disabled:opacity-45"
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
                          </button>
                          <button
                            type="button"
                            disabled={busyProcess() === svc().name}
                            class="cursor-pointer rounded-[4px] border border-line-subtle bg-transparent px-2 py-0.5 text-[11px] text-ink-muted hover:bg-row-hover hover:text-ink disabled:opacity-45"
                            onClick={() => void runServiceAction(svc(), "restart")}
                          >
                            Restart
                          </button>
                        </Show>
                      </div>
                    </div>
                    <pre class="m-0 min-h-0 flex-1 overflow-auto whitespace-pre-wrap p-2.5 font-mono text-[11.5px] leading-relaxed text-ink-soft">
                      {svc().output || props.processStatus || "No output yet."}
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
            <div class="min-h-0 overflow-y-auto p-1.5">
              <For each={props.processes} keyed={(p) => p.name}>
                {(proc) => (
                  <button
                    type="button"
                    class={[
                      "flex w-full cursor-pointer items-center justify-between gap-2 rounded-[4px] border-0 px-2 py-1 text-left text-xs",
                      currentService()?.name === proc().name
                        ? "bg-accent text-ink"
                        : "bg-transparent text-ink-soft hover:bg-row-hover",
                    ]}
                    onClick={() => setSelectedService(proc().name)}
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
                  </button>
                )}
              </For>
            </div>
          </div>
        </Show>

        <div
          class="grid h-full min-h-0 grid-cols-[minmax(0,1fr)_10rem]"
          hidden={props.activeTab !== "terminal"}
        >
          <div class="relative min-h-0 overflow-hidden border-e border-line-subtle">
            <Show
              when={props.attemptID && terminals().length > 0}
              fallback={
                <p class="m-0 p-3 text-xs text-ink-faint">
                  {props.attemptID
                    ? "Click + New to open a Linux terminal."
                    : "Start the workspace to open a terminal."}
                </p>
              }
            >
              <For each={terminals()} keyed={(t) => t.id}>
                {(term) => (
                  <XTermPane
                    client={props.client}
                    attemptID={props.attemptID as string}
                    terminalID={term().id}
                    theme={props.theme}
                    visible={
                      props.open && props.activeTab === "terminal" && activeTermID() === term().id
                    }
                  />
                )}
              </For>
            </Show>
          </div>
          <div class="min-h-0 overflow-y-auto p-1.5">
            <For each={terminals()} keyed={(t) => t.id}>
              {(term) => (
                <div
                  class={[
                    "flex items-center justify-between gap-1 rounded-[4px] px-2 py-1 text-xs",
                    activeTermID() === term().id
                      ? "bg-accent text-ink"
                      : "text-ink-soft hover:bg-row-hover",
                  ]}
                >
                  <button
                    type="button"
                    class="min-w-0 flex-1 cursor-pointer truncate border-0 bg-transparent p-0 text-left text-inherit"
                    onClick={() => setActiveTermID(term().id)}
                  >
                    {term().name}
                  </button>
                  <button
                    type="button"
                    aria-label={`Close ${term().name}`}
                    class="inline-grid size-4 flex-none cursor-pointer place-items-center rounded-[3px] border-0 bg-transparent p-0 text-ink-faint hover:text-ink [&_svg]:size-2.5"
                    onClick={() => void closeTerminal(term().id)}
                  >
                    <Icon name="close" />
                  </button>
                </div>
              )}
            </For>
          </div>
        </div>
      </div>
    </div>
  );
}
