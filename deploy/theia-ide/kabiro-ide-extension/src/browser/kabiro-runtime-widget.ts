import { AbstractViewContribution } from "@theia/core/lib/browser/shell/view-contribution";
import { ThemeService } from "@theia/core/lib/browser/theming";
import { BaseWidget, type Message } from "@theia/core/lib/browser/widgets/widget";
import { inject, injectable, optional } from "@theia/core/shared/inversify";
import { FileNavigatorContribution } from "@theia/navigator/lib/browser/navigator-contribution";
import {
  codicon,
  consoleRow,
  el,
  iconBtn,
  menuItem,
  mountFloatingMenu,
  mountInlineRename,
} from "./kabiro-dom";
import {
  buildServiceActions,
  computeLifecycleAction,
  createReconnectTimer,
  type KabiroRuntimeReference,
  kabiroProcessHub,
  kabiroRuntimeContext,
  kabiroRuntimePath,
  processLabel,
  processStateLabel,
  type RuntimeProcess,
  readyRuntime,
  runKabiroProcessAction,
  runtimePreparationCopy,
  UNAVAILABLE_RUNTIME_STATES,
} from "./kabiro-runtime-context";
import {
  closeKabiroTerminalSession,
  nextStoredTerminal,
  readStoredTerminals,
  resolveTerminalThemeOptions,
  type StoredTerminal,
  TerminalView,
  writeStoredTerminals,
} from "./kabiro-terminal-widget";
import type { KabiroThemeMode } from "./kabiro-theme";
import { kabiroWriteContext } from "./kabiro-write-context";

type ActiveSelection = { kind: "service"; name: string } | { kind: "terminal"; id: string };

export const kabiroRuntimeWidgetID = "kabiro-runtime";

