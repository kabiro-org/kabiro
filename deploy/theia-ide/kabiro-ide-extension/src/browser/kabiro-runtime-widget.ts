import * as browser from "@theia/core/lib/browser";
import { ThemeService } from "@theia/core/lib/browser/theming";
import { inject, injectable, optional } from "@theia/core/shared/inversify";
import { FileNavigatorContribution } from "@theia/navigator/lib/browser/navigator-contribution";
import { codicon, consoleRow, el, iconBtn, mountInlineRename } from "./kabiro-dom";
import * as rtCtx from "./kabiro-runtime-context";
import * as term from "./kabiro-terminal-widget";
import type { KabiroThemeMode } from "./kabiro-theme";

export const kabiroRuntimeWidgetID = "kabiro-runtime";
type Ref = rtCtx.KabiroRuntimeReference;
type Proc = rtCtx.RuntimeProcess;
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
  readonly #output: HTMLElement;
  readonly #sidebar: HTMLElement;
  readonly #stage: HTMLElement;
  readonly #cleared = new Map<string, string>();
  readonly #views = new Map<string, term.TerminalView>();
  readonly #catalogue = new Map<string, term.StoredTerminal[]>();
  readonly #reconnect = rtCtx.createReconnectTimer({ baseMs: 1_000, maxMs: 5_000 });
  readonly #visibility = () => (document.hidden ? this.#disconnect() : this.#connect());
  readonly #subs: Array<{ dispose(): void } | undefined>;
  #svcName = "app";
  #termID?: string;
  #procs: Proc[] = [];
  #terms: term.StoredTerminal[] = [];
  #events?: EventSource;
  #busy?: string;
  #renderedSvc?: string;
  #err?: string;
  #rt?: Ref;

  constructor(
    @optional() @inject(ThemeService) private readonly themes?: ThemeService,
    @optional() @inject(browser.QuickInputService) private readonly qi?: browser.QuickInputService,
  ) {
    super();
    this.id = kabiroRuntimeWidgetID;
    Object.assign(this.title, {
      label: "Terminal",
      caption: "Workspace terminal and running services",
      closable: true,
    });
    this.#output = el(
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
    this.#sidebar = el(
      "aside",
      { class: "kabiro-console-sidebar", "aria-label": "Terminal and service sessions" },
      this.#serviceList,
      this.#terminalList,
    );
    this.#stage = el(
      "div",
      "kabiro-console-stage",
      this.#statusBanner,
      this.#output,
      this.#terminalPanels,
    );
    this.node.classList.add("kabiro-runtime-widget", "kabiro-console-widget");
    this.node.setAttribute("role", "region");
    this.node.setAttribute("aria-label", "Workspace terminal and services");
    this.node.append(this.#header, el("div", "kabiro-console-body", this.#stage, this.#sidebar));
    rtCtx.kabiroProcessHub.attach(this);
    this.#subs = [
      rtCtx.kabiroRuntimeContext.subscribe((s) => {
        this.#dropViews((v) => !rtCtx.kabiroRuntimeContext.allowsWrite(v.runtime.workspaceID));
        if (
          this.#termID &&
          this.#rt &&
          !rtCtx.kabiroRuntimeContext.allowsWrite(this.#rt.workspaceID)
        ) {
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
  #acts = (p: Proc, rt: Ref, w: boolean) =>
    rtCtx.buildServiceActions(p, rt, w, this.#busy === p.name, (a) => void this.#runAction(p, a));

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
    const act = document.activeElement as HTMLElement | null;
    const keepFocus =
      (act && this.node.contains(act) && act.dataset.control === "compute-lifecycle") ||
      (act === this.#output && this.#output.dataset.computeFocus === "true");
    this.#disconnect();
    this.#dropViews((v) => !next || v.runtime.attemptID !== next.attemptID);
    this.#rt = next;
    this.#procs = [];
    rtCtx.kabiroProcessHub.publish([]);
    this.#renderedSvc = this.#err = this.#termID = undefined;
    this.#terms = next
      ? (this.#catalogue.get(next.attemptID) ?? term.readStoredTerminals(next))
      : [];
    this.#svcName = "app";
    this.#render();
    if (keepFocus) {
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
    if (!this.#rt || !rtCtx.kabiroRuntimeContext.allowsWrite(this.#rt.workspaceID)) return;
    if (!this.#terms[0]) return this.#createTerminal();
    this.#selectTerminal(this.#terms[0].id);
  }

  triggerProcessAction(name: string, action: "start" | "stop" | "restart") {
    const p = this.#procs.find((c) => c.name === name);
    return p ? this.#runAction(p, action) : Promise.resolve();
  }

  #selectTerminal(id: string) {
    this.#termID = id;
    this.#saveTerms();
    this.#render();
    const v = this.#views.get(id);
    v?.reconnect();
    v?.focus();
  }

  override dispose() {
    rtCtx.kabiroProcessHub.detach(this);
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
    const v = this.#termID ? this.#views.get(this.#termID) : undefined;
    v?.show(true);
    v?.reconnect();
  }
  protected override onActivateRequest(m: browser.Message) {
    super.onActivateRequest(m);
    const v = this.#termID ? this.#views.get(this.#termID) : undefined;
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
    src.addEventListener("snapshot", (ev) => {
      if (this.#events !== src || this.#rt?.attemptID !== rt.attemptID) return;
      this.#reconnect.reset();
      try {
        const val = JSON.parse((ev as MessageEvent<string>).data) as { processes?: Proc[] };
        const procKey = (list: readonly Proc[]) =>
          list.map((p) => `${p.name}:${p.state}:${p.exitCode ?? ""}`).join("|");
        const prevKey = procKey(this.#procs);
        const prevSvc = this.#svcName;
        this.#procs = Array.isArray(val.processes) ? val.processes : [];
        rtCtx.kabiroProcessHub.publish(this.#procs);
        if (!this.#termID && !this.#procs.some((p) => p.name === this.#svcName))
          this.#svcName = this.#defaultSvc();
        if (prevKey === procKey(this.#procs) && prevSvc === this.#svcName) this.#renderOutput();
        else this.#render();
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

  #saveTerms() {
    if (!this.#rt) return;
    this.#catalogue.set(this.#rt.attemptID, this.#terms);
    term.writeStoredTerminals(this.#rt, this.#terms);
  }

  #createTerminal() {
    if (
      !this.#rt ||
      this.#terms.length >= 8 ||
      !rtCtx.kabiroRuntimeContext.allowsWrite(this.#rt.workspaceID)
    )
      return;
    const t = term.nextStoredTerminal(this.#terms);
    this.#terms = [...this.#terms, t];
    this.#selectTerminal(t.id);
  }

  #clearActiveOutput() {
    if (this.#termID) return this.#views.get(this.#termID)?.clear();
    const sel = this.#selectedSvc();
    if (!sel) return;
    this.#cleared.set(sel.name, sel.output);
    this.#render();
  }

  #serviceRow(p: Proc, rt: Ref, canWrite: boolean) {
    const active = !this.#termID && this.#svcName === p.name;
    const [restart, , preview] = this.#acts(p, rt, canWrite);
    const label = rtCtx.processLabel(p);
    const btn = el(
      "button",
      {
        type: "button",
        class: `kabiro-runtime-process${active ? " active" : ""}`,
        dataset: { process: p.name },
        "aria-pressed": String(active),
        on: {
          click: () => {
            this.#termID = undefined;
            this.#svcName = p.name;
            this.#render();
          },
        },
      },
      el("span", `kabiro-runtime-state ${p.state}`),
      el(
        "span",
        "kabiro-console-row-copy",
        el("strong", null, label),
        el("small", null, rtCtx.processStateLabel(p)),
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
          title: `Open ${label} preview`,
          disabled: preview.disabled,
        }),
      );
    return consoleRow(active, btn, actions, (e) => {
      e.preventDefault();
      void this.#openServiceMenu(p, rt, canWrite);
    });
  }

  #terminalRow(t: term.StoredTerminal) {
    const active = this.#termID === t.id;
    const rename = () =>
      mountInlineRename(btn, t.name, "Terminal name", (name) => {
        this.#terms = this.#terms.map((c) => (c.id === t.id ? { ...c, name } : c));
        this.#saveTerms();
        this.#render();
      });
    const btn = el(
      "button",
      {
        type: "button",
        class: `kabiro-runtime-process kabiro-console-terminal-btn${active ? " active" : ""}`,
        title: `${t.name} · Double-click or press F2 to rename`,
        dataset: { terminal: t.id },
        "aria-pressed": String(active),
        on: {
          click: () => this.#selectTerminal(t.id),
          dblclick: rename,
          keydown: (e) => {
            if (e.key === "F2") {
              e.preventDefault();
              rename();
            }
          },
        },
      },
      codicon("terminal", "kabiro-console-kind-icon"),
      el("strong", null, t.name),
    );
    return consoleRow(
      active,
      btn,
      el(
        "div",
        "kabiro-console-row-actions",
        iconBtn("close", `Close ${t.name}`, () => void this.#closeTerminal(t.id)),
      ),
    );
  }

  #render() {
    const focused = this.node.contains(document.activeElement)
      ? (document.activeElement as HTMLElement)
      : undefined;
    const focus = (["control", "process", "terminal"] as const)
      .map((a) => [a, focused?.dataset[a]] as const)
      .find(([, v]) => Boolean(v));
    if (!this.#rt) return this.#renderUnavailable();
    const rt = this.#rt;
    const canWrite = rtCtx.kabiroRuntimeContext.allowsWrite(rt.workspaceID);
    const tid = this.#termID;
    const sel = this.#selectedSvc();
    const curTerm = tid ? this.#terms.find((t) => t.id === tid) : undefined;
    const newDisabled = !canWrite || this.#terms.length >= 8;
    this.#sidebar.hidden = false;
    this.#statusBanner.hidden = true;
    this.#statusBanner.replaceChildren();

    const title = tid ? (curTerm?.name ?? "Terminal") : sel ? rtCtx.processLabel(sel) : "Workspace";
    const meta = tid ? "Interactive shell" : sel ? rtCtx.processStateLabel(sel) : "";
    const svcBtns =
      sel && sel.name !== "setup"
        ? this.#acts(sel, rt, canWrite).map((a) => iconBtn(a.icon, a.label, a.run, a))
        : [];
    const newBtn = (label: string, tip: string, opts: { control?: string; className?: string }) =>
      iconBtn("add", label, () => this.#createTerminal(), {
        title: tip,
        disabled: newDisabled,
        ...opts,
      });
    this.#header.replaceChildren(
      el(
        "div",
        "kabiro-console-header-left",
        tid
          ? codicon("terminal", "kabiro-console-kind-icon")
          : sel && el("span", `kabiro-runtime-state ${sel.state}`),
        el("strong", "kabiro-console-active-title", title),
        (tid || sel) && el("span", "kabiro-console-active-meta", meta),
      ),
      el(
        "div",
        "kabiro-console-header-actions",
        ...svcBtns,
        iconBtn("clear-all", "Clear", () => this.#clearActiveOutput(), {
          title: tid ? "Clear terminal" : "Clear output (⌘K / Ctrl+L)",
          control: "clear",
        }),
        tid &&
          iconBtn("trash", "Close terminal", () => void this.#closeTerminal(tid), {
            title: "Close active terminal session",
            control: "terminal-close",
          }),
        newBtn(
          "New terminal",
          canWrite
            ? "New Linux terminal (bash)"
            : "Observation mode. Take over editing to open a terminal.",
          { control: "new-terminal" },
        ),
      ),
    );

    this.#serviceList.replaceChildren(
      ...(this.#procs.length
        ? [
            el("div", "kabiro-console-section-title", "Services"),
            ...this.#procs.map((p) => this.#serviceRow(p, rt, canWrite)),
          ]
        : []),
    );
    if (!this.#terminalList.querySelector("input")) {
      this.#terminalList.replaceChildren(
        el(
          "div",
          "kabiro-console-section-title",
          el("span", null, "Terminals"),
          newBtn("New terminal session", "New Linux terminal", {
            className: "kabiro-console-section-add",
          }),
        ),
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
          : this.#terms.map((t) => this.#terminalRow(t))),
      );
    }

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
    if (focus?.[1])
      this.node.querySelector<HTMLElement>(`[data-${focus[0]}="${CSS.escape(focus[1])}"]`)?.focus();
  }

  #renderOutput() {
    if (!this.#rt) return;
    const canWrite = rtCtx.kabiroRuntimeContext.allowsWrite(this.#rt.workspaceID);
    if (this.#termID && canWrite) return;
    const sel = this.#selectedSvc();
    const switched = sel?.name !== this.#renderedSvc;
    const prev = this.#output.scrollTop;
    const atBottom = this.#output.scrollHeight - prev - this.#output.clientHeight < 8;
    this.#renderedSvc = sel?.name;
    this.#output.setAttribute("aria-live", "off");
    const out = sel?.output ?? "";
    const cleared = sel ? this.#cleared.get(sel.name) : undefined;
    this.#output.textContent =
      cleared !== undefined && out.startsWith(cleared)
        ? out.slice(cleared.length)
        : out || `${sel ? rtCtx.processLabel(sel) : "Workspace"} has no output yet.`;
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

  async #openServiceMenu(p: Proc, rt: Ref, canWrite: boolean) {
    if (!this.qi) return;
    const acts =
      p.name !== "setup"
        ? this.#acts(p, rt, canWrite)
            .filter((a) => !a.disabled)
            .map((a) => ({ label: `$(${a.icon}) ${a.menu}`, run: a.run }))
        : [];
    const items: Array<browser.QuickPickItem & { run: () => void }> = [
      ...acts,
      {
        label: "$(clear-all) Clear output",
        run: () => {
          this.#cleared.set(p.name, p.output);
          this.#render();
        },
      },
    ];
    (await this.qi.showQuickPick(items, { placeholder: rtCtx.processLabel(p) }))?.run();
  }

  async #closeTerminal(id: string) {
    const view = this.#views.get(id);
    const rt = view?.runtime ?? this.#rt;
    if (!rt || (view && !view.beginClose())) return;
    try {
      await term.closeKabiroTerminalSession(rt, id);
    } catch {
      view?.cancelClose();
      view?.write(
        "\r\nTerminal close failed. Closure was not confirmed; retry closing this session.\r\n",
      );
      return;
    }
    this.#views.get(id)?.dispose();
    this.#views.delete(id);
    const retained = (this.#catalogue.get(rt.attemptID) ?? term.readStoredTerminals(rt)).filter(
      (t) => t.id !== id,
    );
    this.#catalogue.set(rt.attemptID, retained);
    term.writeStoredTerminals(rt, retained);
    if (this.#rt?.attemptID !== rt.attemptID) return;
    this.#terms = retained;
    if (this.#termID === id) {
      this.#termID = this.#terms[0]?.id;
      if (!this.#termID) this.#svcName = this.#defaultSvc();
    }
    this.#saveTerms();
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
