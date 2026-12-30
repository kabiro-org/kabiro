import { createMemo, createSignal, For, onCleanup, onSettled, Show } from "solid-js";
import { t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import { Icon } from "../../app/ui/icon";
import { Input } from "../../app/ui/input";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "../../app/ui/menu";
import { createChangeEffect } from "../../shared/change-effect";
import { IDEIconBtn, IDETinyBtn, useIDE } from "./ide-chrome";
import { formatDiagnosticsFixPrompt, type RuntimeProcess } from "./ide-client";
import { parseAnsiOutput, xtermBackgroundForMode, xtermThemeForMode } from "./ide-theme";

export type ConsoleTab = "problems" | "services" | "terminal";
type TermSession = {
  readonly id: string;
  readonly name: string;
  readonly initialCommand?: string | undefined;
};
type ConnState = "connecting" | "connected" | "disconnected";
type TermHandle = {
  readonly clear: () => void;
  readonly reconnect: () => void;
  readonly focus: () => void;
  readonly getContext: () => string;
};

const posixQuote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
const resizeMsg = (columns: number, rows: number) =>
  JSON.stringify({ type: "resize", columns: Math.max(2, columns), rows: Math.max(1, rows) });
const procDot = (state: string) =>
  state === "running" || state === "connected"
    ? "bg-success"
    : state === "failed" || state === "disconnected"
      ? "bg-danger"
      : state === "connecting"
        ? "bg-warning"
        : "bg-ink-faint";

const FILE_LINK_RE =
  /(?:^|[\s("'`])((?:\.?\/)?[A-Za-z0-9_./-]+\.[A-Za-z][A-Za-z0-9]{0,9}):(\d+)(?::(\d+))?/g;

function parseFileLinks(text: string) {
  return Array.from(text.matchAll(FILE_LINK_RE)).flatMap((m) => {
    const [rawPath, line, col] = [
      m[1],
      Number.parseInt(m[2] ?? "1", 10),
      Number.parseInt(m[3] ?? "1", 10),
    ];
    return rawPath && Number.isFinite(line)
      ? [
          {
            start: (m.index ?? 0) + m[0].indexOf(rawPath),
            label: `${rawPath}:${m[2]}${m[3] ? `:${m[3]}` : ""}`,
            path: rawPath.replace(/^\.\//, ""),
            line,
            col: Number.isFinite(col) ? col : 1,
          },
        ]
      : [];
  });
}

function handleTermKey(
  ev: KeyboardEvent,
  term: import("@xterm/xterm").Terminal,
  send: (t: string) => void,
) {
  if (ev.type !== "keydown") return true;
  const k = ev.key.toLowerCase();
  if (
    (k === "`" && (ev.ctrlKey || ev.altKey) && !ev.metaKey) ||
    ((k === "p" || k === "s") && (ev.metaKey || ev.ctrlKey) && !ev.altKey)
  )
    return false;
  const metaOnly = ev.metaKey && !ev.ctrlKey && !ev.altKey;
  const ctrlShift = ev.ctrlKey && ev.shiftKey && !ev.metaKey && !ev.altKey;
  if (metaOnly && k === "k") {
    ev.preventDefault();
    term.clear();
    return false;
  }
  if ((metaOnly || ctrlShift) && k === "c" && term.hasSelection()) {
    ev.preventDefault();
    void navigator.clipboard?.writeText(term.getSelection()).catch(() => {});
    return false;
  }
  if (ctrlShift && k === "v") {
    void navigator.clipboard
      ?.readText()
      .then((txt) => txt && send(txt))
      .catch(() => {});
    return false;
  }
  return true;
}

function XTermPane(props: {
  terminalID: string;
  visible: boolean;
  connectionState: ConnState;
  initialCommand?: string | undefined;
  onHandle: (handle: TermHandle | undefined) => void;
  onTitleChange: (title: string) => void;
  onStateChange: (state: ConnState) => void;
}) {
  const ide = useIDE();
  let hostEl: HTMLDivElement | undefined;
  let termRef: import("@xterm/xterm").Terminal | undefined;
  let fitRef: import("@xterm/addon-fit").FitAddon | undefined;
  let triggerConnect: (() => void) | undefined;
  let socket: WebSocket | undefined;
  let visibleFrame: number | undefined;
  let queued = props.initialCommand ? `${props.initialCommand}\r` : "";
  const encoder = new TextEncoder();

  const sendInput = (text: string) => {
    if (socket?.readyState === WebSocket.OPEN) socket.send(encoder.encode(text));
    else queued += text;
  };
  const bgColor = () => {
    void ide.state.themeRevision;
    return xtermBackgroundForMode(ide.theme());
  };

  createChangeEffect(
    () => `${ide.theme()}:${ide.state.themeRevision}`,
    () => {
      if (termRef) termRef.options.theme = xtermThemeForMode(ide.theme());
    },
  );
  createChangeEffect(
    () => props.visible,
    (vis) => {
      if (visibleFrame !== undefined) cancelAnimationFrame(visibleFrame);
      visibleFrame = undefined;
      if (!vis || !fitRef) return;
      visibleFrame = requestAnimationFrame(() => {
        visibleFrame = undefined;
        fitRef?.fit();
        termRef?.focus();
      });
    },
  );
  onCleanup(() => {
    if (visibleFrame !== undefined) cancelAnimationFrame(visibleFrame);
  });

  onSettled(() => {
    const el = hostEl;
    if (!el) return;
    let [disposed, retryAttempt, connectedOnce] = [false, 0, false];
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let resizeTimer: ReturnType<typeof setTimeout> | undefined;
    let fitFrame: number | undefined;
    let ro: ResizeObserver | undefined;
    props.onHandle({
      clear: () => termRef?.clear(),
      reconnect: () => triggerConnect?.(),
      focus: () => termRef?.focus(),
      getContext: () => {
        const term = termRef;
        if (!term) return "";
        if (term.hasSelection()) return term.getSelection().trim().slice(-2_400);
        const lines: string[] = [];
        for (let i = term.buffer.active.length - 1; i >= 0 && lines.length < 40; i--) {
          const line = term.buffer.active.getLine(i)?.translateToString(true).trim();
          if (line) lines.push(line);
        }
        return lines.reverse().join("\n").slice(-2_400);
      },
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
        theme: xtermThemeForMode(ide.theme()),
      });
      const fit = new FitAddon();
      term.loadAddon(fit);
      term.loadAddon(new WebLinksAddon());
      term.open(el);
      fit.fit();
      termRef = term;
      fitRef = fit;

      term.onTitleChange((raw) => {
        const clean = raw.trim().replace(/^[^:]+:\s*/, "");
        if (clean) props.onTitleChange(clean.length > 22 ? `…${clean.slice(-21)}` : clean);
      });
      term.attachCustomKeyEventHandler((ev) => handleTermKey(ev, term, sendInput));
      term.registerLinkProvider({
        provideLinks(lineNumber, cb) {
          const line = term.buffer.active.getLine(lineNumber - 1)?.translateToString(true) ?? "";
          const links = parseFileLinks(line).map((l) => ({
            text: l.label,
            range: {
              start: { x: l.start + 1, y: lineNumber },
              end: { x: l.start + l.label.length, y: lineNumber },
            },
            activate: () => void ide.openFile(l.path, undefined, { line: l.line, column: l.col }),
          }));
          cb(links.length ? links : undefined);
        },
      });
      term.onData(
        (data) => socket?.readyState === WebSocket.OPEN && socket.send(encoder.encode(data)),
      );
      term.onResize(({ cols, rows }) => {
        clearTimeout(resizeTimer);
        const ws = socket;
        resizeTimer = setTimeout(() => {
          if (!disposed && ws && socket === ws && ws.readyState === WebSocket.OPEN)
            ws.send(resizeMsg(cols, rows));
        }, 80);
      });
      ro = new ResizeObserver(() => {
        if (disposed || fitFrame !== undefined) return;
        fitFrame = requestAnimationFrame(() => {
          fitFrame = undefined;
          if (!disposed && el.offsetParent !== null) fit.fit();
        });
      });
      ro.observe(el);

      const connect = () => {
        if (disposed) return;
        clearTimeout(retryTimer);
        if (socket && socket.readyState <= WebSocket.OPEN) socket.close(1000);
        props.onStateChange("connecting");
        const ws = new WebSocket(ide.client.terminalSocketURL(props.terminalID));
        ws.binaryType = "arraybuffer";
        socket = ws;
        ws.onopen = () => {
          if (disposed || socket !== ws) return;
          retryAttempt = 0;
          props.onStateChange("connected");
          if (connectedOnce) term.reset();
          connectedOnce = true;
          if (el.offsetParent !== null) fit.fit();
          ws.send(resizeMsg(term.cols, term.rows));
          if (queued) {
            ws.send(encoder.encode(queued));
            queued = "";
          }
          term.focus();
        };
        ws.onmessage = (ev) =>
          !disposed &&
          socket === ws &&
          term.write(
            typeof ev.data === "string" ? ev.data : new Uint8Array(ev.data as ArrayBuffer),
          );
        ws.onclose = (ev) => {
          if (disposed || socket !== ws) return;
          props.onStateChange("disconnected");
          if (ev.code === 4000)
            return term.write(
              "\r\nTerminal attached in another tab. Click Restart to attach here.\r\n",
            );
          if ([1000, 1008, 1012].includes(ev.code))
            return term.write(
              "\r\nWorkspace terminal exited. Click Restart to open a fresh shell.\r\n",
            );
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
      props.onHandle(undefined);
      triggerConnect = undefined;
      clearTimeout(retryTimer);
      clearTimeout(resizeTimer);
      if (fitFrame !== undefined) cancelAnimationFrame(fitFrame);
      ro?.disconnect();
      socket?.close(1000);
      socket = undefined;
      termRef?.dispose();
      termRef = fitRef = undefined;
    };
  });

  return (
    <div
      class="relative min-h-0 min-w-0 flex-1 overflow-hidden px-3 py-2"
      style={{ background: bgColor() }}
      data-connection-state={props.connectionState}
      hidden={!props.visible}
    >
      <div ref={hostEl} class="size-full" />
    </div>
  );
}

export function IDEConsoleDrawer(props: { scriptRunner: "bun" | "pnpm" | "yarn" | "npm" }) {
  const ide = useIDE();
  const [serviceFilter, setServiceFilter] = createSignal("");
  const [problemFilter, setProblemFilter] = createSignal<"all" | "error" | "warning">("all");
  const [clearedAt, setClearedAt] = createSignal<Record<string, number>>({});
  const [busyProcess, setBusyProcess] = createSignal<string | null>(null);
  const [terminals, setTerminals] = createSignal<TermSession[]>([]);
  const [activeTermID, setActiveTermID] = createSignal("");
  const [termStates, setTermStates] = createSignal<Record<string, ConnState>>({});
  const termHandles = new Map<string, TermHandle>();
  let serviceLogEl: HTMLPreElement | undefined;
  let [stickToBottom, termSeq] = [true, 0];

  const activeTab = () => ide.state.consoleTab;
  const setTab = (consoleTab: ConsoleTab) => ide.patchState({ consoleTab });
  const scriptEntries = createMemo(() => Object.entries(ide.state.packageScripts));
  const terminalBg = () => {
    void ide.state.themeRevision;
    return xtermBackgroundForMode(ide.theme());
  };
  const keyedDiags = createMemo(() => {
    const f = problemFilter();
    return (
      f === "all" ? ide.state.diagnostics : ide.state.diagnostics.filter((d) => d.severity === f)
    ).map((d, i) => ({ ...d, _key: `${i}:${d.path}:${d.line}:${d.column}` }));
  });

  const linkify = (text: string) => {
    const links = parseFileLinks(text);
    if (!links.length) return text;
    const parts: Array<string | ReturnType<typeof parseFileLinks>[number]> = [];
    let last = 0;
    for (const l of links) {
      if (l.start > last) parts.push(text.slice(last, l.start));
      parts.push(l);
      last = l.start + l.label.length;
    }
    if (last < text.length) parts.push(text.slice(last));
    return parts.map((p) =>
      typeof p === "string" ? (
        p
      ) : (
        <button
          type="button"
          class="inline min-h-0 cursor-pointer border-0 bg-transparent p-0 font-mono text-inherit underline decoration-line-accent/70 hover:text-river-deep"
          onClick={() => void ide.openFile(p.path, undefined, { line: p.line, column: p.col })}
        >
          {p.label}
        </button>
      ),
    );
  };

  createChangeEffect(
    () => ide.runtimeReady(),
    (ready) => {
      if (ready) return;
      setTermStates({});
      setClearedAt({});
      setTerminals([]);
      setActiveTermID("");
      termSeq = 0;
    },
    { defer: true },
  );
  onCleanup(() => {
    setTermStates({});
    termHandles.clear();
  });

  const currentService = () =>
    ide.state.processes.find((p) => p.name === ide.state.focusedService) ?? ide.state.processes[0];
  const visibleServiceOutput = createMemo(() => {
    const svc = currentService();
    if (!svc) return ide.state.processStatus || "No output yet.";
    const raw = svc.output || ide.state.processStatus || "No output yet.";
    const drop = Math.max(
      0,
      (clearedAt()[svc.name] ?? 0) - Math.max(0, (svc.totalBytes ?? raw.length) - raw.length),
    );
    const sliced = drop > 0 ? raw.slice(Math.min(raw.length, drop)) : raw;
    const q = serviceFilter().trim().toLowerCase();
    return !q
      ? sliced || "Cleared."
      : sliced
          .split("\n")
          .filter((l) => l.toLowerCase().includes(q))
          .join("\n");
  });
  const serviceSpans = createMemo(() => parseAnsiOutput(visibleServiceOutput()));

  createChangeEffect(
    () =>
      `${currentService()?.name ?? ""}:${currentService()?.totalBytes ?? currentService()?.output.length ?? 0}`,
    () =>
      stickToBottom &&
      serviceLogEl &&
      queueMicrotask(() => {
        if (serviceLogEl) serviceLogEl.scrollTop = serviceLogEl.scrollHeight;
      }),
  );

  function createTerminal(opts?: { name?: string; command?: string }) {
    if (!ide.canWrite() || !ide.runtimeReady()) return;
    if (terminals().length >= 8)
      return ide.showNotice("Maximum of 8 open terminals reached. Close one to open another.");
    const next: TermSession = {
      id: crypto.randomUUID().replaceAll("-", ""),
      name: opts?.name ?? `${t("workspace.ideTerminal")} ${++termSeq}`,
      ...(opts?.command ? { initialCommand: opts.command } : {}),
    };
    setTerminals((p) => [...p, next]);
    setActiveTermID(next.id);
    setTab("terminal");
  }

  createChangeEffect(
    () =>
      Boolean(
        ide.state.consoleOpen && activeTab() === "terminal" && ide.runtimeReady() && ide.canWrite(),
      ),
    (spawn) => spawn && !terminals().length && createTerminal(),
  );

  async function closeTerminal(id: string) {
    const remaining = terminals().filter((x) => x.id !== id);
    setTerminals(remaining);
    termHandles.delete(id);
    setTermStates((p) => {
      const n = { ...p };
      delete n[id];
      return n;
    });
    if (activeTermID() === id) setActiveTermID(remaining[0]?.id ?? "");
    if (ide.runtimeReady()) await ide.client.closeTerminal(id).catch(() => {});
  }

  async function runService(proc: RuntimeProcess, action: "start" | "stop" | "restart") {
    if (!ide.runtimeReady() || !ide.canWrite() || busyProcess()) return;
    setBusyProcess(proc.name);
    try {
      await ide.client.processAction(proc.name, action);
    } catch (c) {
      ide.showNotice(c instanceof Error ? c.message : `Could not ${action} ${proc.name}.`, "error");
    } finally {
      setBusyProcess(null);
    }
  }

  const tabs: readonly (readonly [ConsoleTab, string, () => number])[] = [
    ["terminal", t("workspace.ideTerminal"), () => terminals().length],
    ["problems", t("workspace.ideProblems"), () => ide.state.diagnostics.length],
    ["services", t("workspace.ideServices"), () => ide.state.processes.length],
  ];

  return (
    <div class="flex h-full min-h-0 flex-col border-t border-line-subtle bg-subpane">
      <div class="flex h-9 flex-none items-center justify-between gap-2 border-b border-line-subtle px-2.5">
        <div class="flex min-w-0 items-center gap-1" role="tablist" aria-label="Console views">
          {tabs.map(([id, label, count]) => (
            <Button
              variant="ghost"
              size="xs"
              role="tab"
              aria-selected={activeTab() === id ? "true" : "false"}
              class={`h-6 gap-1.5 rounded-sm px-2 text-xs font-medium ${activeTab() === id ? "bg-accent text-ink" : "text-ink-muted"}`}
              onClick={() => setTab(id)}
            >
              <span>{label}</span>
              <Show when={count() > 0}>
                <span class="rounded-pill bg-[color-mix(in_srgb,var(--color-ink)_8%,transparent)] px-1.5 py-px font-mono text-3xs tabular-nums text-ink-soft">
                  {count()}
                </span>
              </Show>
            </Button>
          ))}
          <Show when={activeTab() === "terminal" && terminals().length > 0}>
            <span class="mx-1 h-3.5 w-px flex-none bg-line-subtle" aria-hidden="true" />
            <div class="flex min-w-0 items-center gap-1 overflow-x-auto overflow-y-hidden [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
              <For each={terminals()} keyed={(x) => x.id}>
                {(term) => (
                  <div
                    class={[
                      "inline-flex h-6 flex-none items-center gap-1 rounded-sm border px-1.5 font-mono text-2xs transition-colors",
                      activeTermID() === term().id
                        ? "border-line-default bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] text-ink"
                        : "border-transparent bg-transparent text-ink-muted hover:bg-row-hover hover:text-ink",
                    ]}
                  >
                    <button
                      type="button"
                      class="inline-flex min-h-0 cursor-pointer items-center gap-1.5 border-0 bg-transparent p-0 font-mono text-2xs text-inherit"
                      onClick={() => {
                        setActiveTermID(term().id);
                        termHandles.get(term().id)?.focus();
                      }}
                    >
                      <span
                        class={`size-1.5 flex-none rounded-full ${procDot(termStates()[term().id] ?? "connecting")}`}
                        aria-hidden="true"
                      />
                      <span class="max-w-[140px] truncate">{term().name}</span>
                    </button>
                    <Button
                      variant="icon"
                      size="2xs"
                      aria-label={`Close ${term().name}`}
                      class="rounded-xs text-ink-faint hover:text-ink [&_svg]:size-2.5"
                      onClick={() => void closeTerminal(term().id)}
                    >
                      <Icon name="close" />
                    </Button>
                  </div>
                )}
              </For>
            </div>
          </Show>
        </div>

        <div class="flex flex-none items-center gap-0.5">
          <Show
            when={
              activeTab() === "terminal" &&
              ide.canWrite() &&
              ide.runtimeReady() &&
              scriptEntries().length > 0
            }
          >
            <Menu>
              <MenuTrigger
                aria-label={t("workspace.ideRunScript")}
                data-tip={t("workspace.ideRunScript")}
                data-tip-speed="quick"
                class="me-0.5 inline-flex h-6 min-h-0 cursor-pointer items-center gap-1 rounded-sm border border-line-subtle bg-transparent px-2 font-mono text-2xs font-medium text-ink-muted transition-colors hover:bg-row-hover hover:text-ink [&_svg]:size-3"
              >
                <Icon name="play" />
                <span>Scripts</span>
              </MenuTrigger>
              <MenuContent align="end">
                <For each={scriptEntries()} keyed={([n]) => n}>
                  {(entry) => (
                    <MenuItem
                      onSelect={() => {
                        const [n] = entry();
                        createTerminal({
                          name: n,
                          command:
                            props.scriptRunner === "yarn"
                              ? `yarn run ${posixQuote(n)}`
                              : `${props.scriptRunner} run -- ${posixQuote(n)}`,
                        });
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
          <Show
            when={activeTab() === "terminal" && termStates()[activeTermID()] === "disconnected"}
          >
            <Button
              variant="pill"
              size="xs"
              class="me-1 h-6 min-h-0 gap-1 px-2 text-2xs text-river-deep"
              onClick={() => termHandles.get(activeTermID())?.reconnect()}
            >
              <Icon name="refresh" />
              <span>Restart</span>
            </Button>
          </Show>
          <Show when={activeTab() === "terminal" && activeTermID()}>
            <IDEIconBtn
              icon="agent"
              label={t("workspace.ideAgentAskTerminal")}
              onClick={() => {
                const context = termHandles.get(activeTermID())?.getContext();
                if (context)
                  ide.openAgentWithPrompt(`${t("workspace.ideAgentAskTerminal")}:\n\n${context}`);
                else ide.showNotice("No terminal output yet. Run a command, then ask the Agent.");
              }}
            />
            <IDEIconBtn
              icon="clear-all"
              label={t("workspace.ideClearTerminal")}
              onClick={() => termHandles.get(activeTermID())?.clear()}
            />
          </Show>
          <Show when={activeTab() === "terminal" && ide.canWrite() && ide.runtimeReady()}>
            <IDEIconBtn
              icon="plus"
              label={t("workspace.ideNewTerminal")}
              onClick={() => createTerminal()}
            />
          </Show>
          <IDEIconBtn
            icon={ide.state.consoleMaximized ? "dock-window" : "expand-window"}
            label={t(
              ide.state.consoleMaximized
                ? "workspace.ideRestoreConsole"
                : "workspace.ideMaximizeConsole",
            )}
            onClick={() => ide.patchState({ consoleMaximized: !ide.state.consoleMaximized })}
          />
          <IDEIconBtn
            icon="close"
            label={t("common.close")}
            onClick={() => ide.patchState({ consoleOpen: false })}
          />
        </div>
      </div>

      <div class="min-h-0 flex-1 overflow-hidden">
        <Show when={activeTab() === "problems"}>
          <div class="flex h-full min-h-0 flex-col">
            <Show when={ide.state.diagnostics.length > 0}>
              <div class="flex flex-none items-center justify-between gap-2 border-b border-line-subtle px-2.5 py-1">
                <div class="flex items-center gap-1">
                  {(["all", "error", "warning"] as const).map((k) => (
                    <IDETinyBtn
                      active={problemFilter() === k}
                      class={`px-2 text-2xs capitalize ${problemFilter() === k ? "" : "text-ink-muted"}`}
                      onClick={() => setProblemFilter(k)}
                    >
                      {k === "all"
                        ? `All (${ide.state.diagnostics.length})`
                        : `${k}s (${ide.state.diagnostics.filter((d) => d.severity === k).length})`}
                    </IDETinyBtn>
                  ))}
                </div>
                <Show when={ide.state.diagnostics.some((d) => d.severity === "error")}>
                  <Button
                    variant="ghost"
                    size="xs"
                    class="h-6 min-h-6 gap-1 px-2 text-xs text-river-deep"
                    onClick={() => {
                      const prompt = formatDiagnosticsFixPrompt(ide.state.diagnostics);
                      if (prompt) ide.openAgentWithPrompt(prompt);
                    }}
                  >
                    <Icon name="agent" />
                    <span>{t("workspace.ideAgentFixAllErrors")}</span>
                  </Button>
                </Show>
              </div>
            </Show>
            <div class="min-h-0 flex-1 overflow-y-auto p-1">
              <Show
                when={keyedDiags().length > 0}
                fallback={<p class="m-0 p-3 text-xs text-ink-faint">No problems detected.</p>}
              >
                <For each={keyedDiags()} keyed={(d) => d._key}>
                  {(d) => (
                    <div class="group/diag flex w-full items-center gap-1 rounded-xs px-1 transition-colors hover:bg-row-hover">
                      <Button
                        variant="ghost"
                        size="xs"
                        class="flex min-w-0 flex-1 justify-start gap-2 rounded-xs px-1.5 py-1 text-left font-mono text-2xs font-normal hover:bg-transparent"
                        onClick={() =>
                          void ide.openFile(d().path, undefined, {
                            line: d().line,
                            column: d().column,
                          })
                        }
                      >
                        <span
                          class={`inline-flex flex-none items-center [&_svg]:size-3.5 ${d().severity === "error" ? "text-danger" : d().severity === "warning" ? "text-warning" : "text-river-deep"}`}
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
                        <span class="flex-none text-2xs tabular-nums text-ink-faint">
                          {d().path}:{d().line}:{d().column}
                        </span>
                      </Button>
                      <Button
                        variant="icon"
                        size="xs"
                        class="size-6 min-h-0 min-w-0 flex-none rounded-pill text-ink-muted opacity-55 transition-opacity group-hover/diag:opacity-100 focus-visible:opacity-100 hover:text-river-deep"
                        aria-label={t("workspace.ideAgentFixDiagnostic")}
                        data-tip={t("workspace.ideAgentFixDiagnostic")}
                        onClick={() =>
                          ide.openAgentWithPrompt(
                            `Fix this ${d().severity} in \`${d().path}:${d().line}:${d().column}\`:\n${d().message}`,
                          )
                        }
                      >
                        <Icon name="agent" />
                      </Button>
                    </div>
                  )}
                </For>
              </Show>
            </div>
          </div>
        </Show>

        <Show when={activeTab() === "services"}>
          <div class="grid h-full min-h-0 grid-cols-[minmax(8.5rem,11rem)_minmax(0,1fr)]">
            <div class="min-h-0 overflow-y-auto border-e border-line-subtle p-1.5">
              <For each={ide.state.processes} keyed={(p) => p.name}>
                {(proc) => (
                  <Button
                    variant="ghost"
                    size="xs"
                    class={`flex w-full justify-between gap-2 rounded-xs px-2 py-1 text-left text-xs ${currentService()?.name === proc().name ? "bg-accent text-ink" : "text-ink-soft"}`}
                    onClick={() => {
                      stickToBottom = true;
                      ide.patchState({ focusedService: proc().name });
                    }}
                  >
                    <span class="truncate font-medium">{proc().label ?? proc().name}</span>
                    <span class={`size-2 flex-none rounded-full ${procDot(proc().state)}`} />
                  </Button>
                )}
              </For>
            </div>
            <div class="flex min-h-0 flex-col">
              <Show
                when={currentService()}
                fallback={
                  <p class="m-0 p-3 text-xs text-ink-faint">
                    {ide.state.processStatus || "No workspace services declared."}
                  </p>
                }
              >
                {(svc) => (
                  <>
                    <div class="flex flex-none flex-wrap items-center justify-between gap-2 border-b border-line-subtle px-2.5 py-1 text-xs">
                      <div class="flex min-w-0 items-center gap-2">
                        <span class={`size-2 flex-none rounded-full ${procDot(svc().state)}`} />
                        <strong class="truncate font-medium text-ink">
                          {svc().label ?? svc().name}
                        </strong>
                        <span class="font-mono text-2xs text-ink-faint">
                          {svc().state}
                          {svc().exitCode !== undefined ? ` (exit ${svc().exitCode})` : ""}
                        </span>
                      </div>
                      <div class="flex flex-none items-center gap-1">
                        <Show when={serviceSpans().length > 0}>
                          <Button
                            variant="ghost"
                            size="xs"
                            class="h-6 min-h-6 gap-1 px-2 text-xs text-river-deep"
                            data-tip={t("workspace.ideAgentFixLogs")}
                            onClick={() =>
                              ide.openAgentWithPrompt(
                                `Investigate these logs from service \`${svc().label ?? svc().name}\`:\n\`\`\`\n${serviceSpans()
                                  .map((s) => s.text)
                                  .join("")
                                  .slice(-2_400)}\n\`\`\``,
                              )
                            }
                          >
                            <Icon name="agent" />
                            <span>{t("workspace.ideTabAgent")}</span>
                          </Button>
                        </Show>
                        <Input
                          type="text"
                          aria-label="Filter service logs"
                          placeholder="Filter logs…"
                          class="h-6 min-h-0 w-32 rounded-xs border border-line-subtle bg-input px-2 py-0 font-mono text-2xs text-ink outline-none focus:border-line-accent"
                          value={serviceFilter()}
                          onValueChange={setServiceFilter}
                        />
                        <IDEIconBtn
                          icon="copy"
                          label="Copy logs"
                          onClick={() =>
                            void navigator.clipboard
                              ?.writeText(visibleServiceOutput())
                              .then(() => ide.showNotice("Copied service logs."))
                              .catch(() => {})
                          }
                        />
                        <IDEIconBtn
                          icon="clear-all"
                          label="Clear logs"
                          onClick={() =>
                            setClearedAt((p) => ({
                              ...p,
                              [svc().name]: svc().totalBytes ?? svc().output.length,
                            }))
                          }
                        />
                        <Show when={svc().state === "running" && svc().name.startsWith("app")}>
                          <Button
                            variant="pill"
                            size="xs"
                            class="h-6 min-h-6 px-2 text-2xs"
                            onClick={() => ide.openPreview(svc().name, svc().label ?? svc().name)}
                          >
                            <span>{t("common.preview")}</span>
                            <Icon name="arrow-up-right" />
                          </Button>
                        </Show>
                        <Show when={ide.canWrite()}>
                          <Button
                            variant="ghost"
                            size="xs"
                            disabled={busyProcess() === svc().name}
                            class="h-6 min-h-6 px-2 text-2xs"
                            onClick={() =>
                              void runService(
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
                            class="h-6 min-h-6 px-2 text-2xs"
                            onClick={() => void runService(svc(), "restart")}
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
                      class="m-0 min-h-0 flex-1 overflow-auto whitespace-pre-wrap p-3 font-mono text-2xs leading-relaxed text-ink-soft"
                    >
                      <For each={serviceSpans()} keyed={(s) => s.key}>
                        {(span) => <span class={span().cls}>{linkify(span().text)}</span>}
                      </For>
                    </pre>
                  </>
                )}
              </Show>
            </div>
          </div>
        </Show>

        <div
          class="flex h-full min-h-0 overflow-hidden"
          style={{ background: terminalBg() }}
          hidden={activeTab() !== "terminal"}
        >
          <Show
            when={ide.runtimeReady() && terminals().length > 0}
            fallback={
              <p class="m-0 p-3 text-xs text-ink-faint">
                {ide.runtimeReady()
                  ? "Click + to open a Linux terminal."
                  : "Start the workspace to open a terminal."}
              </p>
            }
          >
            <For each={terminals()} keyed={(x) => x.id}>
              {(term) => (
                <XTermPane
                  terminalID={term().id}
                  connectionState={termStates()[term().id] ?? "connecting"}
                  initialCommand={term().initialCommand}
                  onHandle={(h) =>
                    h ? termHandles.set(term().id, h) : termHandles.delete(term().id)
                  }
                  onTitleChange={(title) =>
                    setTerminals((p) =>
                      p.map((x) => (x.id === term().id ? { ...x, name: title } : x)),
                    )
                  }
                  onStateChange={(st) => setTermStates((p) => ({ ...p, [term().id]: st }))}
                  visible={
                    ide.state.consoleOpen &&
                    activeTab() === "terminal" &&
                    activeTermID() === term().id
                  }
                />
              )}
            </For>
          </Show>
        </div>
      </div>
    </div>
  );
}