@injectable()
export class KabiroRuntimeWidget extends BaseWidget {
  readonly #header = el("div", "kabiro-console-header");
  readonly #serviceList = el("div", {
    class: "kabiro-runtime-processes",
    role: "group",
    "aria-label": "Workspace processes",
  });
  readonly #terminalList = el("div", {
    class: "kabiro-console-terminals",
    role: "group",
    "aria-label": "Terminal sessions",
  });
  readonly #sidebar = el(
    "aside",
    { class: "kabiro-console-sidebar", "aria-label": "Terminal and service sessions" },
    this.#serviceList,
    this.#terminalList,
  );
  readonly #output = el(
    "pre",
    {
      class: "kabiro-runtime-output wrap",
      "aria-label": "Process output",
      "aria-live": "off",
      tabIndex: 0,
      on: {
        keydown: (e) => {
          const k = e.key.toLowerCase();
          if ((e.metaKey && k === "k") || (e.ctrlKey && k === "l")) {
            e.preventDefault();
            this.#clearActiveOutput();
          }
        },
      },
    },
    "Connecting to Workspace services…",
  );
  readonly #terminalPanels = el("div", { class: "kabiro-terminal-panels", hidden: true });
  readonly #statusBanner = el("div", {
    class: "kabiro-compute-status",
    role: "status",
    hidden: true,
  });
  readonly #stage = el(
    "div",
    "kabiro-console-stage",
    this.#statusBanner,
    this.#output,
    this.#terminalPanels,
  );
  readonly #body = el("div", "kabiro-console-body", this.#stage, this.#sidebar);
  readonly #clearedOutput = new Map<string, string>();
  readonly #views = new Map<string, TerminalView>();
  readonly #catalogue = new Map<string, StoredTerminal[]>();
  readonly #reconnect = createReconnectTimer({ baseMs: 1_000, maxMs: 5_000 });
  readonly #visibility = () => (document.hidden ? this.#disconnect() : this.#connect());
  #selection: ActiveSelection = { kind: "service", name: "app" };
  #processes: RuntimeProcess[] = [];
  #terminals: StoredTerminal[] = [];
  #events: EventSource | undefined;
  #busyProcess: string | undefined;
  #renderedService: string | undefined;
  #actionError: string | undefined;
  #runtime: KabiroRuntimeReference | undefined;
  #contextMenu: HTMLElement | undefined;
  readonly #subs: Array<{ dispose(): void } | undefined>;

  constructor(@optional() @inject(ThemeService) private readonly themes?: ThemeService) {
    super();
    this.id = kabiroRuntimeWidgetID;
    this.title.label = "Terminal";
    this.title.caption = "Workspace terminal and running services";
    this.title.closable = true;
    this.node.classList.add("kabiro-runtime-widget", "kabiro-console-widget");
    this.node.setAttribute("role", "region");
    this.node.setAttribute("aria-label", "Workspace terminal and services");
    this.node.append(this.#header, this.#body);
    kabiroProcessHub.attach(this);

    this.#subs = [
      kabiroRuntimeContext.subscribe((s) => this.#onRuntimeChange(readyRuntime(s))),
      kabiroWriteContext.subscribe(() => {
        this.#disposeViewsWhere((v) => !kabiroWriteContext.allows(v.runtime.workspaceID));
        if (
          this.#termID() &&
          this.#runtime &&
          !kabiroWriteContext.allows(this.#runtime.workspaceID)
        )
          this.#selection = { kind: "service", name: this.#defaultService() };
        this.#render();
      }),
      this.themes?.onDidColorThemeChange(() => {
        const mode = this.#themeMode();
        const opts = resolveTerminalThemeOptions();
        for (const v of this.#views.values()) v.setTheme(mode, opts);
      }),
    ];
    document.addEventListener("visibilitychange", this.#visibility);
  }

  #termID = () => (this.#selection.kind === "terminal" ? this.#selection.id : undefined);
  #defaultService = () =>
    this.#processes.find((p) => p.name === "app")?.name ?? this.#processes[0]?.name ?? "app";
  #selectedService = () =>
    this.#selection.kind === "service"
      ? (this.#processes.find((p) => p.name === (this.#selection as { name: string }).name) ??
        this.#processes[0])
      : undefined;
  #themeMode = (): KabiroThemeMode =>
    (this.themes
      ? this.themes.getCurrentTheme().type
      : document.documentElement.dataset.kabiroTheme) === "dark"
      ? "dark"
      : "light";

  #onRuntimeChange(next: KabiroRuntimeReference | undefined) {
    if (
      next &&
      this.#runtime?.workspaceID === next.workspaceID &&
      this.#runtime.attemptID === next.attemptID
    ) {
      this.#connect();
      this.#render();
      return;
    }
    const active = document.activeElement as HTMLElement | null;
    const computeFocused =
      (active && this.node.contains(active) && active.dataset.control === "compute-lifecycle") ||
      (active === this.#output && this.#output.dataset.computeFocus === "true");
    this.#disconnect();
    this.#disposeViewsWhere((v) => !next || v.runtime.attemptID !== next.attemptID);
    this.#runtime = next;
    this.#processes = [];
    kabiroProcessHub.publish([]);
    this.#renderedService = undefined;
    this.#actionError = undefined;
    this.#terminals = next
      ? (this.#catalogue.get(next.attemptID) ?? readStoredTerminals(next))
      : [];
    // Default to primary service logs on startup so no idle PTY blocks automatic Pause.
    this.#selection = { kind: "service", name: "app" };
    this.#render();
    if (computeFocused) {
      const ctrl = this.node.querySelector<HTMLButtonElement>('[data-control="compute-lifecycle"]');
      if (ctrl?.disabled) {
        this.#output.dataset.computeFocus = "true";
        this.#output.focus();
      } else {
        delete this.#output.dataset.computeFocus;
        ctrl?.focus();
      }
    }
    this.#connect();
  }

  #disposeViewsWhere(pred: (view: TerminalView) => boolean) {
    for (const [id, view] of this.#views) {
      if (!pred(view)) continue;
      view.dispose();
      this.#views.delete(id);
    }
  }
  #focusTerminal(id: string) {
    const v = this.#views.get(id);
    v?.reconnect();
    v?.focus();
  }
  focusService(name?: string) {
    const target =
      (name && this.#processes.find((p) => p.name === name)?.name) ??
      this.#processes.find((p) => p.state === "failed")?.name ??
      (this.#processes.length === 0 ? name : undefined) ??
      this.#defaultService();
    this.#selection = { kind: "service", name: target };
    this.#render();
    this.#output.focus({ preventScroll: true });
  }
  openOrCreateTerminal() {
    if (!this.#runtime || !kabiroWriteContext.allows(this.#runtime.workspaceID)) return;
    if (!this.#terminals[0]) return this.#createTerminal();
    this.#selectTerminal(this.#terminals[0].id);
  }
  #selectTerminal(id: string) {
    this.#selection = { kind: "terminal", id };
    this.#saveTerminals();
    this.#render();
    this.#focusTerminal(id);
  }
  triggerProcessAction(name: string, action: "start" | "stop" | "restart") {
    const p = this.#processes.find((c) => c.name === name);
    return p ? this.#runAction(p, action) : Promise.resolve();
  }
  override dispose(): void {
    kabiroProcessHub.detach(this);
    this.#closeContextMenu();
    for (const sub of this.#subs) sub?.dispose();
    document.removeEventListener("visibilitychange", this.#visibility);
    this.#disconnect();
    this.#disposeViewsWhere(() => true);
    super.dispose();
  }
  protected override onAfterAttach(msg: Message): void {
    super.onAfterAttach(msg);
    this.#connect();
    this.#render();
  }
  protected override onAfterShow(msg: Message): void {
    super.onAfterShow(msg);
    this.#connect();
    this.#render();
    const v = this.#termID() ? this.#views.get(this.#termID() ?? "") : undefined;
    v?.show(true);
    v?.reconnect();
  }
  protected override onActivateRequest(msg: Message): void {
    super.onActivateRequest(msg);
    const tid = this.#termID();
    if (tid) this.#focusTerminal(tid);
    else this.#output.focus({ preventScroll: true });
  }
  protected override onBeforeHide(msg: Message): void {
    this.#closeContextMenu();
    this.#disconnect();
    super.onBeforeHide(msg);
  }
  #disconnect() {
    this.#reconnect.cancel();
    this.#events?.close();
    this.#events = undefined;
  }
  #connect() {
    const rt = this.#runtime;
    if (this.#events || !this.isAttached || !this.isVisible || document.hidden || !rt) return;
    this.#reconnect.cancel();
    const src = new EventSource(kabiroRuntimePath(rt, "processes/events"), {
      withCredentials: true,
    });
    this.#events = src;
    src.addEventListener("snapshot", (event) => {
      if (this.#events !== src || this.#runtime?.attemptID !== rt.attemptID) return;
      this.#reconnect.reset();
      try {
        const val = JSON.parse((event as MessageEvent<string>).data) as {
          processes?: RuntimeProcess[];
        };
        this.#processes = Array.isArray(val.processes) ? val.processes : [];
        kabiroProcessHub.publish(this.#processes);
        if (
          this.#selection.kind === "service" &&
          !this.#processes.some((p) => p.name === (this.#selection as { name: string }).name)
        )
          this.#selection = { kind: "service", name: this.#defaultService() };
        this.#render();
      } catch {
        this.#output.textContent = "Process events are unavailable.";
      }
    });
    src.addEventListener("error", () => {
      if (this.#events !== src) return;
      this.#disconnect();
      this.#output.textContent = "Workspace services are reconnecting…";
      kabiroRuntimeContext.refresh(rt);
      this.#reconnect.schedule(() => {
        if (this.#runtime?.attemptID === rt.attemptID) this.#connect();
      });
    });
  }
  #saveTerminals() {
    if (!this.#runtime) return;
    this.#catalogue.set(this.#runtime.attemptID, this.#terminals);
    writeStoredTerminals(this.#runtime, this.#terminals, this.#termID());
  }
  #createTerminal() {
    if (
      !this.#runtime ||
      this.#terminals.length >= 8 ||
      !kabiroWriteContext.allows(this.#runtime.workspaceID)
    )
      return;
    const term = nextStoredTerminal(this.#terminals);
    this.#terminals = [...this.#terminals, term];
    this.#selectTerminal(term.id);
  }
  #clearActiveOutput() {
    const tid = this.#termID();
    if (tid) return this.#views.get(tid)?.clear();
    const sel = this.#selectedService();
    if (sel) {
      this.#clearedOutput.set(sel.name, sel.output);
      this.#render();
    }
  }
  #render() {
    const focused = this.node.contains(document.activeElement)
      ? (document.activeElement as HTMLElement)
      : undefined;
    const focus = (["control", "process", "terminal"] as const)
      .map((a) => [a, focused?.dataset[a]] as const)
      .find(([, v]) => Boolean(v));
    if (!this.#runtime) return this.#renderUnavailable();
    this.#sidebar.hidden = false;
    this.#statusBanner.hidden = true;
    this.#statusBanner.replaceChildren();
    this.#renderHeader(this.#runtime);
    this.#renderSidebar(this.#runtime);
    this.#renderStage(this.#runtime);
    if (focus?.[1])
      this.node.querySelector<HTMLElement>(`[data-${focus[0]}="${CSS.escape(focus[1])}"]`)?.focus();
  }
  #renderUnavailable() {
    const state = kabiroRuntimeContext.value;
    for (const box of [this.#header, this.#serviceList, this.#terminalList, this.#statusBanner])
      box.replaceChildren();
    for (const box of [this.#sidebar, this.#terminalPanels, this.#statusBanner]) box.hidden = true;
    for (const v of this.#views.values()) v.show(false);
    this.#output.hidden = false;
    this.#output.textContent = runtimePreparationCopy(state);
    this.#output.setAttribute("aria-live", "polite");
    if (!state || !UNAVAILABLE_RUNTIME_STATES.has(state.state)) return;
    const a = computeLifecycleAction(state, kabiroWriteContext.allows(state.workspaceID));
    this.#statusBanner.append(
      el(
        "button",
        {
          type: "button",
          disabled: a.disabled,
          dataset: { control: "compute-lifecycle" },
          "aria-busy": String(a.pending),
          on: { click: a.run },
        },
        a.label,
      ),
    );
    this.#statusBanner.hidden = false;
  }
  #serviceActions = (p: RuntimeProcess, rt: KabiroRuntimeReference, canWrite: boolean) =>
    buildServiceActions(
      p,
      rt,
      canWrite,
      this.#busyProcess === p.name,
      (a) => void this.#runAction(p, a),
    );
  #renderHeader(rt: KabiroRuntimeReference) {
    const canWrite = kabiroWriteContext.allows(rt.workspaceID);
    const tid = this.#termID();
    const sel = tid ? undefined : this.#selectedService();
    const term = tid ? this.#terminals.find((t) => t.id === tid) : undefined;
    const badge = tid
      ? codicon("terminal", "kabiro-console-kind-icon")
      : sel && el("span", `kabiro-runtime-state ${sel.state}`);
    const title = tid ? (term?.name ?? "Terminal") : sel ? processLabel(sel) : "Workspace";
    const meta = tid ? "Interactive shell" : sel ? processStateLabel(sel) : undefined;
    this.#header.replaceChildren(
      el(
        "div",
        "kabiro-console-header-left",
        badge,
        el("strong", "kabiro-console-active-title", title),
        meta && el("span", "kabiro-console-active-meta", meta),
      ),
      el(
        "div",
        "kabiro-console-header-actions",
        ...(sel && sel.name !== "setup"
          ? this.#serviceActions(sel, rt, canWrite).map((a) => iconBtn(a.icon, a.label, a.run, a))
          : []),
        iconBtn("clear-all", "Clear", () => this.#clearActiveOutput(), {
          title: tid ? "Clear terminal" : "Clear output (⌘K / Ctrl+L)",
          control: "clear",
        }),
        tid &&
          iconBtn("trash", "Close terminal", () => void this.#closeTerminal(tid), {
            title: "Close active terminal session",
            control: "terminal-close",
          }),
        iconBtn("add", "New terminal", () => this.#createTerminal(), {
          title: canWrite
            ? "New Linux terminal (bash)"
            : "Observation mode. Take over editing to open a terminal.",
          control: "new-terminal",
          disabled: !canWrite || this.#terminals.length >= 8,
        }),
      ),
    );
  }
  #renderSidebar(rt: KabiroRuntimeReference) {
    const canWrite = kabiroWriteContext.allows(rt.workspaceID);
    this.#serviceList.replaceChildren(
      ...(this.#processes.length
        ? [
            el("div", "kabiro-console-section-title", "Services"),
            ...this.#processes.map((p) => {
              const active = this.#selection.kind === "service" && this.#selection.name === p.name;
              const [restart, , preview] = this.#serviceActions(p, rt, canWrite);
              const btn = el(
                "button",
                {
                  type: "button",
                  class: active ? "kabiro-runtime-process active" : "kabiro-runtime-process",
                  dataset: { process: p.name },
                  "aria-pressed": String(active),
                  on: {
                    click: () => {
                      this.#selection = { kind: "service", name: p.name };
                      this.#render();
                    },
                  },
                },
                el("span", `kabiro-runtime-state ${p.state}`),
                el(
                  "span",
                  "kabiro-console-row-copy",
                  el("strong", null, processLabel(p)),
                  el("small", null, processStateLabel(p)),
                ),
              );
              const actions =
                p.name !== "setup" &&
                el(
                  "div",
                  "kabiro-console-row-actions",
                  iconBtn(restart.icon, "Restart service", restart.run, {
                    title: restart.title,
                    disabled: restart.disabled,
                  }),
                  iconBtn(preview.icon, "Open service preview", preview.run, {
                    title: `Open ${processLabel(p)} preview`,
                    disabled: preview.disabled,
                  }),
                );
              return consoleRow(active, btn, actions, (e) => {
                e.preventDefault();
                this.#openServiceMenu(e.clientX, e.clientY, p, rt, canWrite);
              });
            }),
          ]
        : []),
    );
    this.#terminalList.replaceChildren(
      el(
        "div",
        "kabiro-console-section-title",
        el("span", null, "Terminals"),
        iconBtn("add", "New terminal session", () => this.#createTerminal(), {
          title: "New Linux terminal",
          className: "kabiro-console-section-add",
          disabled: !canWrite || this.#terminals.length >= 8,
        }),
      ),
      ...(this.#terminals.length === 0
        ? [
            el(
              "button",
              {
                type: "button",
                class: "kabiro-console-spawn",
                disabled: !canWrite,
                on: { click: () => this.#createTerminal() },
              },
              codicon("terminal", "kabiro-console-kind-icon"),
              el("span", null, canWrite ? "New terminal" : "Read-only"),
            ),
          ]
        : this.#terminals.map((term) => {
            const active = this.#termID() === term.id;
            const rename = () =>
              mountInlineRename(btn, term.name, "Terminal name", (name) => {
                this.#terminals = this.#terminals.map((c) =>
                  c.id === term.id ? { ...c, name } : c,
                );
                this.#saveTerminals();
                this.#render();
              });
            const btn = el(
              "button",
              {
                type: "button",
                class: `kabiro-runtime-process kabiro-console-terminal-btn${active ? " active" : ""}`,
                title: `${term.name} · Double-click or press F2 to rename`,
                dataset: { terminal: term.id },
                "aria-pressed": String(active),
                on: {
                  click: () => this.#selectTerminal(term.id),
                  dblclick: rename,
                  keydown: (e) => {
                    if (e.key !== "F2") return;
                    e.preventDefault();
                    rename();
                  },
                },
              },
              codicon("terminal", "kabiro-console-kind-icon"),
              el("strong", null, term.name),
            );
            return consoleRow(
              active,
              btn,
              el(
                "div",
                "kabiro-console-row-actions",
                iconBtn("close", `Close ${term.name}`, () => void this.#closeTerminal(term.id)),
              ),
            );
          })),
    );
  }
  #renderStage(rt: KabiroRuntimeReference) {
    const canWrite = kabiroWriteContext.allows(rt.workspaceID);
    if (canWrite && this.isVisible) {
      const mode = this.#themeMode();
      const opts = resolveTerminalThemeOptions();
      for (const t of this.#terminals) {
        if (this.#views.has(t.id)) continue;
        const view = new TerminalView(t.id, rt, getComputedStyle(this.node), mode, opts);
        this.#views.set(t.id, view);
        this.#terminalPanels.append(view.host);
      }
    }
    const activeID = this.#termID();
    const showTerm = Boolean(activeID && canWrite);
    for (const v of this.#views.values())
      v.show(
        showTerm && this.isVisible && v.runtime.attemptID === rt.attemptID && v.id === activeID,
      );
    this.#terminalPanels.hidden = !showTerm;
    this.#output.hidden = showTerm;

    const alert = this.#stage.querySelector<HTMLElement>(".kabiro-runtime-error");
    if (!this.#actionError || showTerm) alert?.remove();
    else if (alert) alert.textContent = this.#actionError;
    else
      this.#stage.insertBefore(
        el("p", { class: "kabiro-runtime-error", role: "alert" }, this.#actionError),
        this.#output,
      );

    if (showTerm) return;
    const sel = this.#selectedService();
    const switched = sel?.name !== this.#renderedService;
    const prev = this.#output.scrollTop;
    const atBottom = this.#output.scrollHeight - prev - this.#output.clientHeight < 8;
    this.#renderedService = sel?.name;
    this.#output.setAttribute("aria-live", "off");
    const output = sel?.output ?? "";
    const cleared = sel ? this.#clearedOutput.get(sel.name) : undefined;
    this.#output.textContent =
      cleared !== undefined && output.startsWith(cleared)
        ? output.slice(cleared.length)
        : output || `${sel ? processLabel(sel) : "Workspace"} has no output yet.`;
    this.#output.scrollTop = switched || atBottom ? this.#output.scrollHeight : prev;
  }
  #openServiceMenu(
    x: number,
    y: number,
    p: RuntimeProcess,
    rt: KabiroRuntimeReference,
    canWrite: boolean,
  ) {
    this.#closeContextMenu();
    const item = (label: string, icon: string, disabled: boolean, fn: () => void) =>
      menuItem(label, icon, disabled, () => {
        this.#closeContextMenu();
        fn();
      });
    this.#contextMenu = mountFloatingMenu(
      el(
        "div",
        { class: "kabiro-console-menu", role: "menu" },
        ...(p.name !== "setup"
          ? this.#serviceActions(p, rt, canWrite).map((a) =>
              item(a.menu, a.icon, a.disabled, a.run),
            )
          : []),
        item("Clear output", "clear-all", false, () => {
          this.#clearedOutput.set(p.name, p.output);
          this.#render();
        }),
      ),
      { x, y },
      () => this.#closeContextMenu(),
    );
  }
  #closeContextMenu() {
    this.#contextMenu?.remove();
    this.#contextMenu = undefined;
  }
  async #closeTerminal(id: string) {
    const view = this.#views.get(id);
    const rt = view?.runtime ?? this.#runtime;
    if (!rt || (view && !view.beginClose())) return;
    try {
      await closeKabiroTerminalSession(rt, id);
    } catch {
      view?.cancelClose();
      view?.terminal.write(
        "\r\nTerminal close failed. Closure was not confirmed; retry closing this session.\r\n",
      );
      return;
    }
    this.#views.get(id)?.dispose();
    this.#views.delete(id);
    const retained = (this.#catalogue.get(rt.attemptID) ?? readStoredTerminals(rt)).filter(
      (t) => t.id !== id,
    );
    this.#catalogue.set(rt.attemptID, retained);
    writeStoredTerminals(rt, retained);
    if (this.#runtime?.attemptID !== rt.attemptID) return;
    this.#terminals = retained;
    if (this.#termID() === id)
      this.#selection = this.#terminals[0]
        ? { kind: "terminal", id: this.#terminals[0].id }
        : { kind: "service", name: this.#defaultService() };
    this.#saveTerminals();
    this.#render();
  }
  async #runAction(p: RuntimeProcess, action: "start" | "stop" | "restart") {
    const rt = this.#runtime;
    if (!rt || this.#busyProcess || p.name === "setup") return;
    this.#busyProcess = p.name;
    this.#actionError = undefined;
    this.#render();
    try {
      await runKabiroProcessAction(rt, p.name, action);
    } catch (cause) {
      if (this.#runtime?.attemptID === rt.attemptID)
        this.#actionError = cause instanceof Error ? cause.message : "Process action failed.";
    } finally {
      this.#busyProcess = undefined;
      if (this.#runtime?.attemptID === rt.attemptID) this.#render();
    }
  }
}

@injectable()
export class KabiroRuntimeContribution extends AbstractViewContribution<KabiroRuntimeWidget> {
  constructor(
    @inject(FileNavigatorContribution) private readonly navigator: FileNavigatorContribution,
  ) {
    super({
      widgetId: kabiroRuntimeWidgetID,
      widgetName: "Terminal",
      defaultWidgetOptions: { area: "bottom", rank: 50 },
      toggleCommandId: "kabiro.run.toggle",
    });
  }
  async initializeLayout(): Promise<void> {
    const opts = { activate: false, reveal: true };
    await Promise.all([this.navigator.openView(opts), this.openView(opts)]);
  }
}
