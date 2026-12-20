import * as browser from "@theia/core/lib/browser";
import { ThemeService } from "@theia/core/lib/browser/theming";
import { inject, injectable, optional } from "@theia/core/shared/inversify";
import { FileNavigatorContribution } from "@theia/navigator/lib/browser/navigator-contribution";
import { codicon, consoleRow, el, iconBtn } from "./kabiro-dom";
import * as rtCtx from "./kabiro-runtime-context";
import * as term from "./kabiro-terminal-widget";
import type { KabiroThemeMode } from "./kabiro-theme";

export const kabiroRuntimeWidgetID = "kabiro-runtime";
type Ref = rtCtx.KabiroRuntimeReference;
type Proc = rtCtx.RuntimeProcess;
type TermSession = { readonly id: string; readonly name: string };
const grp = (c: string, l: string) => el("div", { class: c, role: "group", "aria-label": l });

@injectable()
export class KabiroRuntimeWidget extends browser.BaseWidget {
  readonly #header = el("div", "kabiro-console-header");
  readonly #serviceList = grp("kabiro-runtime-processes", "Workspace processes");
  readonly #terminalList = grp("kabiro-console-terminals", "Terminal sessions");
  readonly #terminalPanels = el("div", { class: "kabiro-terminal-panels", hidden: true });
  readonly #statusBanner = el("div", {
    class: "kabiro-compute-status",
    role: "status",
    hidden: true,
  });
  readonly #output = el(
    "pre",
    {
      class: "kabiro-runtime-output wrap",
      "aria-label": "Process output",
      "aria-live": "off",
      tabIndex: 0,
    },
    "Connecting to Workspace services…",
  );
  readonly #sidebar = el(
    "aside",
    { class: "kabiro-console-sidebar", "aria-label": "Terminal and service sessions" },
    this.#serviceList,
    this.#terminalList,
  );
  readonly #stage = el(
    "div",
    "kabiro-console-stage",
    this.#statusBanner,
    this.#output,
    this.#terminalPanels,
  );
  readonly #views = new Map<string, term.TerminalView>();
  readonly #reconnect = rtCtx.createReconnectTimer({ baseMs: 1_000, maxMs: 5_000 });
  #hideTimer?: ReturnType<typeof setTimeout>;
  readonly #visibility = () => {
    if (document.hidden) {
      if (!this.#hideTimer) {
        this.#hideTimer = setTimeout(() => {
          this.#hideTimer = undefined;
          if (document.hidden) this.#disconnect();
        }, 30_000);
      }
      return;
    }
    if (this.#hideTimer) {
      clearTimeout(this.#hideTimer);
      this.#hideTimer = undefined;
    }
    this.#connect();
  };
  readonly #subs: Array<{ dispose(): void } | undefined>;
  #svcName = "app";
  #termID?: string;
  #termSeq = 0;
  #procs: Proc[] = [];
  #terms: TermSession[] = [];
  #events?: EventSource;
  #busy?: string;
  #renderedSvc?: string;
  #err?: string;
  #rt?: Ref;

  constructor(@optional() @inject(ThemeService) private readonly themes?: ThemeService) {
    super();
    this.id = kabiroRuntimeWidgetID;
    Object.assign(this.title, {
      label: "Terminal",
      caption: "Workspace terminal and running services",
      closable: true,
    });
    this.node.classList.add("kabiro-runtime-widget", "kabiro-console-widget");
    this.node.setAttribute("role", "region");
    this.node.setAttribute("aria-label", "Workspace terminal and services");
    this.node.append(this.#header, el("div", "kabiro-console-body", this.#stage, this.#sidebar));
    this.#subs = [
      rtCtx.kabiroRuntimeContext.subscribe((s) => {
        this.#dropViews((v) => !rtCtx.kabiroRuntimeContext.allowsWrite(v.runtime.workspaceID));
        if (this.#termID && !this.#canWrite()) {
          this.#termID = undefined;
          this.#svcName = this.#defaultSvc();
        }
        this.#onRuntime(rtCtx.readyRuntime(s));
      }),
      this.themes?.onDidColorThemeChange(() => {
        const [m, o] = [this.#mode(), term.resolveTerminalThemeOptions()];
        for (const v of this.#views.values()) v.setTheme(m, o);
      }),
    ];
    document.addEventListener("visibilitychange", this.#visibility);
  }

  #canWrite = () =>
    Boolean(this.#rt && rtCtx.kabiroRuntimeContext.allowsWrite(this.#rt.workspaceID));
  #activeView = () => (this.#termID ? this.#views.get(this.#termID) : undefined);
  #defaultSvc = () =>
    this.#procs.find((p) => p.name === "app")?.name ?? this.#procs[0]?.name ?? "app";
  #selectedSvc = () =>
    this.#termID
      ? undefined
      : (this.#procs.find((p) => p.name === this.#svcName) ?? this.#procs[0]);
  #mode = (): KabiroThemeMode =>
    (this.themes?.getCurrentTheme().type ?? document.documentElement.dataset.kabiroTheme) === "dark"
      ? "dark"
      : "light";

  #dropViews(pred: (v: term.TerminalView) => boolean) {
    for (const [id, v] of this.#views) {
      if (!pred(v)) continue;
      v.dispose();
      this.#views.delete(id);
    }
  }

  #onRuntime(next: Ref | undefined) {
    if (
      next &&
      this.#rt?.workspaceID === next.workspaceID &&
      this.#rt.attemptID === next.attemptID
    ) {
      this.#connect();
      return this.#render();
    }
    this.#disconnect();
    this.#dropViews((v) => !next || v.runtime.attemptID !== next.attemptID);
    this.#rt = next;
    this.#procs = [];
    this.#terms = [];
    this.#termSeq = 0;
    this.#renderedSvc = this.#err = this.#termID = undefined;
    this.#svcName = "app";
    this.#render();
    this.#connect();
  }

  focusService(name?: string) {
    this.#termID = undefined;
    this.#svcName =
      (name && this.#procs.find((p) => p.name === name)?.name) ??
      this.#procs.find((p) => p.state === "failed")?.name ??
      (this.#procs.length === 0 ? name : undefined) ??
      this.#defaultSvc();
    this.#render();
    this.#output.focus({ preventScroll: true });
  }

  openOrCreateTerminal() {
    if (!this.#canWrite()) return;
    if (!this.#terms[0]) return this.#createTerminal();
    this.#selectTerminal(this.#terms[0].id);
  }

  #selectTerminal(id: string) {
    this.#termID = id;
    this.#render();
    const v = this.#views.get(id);
    v?.reconnect();
    v?.focus();
  }

  override dispose() {
    for (const s of this.#subs) s?.dispose();
    document.removeEventListener("visibilitychange", this.#visibility);
    this.#disconnect();
    this.#dropViews(() => true);
    super.dispose();
  }

  protected override onAfterAttach(m: browser.Message) {
    super.onAfterAttach(m);
    this.#connect();
    this.#render();
  }
  protected override onAfterShow(m: browser.Message) {
    super.onAfterShow(m);
    this.#connect();
    this.#render();
    const v = this.#activeView();
    v?.show(true);
    v?.reconnect();
  }
  protected override onActivateRequest(m: browser.Message) {
    super.onActivateRequest(m);
    const v = this.#activeView();
    if (v) {
      v.reconnect();
      v.focus();
    } else if (!this.#termID) this.#output.focus({ preventScroll: true });
  }
  protected override onBeforeHide(m: browser.Message) {
    this.#disconnect();
    super.onBeforeHide(m);
  }

  #disconnect() {
    if (this.#hideTimer) {
      clearTimeout(this.#hideTimer);
      this.#hideTimer = undefined;
    }
    this.#reconnect.cancel();
    this.#events?.close();
    this.#events = undefined;
  }

  #connect() {
    const rt = this.#rt;
    if (this.#events || !this.isAttached || !this.isVisible || document.hidden || !rt) return;
    this.#reconnect.cancel();
    const src = new EventSource(rtCtx.kabiroRuntimePath(rt, "processes/events"), {
      withCredentials: true,
    });
    this.#events = src;
    const applyProcesses = (next: Proc[]) => {
      const key = (list: readonly Proc[]) =>
        list.map((p) => `${p.name}:${p.state}:${p.exitCode ?? ""}`).join("|");
      const [prev, prevSvc] = [key(this.#procs), this.#svcName];
      this.#procs = next;
      if (!this.#termID && !this.#procs.some((p) => p.name === this.#svcName))
        this.#svcName = this.#defaultSvc();
      if (prev === key(this.#procs) && prevSvc === this.#svcName) this.#renderOutput();
      else this.#render();
    };
    src.addEventListener("snapshot", (ev) => {
      if (this.#events !== src || this.#rt?.attemptID !== rt.attemptID) return;
      this.#reconnect.reset();
      try {
        const val = JSON.parse((ev as MessageEvent<string>).data) as { processes?: Proc[] };
        applyProcesses(Array.isArray(val.processes) ? val.processes : []);
      } catch {
        this.#output.textContent = "Process events are unavailable.";
      }
    });
    src.addEventListener("delta", (ev) => {
      if (this.#events !== src || this.#rt?.attemptID !== rt.attemptID) return;
      this.#reconnect.reset();
      try {
        const val = JSON.parse((ev as MessageEvent<string>).data) as rtCtx.RuntimeProcessDelta;
        applyProcesses(rtCtx.applyProcessDelta(this.#procs, val));
      } catch {
        this.#output.textContent = "Process events are unavailable.";
      }
    });
    src.addEventListener("error", () => {
      if (this.#events !== src) return;
      this.#disconnect();
      this.#output.textContent = "Workspace services are reconnecting…";
      rtCtx.kabiroRuntimeContext.refresh(rt);
      this.#reconnect.schedule(() => this.#rt?.attemptID === rt.attemptID && this.#connect());
    });
  }

  #createTerminal() {
    if (!this.#canWrite() || this.#terms.length >= 8) return;
    const next: TermSession = {
      id: crypto.randomUUID().replaceAll("-", ""),
      name: `Terminal ${++this.#termSeq}`,
    };
    this.#terms = [...this.#terms, next];
    this.#selectTerminal(next.id);
  }

  #render() {
    const rt = this.#rt;
    if (!rt) return this.#renderUnavailable();
    const [canWrite, tid, sel] = [this.#canWrite(), this.#termID, this.#selectedSvc()];
    const curTerm = tid ? this.#terms.find((t) => t.id === tid) : undefined;
    this.#sidebar.hidden = false;
    this.#statusBanner.hidden = true;
    this.#statusBanner.replaceChildren();

    const svcBtns: HTMLElement[] = [];
    if (sel && sel.name !== "setup") {
      const [name, busy, canStart] = [
        rtCtx.processLabel(sel),
        this.#busy === sel.name,
        sel.state === "stopped" || sel.state === "failed",
      ];
      const life = canStart ? "Start" : "Stop";
      svcBtns.push(
        iconBtn("debug-restart", "Restart", () => void this.#runAction(sel, "restart"), {
          control: "process-restart",
          disabled: !canWrite || busy || sel.state === "starting" || sel.state === "stopping",
          title: canWrite ? `Restart ${name}` : "Observation mode.",
        }),
        iconBtn(
          canStart ? "play" : "debug-stop",
          life,
          () => void this.#runAction(sel, canStart ? "start" : "stop"),
          {
            control: "process-lifecycle",
            disabled: !canWrite || busy || sel.state === "stopping",
            title: canWrite ? `${life} ${name}` : "Observation mode.",
            busy,
          },
        ),
        iconBtn(
          "link-external",
          "Preview",
          () => void rtCtx.openKabiroPreview(rt, sel.name, name),
          {
            control: "process-preview",
            disabled: sel.state !== "running",
            title: `Open ${name} in Preview`,
          },
        ),
      );
    }

    this.#header.replaceChildren(
      el(
        "div",
        "kabiro-console-header-left",
        tid
          ? codicon("terminal", "kabiro-console-kind-icon")
          : sel && el("span", `kabiro-runtime-state ${sel.state}`),
        el(
          "strong",
          "kabiro-console-active-title",
          tid ? (curTerm?.name ?? "Terminal") : sel ? rtCtx.processLabel(sel) : "Workspace",
        ),
        (tid || sel) &&
          el(
            "span",
            "kabiro-console-active-meta",
            tid ? "Interactive shell" : sel ? rtCtx.processStateLabel(sel) : "",
          ),
      ),
      el(
        "div",
        "kabiro-console-header-actions",
        ...svcBtns,
        tid &&
          iconBtn("clear-all", "Clear", () => this.#views.get(tid)?.clear(), {
            title: "Clear terminal",
            control: "clear",
          }),
        tid &&
          iconBtn("trash", "Close terminal", () => void this.#closeTerminal(tid), {
            control: "terminal-close",
          }),
        iconBtn("add", "New terminal", () => this.#createTerminal(), {
          title: canWrite ? "New Linux terminal (bash)" : "Observation mode.",
          disabled: !canWrite || this.#terms.length >= 8,
          control: "new-terminal",
        }),
      ),
    );

    const row = (
      active: boolean,
      cls: string,
      ds: Record<string, string>,
      click: () => void,
      content: HTMLElement[],
      actions?: HTMLElement,
    ) =>
      consoleRow(
        active,
        el(
          "button",
          {
            type: "button",
            class: `${cls}${active ? " active" : ""}`,
            dataset: ds,
            "aria-pressed": String(active),
            on: { click },
          },
          ...content,
        ),
        actions,
      );

    this.#serviceList.replaceChildren(
      ...(this.#procs.length
        ? [
            el("div", "kabiro-console-section-title", "Services"),
            ...this.#procs.map((p) =>
              row(
                !tid && this.#svcName === p.name,
                "kabiro-runtime-process",
                { process: p.name },
                () => {
                  this.#termID = undefined;
                  this.#svcName = p.name;
                  this.#render();
                },
                [
                  el("span", `kabiro-runtime-state ${p.state}`),
                  el(
                    "span",
                    "kabiro-console-row-copy",
                    el("strong", null, rtCtx.processLabel(p)),
                    el("small", null, rtCtx.processStateLabel(p)),
                  ),
                ],
              ),
            ),
          ]
        : []),
    );
    this.#terminalList.replaceChildren(
      el("div", "kabiro-console-section-title", "Terminals"),
      ...(this.#terms.length === 0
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
        : this.#terms.map((t) =>
            row(
              tid === t.id,
              "kabiro-runtime-process kabiro-console-terminal-btn",
              { terminal: t.id },
              () => this.#selectTerminal(t.id),
              [codicon("terminal", "kabiro-console-kind-icon"), el("strong", null, t.name)],
              el(
                "div",
                "kabiro-console-row-actions",
                iconBtn("close", `Close ${t.name}`, () => void this.#closeTerminal(t.id)),
              ),
            ),
          )),
    );

    if (canWrite && this.isVisible) {
      const [mode, opts] = [this.#mode(), term.resolveTerminalThemeOptions()];
      for (const t of this.#terms) {
        if (this.#views.has(t.id)) continue;
        const view = new term.TerminalView(t.id, rt, getComputedStyle(this.node), mode, opts);
        this.#views.set(t.id, view);
        this.#terminalPanels.append(view.host);
      }
    }
    const showTerm = Boolean(tid && canWrite);
    for (const v of this.#views.values())
      v.show(showTerm && this.isVisible && v.runtime.attemptID === rt.attemptID && v.id === tid);
    this.#terminalPanels.hidden = !showTerm;
    this.#output.hidden = showTerm;

    const alert = this.#stage.querySelector<HTMLElement>(".kabiro-runtime-error");
    if (!this.#err || showTerm) alert?.remove();
    else if (alert) alert.textContent = this.#err;
    else
      this.#stage.insertBefore(
        el("p", { class: "kabiro-runtime-error", role: "alert" }, this.#err),
        this.#output,
      );
    if (!showTerm) this.#renderOutput();
  }

  #renderOutput() {
    if (!this.#rt || (this.#termID && this.#canWrite())) return;
    const sel = this.#selectedSvc();
    const [switched, prev] = [sel?.name !== this.#renderedSvc, this.#output.scrollTop];
    const atBottom = this.#output.scrollHeight - prev - this.#output.clientHeight < 8;
    this.#renderedSvc = sel?.name;
    this.#output.setAttribute("aria-live", "off");
    this.#output.textContent =
      sel?.output || `${sel ? rtCtx.processLabel(sel) : "Workspace"} has no output yet.`;
    this.#output.scrollTop = switched || atBottom ? this.#output.scrollHeight : prev;
  }

  #renderUnavailable() {
    const state = rtCtx.kabiroRuntimeContext.value;
    for (const b of [this.#header, this.#serviceList, this.#terminalList, this.#statusBanner])
      b.replaceChildren();
    for (const b of [this.#sidebar, this.#terminalPanels, this.#statusBanner]) b.hidden = true;
    for (const v of this.#views.values()) v.show(false);
    this.#output.hidden = false;
    this.#output.textContent = rtCtx.runtimePreparationCopy(state);
    this.#output.setAttribute("aria-live", "polite");
    if (!state || !rtCtx.UNAVAILABLE_RUNTIME_STATES.has(state.state)) return;
    const a = rtCtx.computeLifecycleAction(
      state,
      rtCtx.kabiroRuntimeContext.allowsWrite(state.workspaceID),
    );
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

  async #closeTerminal(id: string) {
    const view = this.#views.get(id);
    const rt = view?.runtime ?? this.#rt;
    if (!rt || (view && !view.beginClose())) return;
    try {
      await term.closeKabiroTerminalSession(rt, id);
    } catch {
      view?.cancelClose();
      view?.write("\r\nTerminal close failed. Retry closing this session.\r\n");
      return;
    }
    this.#views.get(id)?.dispose();
    this.#views.delete(id);
    if (this.#rt?.attemptID !== rt.attemptID) return;
    this.#terms = this.#terms.filter((t) => t.id !== id);
    if (this.#termID === id) {
      this.#termID = this.#terms[0]?.id;
      if (!this.#termID) this.#svcName = this.#defaultSvc();
    }
    this.#render();
  }

  async #runAction(p: Proc, action: "start" | "stop" | "restart") {
    const rt = this.#rt;
    if (!rt || this.#busy || p.name === "setup") return;
    this.#busy = p.name;
    this.#err = undefined;
    this.#render();
    try {
      await rtCtx.runKabiroProcessAction(rt, p.name, action);
    } catch (e) {
      if (this.#rt?.attemptID === rt.attemptID)
        this.#err = e instanceof Error ? e.message : "Process action failed.";
    } finally {
      this.#busy = undefined;
      if (this.#rt?.attemptID === rt.attemptID) this.#render();
    }
  }
}

@injectable()
export class KabiroRuntimeContribution extends browser.AbstractViewContribution<KabiroRuntimeWidget> {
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
  async initializeLayout() {
    const opts = { activate: false, reveal: true };
    await Promise.all([this.navigator.openView(opts), this.openView(opts)]);
  }
}
