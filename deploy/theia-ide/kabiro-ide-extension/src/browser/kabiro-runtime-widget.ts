import { AbstractViewContribution } from "@theia/core/lib/browser/shell/view-contribution";
import { ThemeService } from "@theia/core/lib/browser/theming";
import { BaseWidget, type Message } from "@theia/core/lib/browser/widgets/widget";
import { inject, injectable, optional } from "@theia/core/shared/inversify";
import { FileNavigatorContribution } from "@theia/navigator/lib/browser/navigator-contribution";
import { codicon, el, menuItem } from "./kabiro-dom";
import {
  createReconnectTimer,
  type KabiroRuntimeReference,
  type KabiroRuntimeState,
  kabiroProcessActionPath,
  kabiroRuntimeContext,
  kabiroRuntimePath,
  openKabiroPreview,
  readyRuntime,
  runtimePreparationCopy,
} from "./kabiro-runtime-context";
import {
  closeKabiroTerminalSession,
  readStoredTerminals,
  type StoredTerminal,
  TerminalView,
  writeStoredTerminals,
} from "./kabiro-terminal-widget";
import type { KabiroThemeMode } from "./kabiro-theme";
import { kabiroWriteContext } from "./kabiro-write-context";

export type ProcessState = "starting" | "running" | "stopping" | "stopped" | "failed";
export type RuntimeProcess = {
  readonly name: string;
  readonly label?: string;
  readonly state: ProcessState;
  readonly output: string;
  readonly startedAt?: string;
  readonly exitCode?: number;
};
type ActiveSelection = { kind: "service"; name: string } | { kind: "terminal"; id: string };
type ProcessHubListener = (processes: readonly RuntimeProcess[]) => void;

export const kabiroRuntimeWidgetID = "kabiro-runtime";
const LIFECYCLE_LABELS: Partial<Record<KabiroRuntimeState["state"], string>> = {
  pausing: "Pausing workspace…",
  resuming: "Resuming workspace…",
  failed: "Retry workspace",
  paused: "Resume workspace",
};
const UNAVAILABLE_ACTION_STATES = new Set([
  "failed",
  "stopped",
  "paused",
  "pausing",
  "resuming",
  "pause-uncertain",
]);

export const processLabel = (p: Pick<RuntimeProcess, "name" | "label">) =>
  p.label ??
  (p.name === "setup"
    ? "Project setup"
    : p.name === "app"
      ? "Primary app"
      : p.name.replace(/^app-/, "").replaceAll("-", " "));

export function computeLifecycleAction(state: KabiroRuntimeState, canWrite: boolean) {
  const transitioning = state.state === "pausing" || state.state === "resuming";
  const checking = state.state === "pause-uncertain" || (transitioning && Boolean(state.failure));
  const pending = !checking && transitioning;
  const label = checking
    ? state.state === "pause-uncertain"
      ? "Check Pause status"
      : "Check compute status"
    : (LIFECYCLE_LABELS[state.state] ?? "Start workspace");
  return {
    checking,
    pending,
    label,
    icon: checking ? "sync" : "play",
    disabled: pending || (label !== "Check compute status" && !canWrite),
    run: () =>
      void (checking
        ? state.state === "pause-uncertain"
          ? kabiroRuntimeContext.pause()
          : kabiroRuntimeContext.observe()
        : kabiroRuntimeContext.prepare()),
  };
}

export function mountFloatingMenu(
  menu: HTMLElement,
  position: { anchor: HTMLElement | null } | { x: number; y: number },
  onClose: () => void,
): HTMLElement {
  document.body.append(menu);
  const rect = menu.getBoundingClientRect();
  const anchor = "anchor" in position ? position.anchor : null;
  const clamp = (v: number, max: number) => Math.max(8, Math.min(v, max));
  const anchorRect = anchor?.getBoundingClientRect();
  menu.style.left = `${clamp(anchorRect?.left ?? ("x" in position ? position.x : 8), window.innerWidth - rect.width - 8)}px`;
  menu.style.top = `${
    "anchor" in position
      ? Math.max(8, (anchorRect?.top ?? window.innerHeight - 28) - rect.height - 6)
      : clamp(position.y, window.innerHeight - rect.height - 8)
  }px`;
  const dismiss = (event: Event) => {
    if (event instanceof KeyboardEvent && event.key !== "Escape") return;
    if (
      event.target instanceof Node &&
      (menu.contains(event.target) || anchor?.contains(event.target))
    )
      return;
    onClose();
  };
  window.addEventListener("pointerdown", dismiss, true);
  window.addEventListener("keydown", dismiss, true);
  menu.dataset.dismissBound = "true";
  const originalRemove = menu.remove.bind(menu);
  menu.remove = () => {
    window.removeEventListener("pointerdown", dismiss, true);
    window.removeEventListener("keydown", dismiss, true);
    originalRemove();
  };
  return menu;
}

function stateLabel(p: RuntimeProcess) {
  if ((p.state === "failed" || p.state === "stopped") && p.exitCode !== undefined)
    return `${p.state === "failed" ? "Failed" : "Stopped"} · exit ${p.exitCode}`;
  if (p.state === "running" && p.startedAt) {
    const secs = Math.max(0, Math.floor((Date.now() - Date.parse(p.startedAt)) / 1_000));
    const mins = Math.floor(secs / 60);
    return mins > 0 ? `Running · ${mins}m ${secs % 60}s` : `Running · ${secs}s`;
  }
  return (p.state[0]?.toUpperCase() ?? "") + p.state.slice(1);
}

const iconBtn = (
  icon: string,
  label: string,
  action: () => void,
  opts?: {
    title?: string;
    control?: string;
    className?: string;
    disabled?: boolean;
    busy?: boolean;
  },
) =>
  el(
    "button",
    {
      type: "button",
      class: opts?.className
        ? `kabiro-console-icon-btn ${opts.className}`
        : "kabiro-console-icon-btn",
      title: opts?.title ?? label,
      disabled: opts?.disabled,
      dataset: { control: opts?.control },
      "aria-label": label,
      "aria-busy": opts?.busy === undefined ? undefined : String(opts.busy),
      on: {
        click: (event) => {
          event.stopPropagation();
          action();
        },
      },
    },
    codicon(icon),
  );

class KabiroProcessHub {
  readonly #listeners = new Set<ProcessHubListener>();
  #processes: RuntimeProcess[] = [];
  #widget: KabiroRuntimeWidget | undefined;
  get processes(): readonly RuntimeProcess[] {
    return this.#processes;
  }
  attach(widget: KabiroRuntimeWidget) {
    this.#widget = widget;
  }
  detach(widget: KabiroRuntimeWidget) {
    if (this.#widget === widget) this.#widget = undefined;
  }
  publish(processes: RuntimeProcess[]) {
    this.#processes = processes;
    for (const listener of this.#listeners) listener(processes);
  }
  subscribe(listener: ProcessHubListener) {
    this.#listeners.add(listener);
    listener(this.#processes);
    return { dispose: () => this.#listeners.delete(listener) };
  }
  focusService(name?: string) {
    this.#widget?.focusService(name);
  }
  openTerminal() {
    this.#widget?.openOrCreateTerminal();
  }
  runAction(name: string, action: "start" | "stop" | "restart") {
    return this.#widget?.triggerProcessAction(name, action) ?? Promise.resolve();
  }
  async restartAllApps() {
    await Promise.allSettled(
      this.#processes
        .filter((p) => p.name !== "setup")
        .map((p) => this.runAction(p.name, "restart")),
    );
  }
}

export const kabiroProcessHub = new KabiroProcessHub();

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
      kabiroRuntimeContext.subscribe((state) => {
        const nextRuntime = readyRuntime(state);
        if (
          nextRuntime &&
          this.#runtime?.workspaceID === nextRuntime.workspaceID &&
          this.#runtime.attemptID === nextRuntime.attemptID
        ) {
          this.#connect();
          this.#render();
          return;
        }
        const active = document.activeElement as HTMLElement | null;
        const computeFocused =
          (Boolean(active) &&
            this.node.contains(active) &&
            active?.dataset.control === "compute-lifecycle") ||
          (active === this.#output && this.#output.dataset.computeFocus === "true");
        this.#disconnect();
        this.#disposeViewsWhere(
          (v) => !nextRuntime || v.runtime.attemptID !== nextRuntime.attemptID,
        );
        this.#runtime = nextRuntime;
        this.#processes = [];
        kabiroProcessHub.publish([]);
        this.#renderedService = undefined;
        this.#actionError = undefined;
        this.#terminals = nextRuntime
          ? (this.#catalogue.get(nextRuntime.attemptID) ?? readStoredTerminals(nextRuntime))
          : [];
        // Default to primary service logs on startup so no idle PTY blocks automatic Pause.
        this.#selection = { kind: "service", name: "app" };
        this.#render();
        if (computeFocused) {
          const control = this.node.querySelector<HTMLButtonElement>(
            '[data-control="compute-lifecycle"]',
          );
          if (control?.disabled) {
            this.#output.dataset.computeFocus = "true";
            this.#output.focus();
          } else {
            delete this.#output.dataset.computeFocus;
            control?.focus();
          }
        }
        this.#connect();
      }),
      kabiroWriteContext.subscribe(() => {
        this.#disposeViewsWhere((v) => !kabiroWriteContext.allows(v.runtime.workspaceID));
        if (
          this.#selection.kind === "terminal" &&
          this.#runtime &&
          !kabiroWriteContext.allows(this.#runtime.workspaceID)
        )
          this.#selection = { kind: "service", name: this.#defaultServiceName() };
        this.#render();
      }),
      this.themes?.onDidColorThemeChange(() => {
        const mode = this.#currentThemeMode();
        const opts = this.#terminalThemeOptions();
        for (const view of this.#views.values()) view.setTheme(mode, opts);
      }),
    ];
    document.addEventListener("visibilitychange", this.#visibility);
  }

  #disposeViewsWhere(predicate: (view: TerminalView) => boolean) {
    for (const [id, view] of this.#views) {
      if (!predicate(view)) continue;
      view.dispose();
      this.#views.delete(id);
    }
  }

  #defaultServiceName() {
    return this.#processes.find((p) => p.name === "app")?.name ?? this.#processes[0]?.name ?? "app";
  }

  #focusTerminalView(id: string) {
    const view = this.#views.get(id);
    view?.reconnect();
    view?.focus();
  }

  #currentThemeMode(): KabiroThemeMode {
    if (this.themes) return this.themes.getCurrentTheme().type === "dark" ? "dark" : "light";
    return document.documentElement.dataset.kabiroTheme === "dark" ? "dark" : "light";
  }

  #terminalThemeOptions() {
    const accent =
      getComputedStyle(document.documentElement).getPropertyValue("--kabiro-accent").trim() ||
      undefined;
    const transparent =
      document.documentElement.dataset.kabiroEmbedded === "true" &&
      !window.matchMedia?.("(prefers-reduced-transparency: reduce)").matches;
    return { accent, transparent };
  }

  focusService(name?: string) {
    const target =
      (name && this.#processes.find((p) => p.name === name)?.name) ??
      this.#processes.find((p) => p.state === "failed")?.name ??
      (this.#processes.length === 0 ? name : undefined) ??
      this.#defaultServiceName();
    this.#selection = { kind: "service", name: target };
    this.#render();
    this.#output.focus({ preventScroll: true });
  }

  openOrCreateTerminal() {
    if (!this.#runtime || !kabiroWriteContext.allows(this.#runtime.workspaceID)) return;
    const existing = this.#terminals[0];
    if (!existing) return this.#createTerminal();
    this.#selection = { kind: "terminal", id: existing.id };
    this.#render();
    this.#focusTerminalView(existing.id);
  }

  triggerProcessAction(name: string, action: "start" | "stop" | "restart") {
    const process = this.#processes.find((candidate) => candidate.name === name);
    return process ? this.#runAction(process, action) : Promise.resolve();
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

  protected override onAfterAttach(message: Message): void {
    super.onAfterAttach(message);
    this.#connect();
    this.#render();
  }

  protected override onAfterShow(message: Message): void {
    super.onAfterShow(message);
    this.#connect();
    this.#render();
    if (this.#selection.kind === "terminal") {
      const view = this.#views.get(this.#selection.id);
      view?.show(true);
      view?.reconnect();
    }
  }

  protected override onActivateRequest(message: Message): void {
    super.onActivateRequest(message);
    if (this.#selection.kind === "terminal") this.#focusTerminalView(this.#selection.id);
    else this.#output.focus({ preventScroll: true });
  }

  protected override onBeforeHide(message: Message): void {
    this.#closeContextMenu();
    this.#disconnect();
    super.onBeforeHide(message);
  }

  #disconnect() {
    this.#reconnect.cancel();
    this.#events?.close();
    this.#events = undefined;
  }

  #connect() {
    const runtime = this.#runtime;
    if (this.#events || !this.isAttached || !this.isVisible || document.hidden || !runtime) return;
    this.#reconnect.cancel();
    const source = new EventSource(kabiroRuntimePath(runtime, "processes/events"), {
      withCredentials: true,
    });
    this.#events = source;
    source.addEventListener("snapshot", (event) => {
      if (this.#events !== source || this.#runtime?.attemptID !== runtime.attemptID) return;
      this.#reconnect.reset();
      try {
        const value = JSON.parse((event as MessageEvent<string>).data) as {
          processes?: RuntimeProcess[];
        };
        this.#processes = Array.isArray(value.processes) ? value.processes : [];
        kabiroProcessHub.publish(this.#processes);
        if (
          this.#selection.kind === "service" &&
          !this.#processes.some((p) => p.name === (this.#selection as { name: string }).name)
        )
          this.#selection = { kind: "service", name: this.#defaultServiceName() };
        this.#render();
      } catch {
        this.#output.textContent = "Process events are unavailable.";
      }
    });
    source.addEventListener("error", () => {
      if (this.#events !== source) return;
      this.#disconnect();
      this.#output.textContent = "Workspace services are reconnecting…";
      kabiroRuntimeContext.refresh(runtime);
      this.#reconnect.schedule(() => {
        if (this.#runtime?.attemptID === runtime.attemptID) this.#connect();
      });
    });
  }

  #saveTerminals() {
    if (!this.#runtime) return;
    this.#catalogue.set(this.#runtime.attemptID, this.#terminals);
    writeStoredTerminals(
      this.#runtime,
      this.#terminals,
      this.#selection.kind === "terminal" ? this.#selection.id : undefined,
    );
  }

  #createTerminal() {
    if (
      !this.#runtime ||
      this.#terminals.length >= 8 ||
      !kabiroWriteContext.allows(this.#runtime.workspaceID)
    )
      return;
    let index = this.#terminals.length + 1;
    while (this.#terminals.some((t) => t.name === `Terminal ${index}`)) index++;
    const terminal: StoredTerminal = {
      id: crypto.randomUUID().replaceAll("-", ""),
      name: `Terminal ${index}`,
    };
    this.#terminals = [...this.#terminals, terminal];
    this.#selection = { kind: "terminal", id: terminal.id };
    this.#saveTerminals();
    this.#render();
    this.#views.get(terminal.id)?.focus();
  }

  #clearActiveOutput() {
    if (this.#selection.kind === "terminal") return this.#views.get(this.#selection.id)?.clear();
    const selected = this.#selectedService();
    if (selected) {
      this.#clearedOutput.set(selected.name, selected.output);
      this.#render();
    }
  }

  #selectedService(): RuntimeProcess | undefined {
    if (this.#selection.kind !== "service") return undefined;
    const name = this.#selection.name;
    return this.#processes.find((p) => p.name === name) ?? this.#processes[0];
  }

  #render() {
    const focused = this.node.contains(document.activeElement)
      ? (document.activeElement as HTMLElement)
      : undefined;
    const focusTarget = (["control", "process", "terminal"] as const)
      .map((attr) => [attr, focused?.dataset[attr]] as const)
      .find(([, value]) => Boolean(value));

    if (!this.#runtime) return this.#renderUnavailable();

    this.#sidebar.hidden = false;
    this.#statusBanner.hidden = true;
    this.#statusBanner.replaceChildren();
    this.#renderHeader(this.#runtime);
    this.#renderSidebar(this.#runtime);
    this.#renderStage(this.#runtime);

    if (focusTarget?.[1])
      this.node
        .querySelector<HTMLElement>(`[data-${focusTarget[0]}="${CSS.escape(focusTarget[1])}"]`)
        ?.focus();
  }

  #renderUnavailable() {
    const state = kabiroRuntimeContext.value;
    this.#header.replaceChildren();
    this.#serviceList.replaceChildren();
    this.#terminalList.replaceChildren();
    this.#sidebar.hidden = true;
    this.#terminalPanels.hidden = true;
    for (const view of this.#views.values()) view.show(false);
    this.#output.hidden = false;
    this.#output.textContent = runtimePreparationCopy(state);
    this.#output.setAttribute("aria-live", "polite");
    this.#statusBanner.replaceChildren();
    this.#statusBanner.hidden = true;
    if (!state || !UNAVAILABLE_ACTION_STATES.has(state.state)) return;
    const action = computeLifecycleAction(state, kabiroWriteContext.allows(state.workspaceID));
    this.#statusBanner.append(
      el(
        "button",
        {
          type: "button",
          disabled: action.disabled,
          dataset: { control: "compute-lifecycle" },
          "aria-busy": String(action.pending),
          on: { click: action.run },
        },
        action.label,
      ),
    );
    this.#statusBanner.hidden = false;
  }

  #serviceActions(process: RuntimeProcess, runtime: KabiroRuntimeReference, canWrite: boolean) {
    const name = processLabel(process);
    const busy = this.#busyProcess === process.name;
    const canStart = process.state === "stopped" || process.state === "failed";
    const tip = (action: string) =>
      canWrite ? `${action} ${name}` : "Observation mode. Request editing to control services.";
    const life = canStart ? "Start" : "Stop";
    return {
      restart: {
        icon: "debug-restart",
        label: "Restart",
        menuLabel: `Restart ${name}`,
        title: tip("Restart"),
        control: "process-restart",
        disabled: !canWrite || busy || process.state === "starting" || process.state === "stopping",
        run: () => void this.#runAction(process, "restart"),
      },
      lifecycle: {
        icon: canStart ? "play" : "debug-stop",
        label: life,
        menuLabel: `${life} ${name}`,
        title: tip(life),
        control: "process-lifecycle",
        disabled: !canWrite || busy || process.state === "stopping",
        busy,
        run: () => void this.#runAction(process, canStart ? "start" : "stop"),
      },
      preview: {
        icon: "link-external",
        label: "Preview",
        menuLabel: "Open in Preview",
        title: `Open ${name} in Preview`,
        control: "process-preview",
        disabled: process.state !== "running",
        run: () => void openKabiroPreview(runtime, process.name, name),
      },
    };
  }

  #renderHeader(runtime: KabiroRuntimeReference) {
    const canWrite = kabiroWriteContext.allows(runtime.workspaceID);
    const isTerminal = this.#selection.kind === "terminal";
    const selected = isTerminal ? undefined : this.#selectedService();
    const left = el(
      "div",
      "kabiro-console-header-left",
      ...(isTerminal
        ? [
            codicon("terminal", "kabiro-console-kind-icon"),
            el(
              "strong",
              "kabiro-console-active-title",
              this.#terminals.find((t) => t.id === (this.#selection as { id: string }).id)?.name ??
                "Terminal",
            ),
            el("span", "kabiro-console-active-meta", "Interactive shell"),
          ]
        : selected
          ? [
              el("span", `kabiro-runtime-state ${selected.state}`),
              el("strong", "kabiro-console-active-title", processLabel(selected)),
              el("span", "kabiro-console-active-meta", stateLabel(selected)),
            ]
          : [el("strong", "kabiro-console-active-title", "Workspace")]),
    );

    const actions = el(
      "div",
      "kabiro-console-header-actions",
      ...(selected && selected.name !== "setup"
        ? Object.values(this.#serviceActions(selected, runtime, canWrite)).map((a) =>
            iconBtn(a.icon, a.label, a.run, a),
          )
        : []),
      iconBtn("clear-all", "Clear", () => this.#clearActiveOutput(), {
        title: isTerminal ? "Clear terminal" : "Clear output (⌘K / Ctrl+L)",
        control: "clear",
      }),
      this.#selection.kind === "terminal" &&
        iconBtn(
          "trash",
          "Close terminal",
          () => void this.#closeTerminal((this.#selection as { id: string }).id),
          { title: "Close active terminal session", control: "terminal-close" },
        ),
      iconBtn("add", "New terminal", () => this.#createTerminal(), {
        title: canWrite
          ? "New Linux terminal (bash)"
          : "Observation mode. Take over editing to open a terminal.",
        control: "new-terminal",
        disabled: !canWrite || this.#terminals.length >= 8,
      }),
    );
    this.#header.replaceChildren(left, actions);
  }

  #renderSidebar(runtime: KabiroRuntimeReference) {
    const canWrite = kabiroWriteContext.allows(runtime.workspaceID);
    const serviceNodes: Node[] = [];
    if (this.#processes.length > 0) {
      serviceNodes.push(el("div", "kabiro-console-section-title", "Services"));
      for (const process of this.#processes) {
        const active = this.#selection.kind === "service" && this.#selection.name === process.name;
        const { restart, preview } = this.#serviceActions(process, runtime, canWrite);
        serviceNodes.push(
          el(
            "div",
            {
              class: active ? "kabiro-console-row active" : "kabiro-console-row",
              on: {
                contextmenu: (e) => {
                  e.preventDefault();
                  this.#openServiceContextMenu(e.clientX, e.clientY, process, runtime, canWrite);
                },
              },
            },
            el(
              "button",
              {
                type: "button",
                class: active ? "kabiro-runtime-process active" : "kabiro-runtime-process",
                dataset: { process: process.name },
                "aria-pressed": String(active),
                on: {
                  click: () => {
                    this.#selection = { kind: "service", name: process.name };
                    this.#render();
                  },
                },
              },
              el("span", `kabiro-runtime-state ${process.state}`),
              el(
                "span",
                "kabiro-console-row-copy",
                el("strong", null, processLabel(process)),
                el("small", null, stateLabel(process)),
              ),
            ),
            process.name !== "setup" &&
              el(
                "div",
                "kabiro-console-row-actions",
                iconBtn(restart.icon, "Restart service", restart.run, {
                  title: restart.title,
                  disabled: restart.disabled,
                }),
                iconBtn(preview.icon, "Open service preview", preview.run, {
                  title: `Open ${processLabel(process)} preview`,
                  disabled: preview.disabled,
                }),
              ),
          ),
        );
      }
    }
    this.#serviceList.replaceChildren(...serviceNodes);

    const terminalNodes: Node[] = [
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
    ];

    if (this.#terminals.length === 0) {
      terminalNodes.push(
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
      );
    } else {
      for (const terminal of this.#terminals) {
        const active = this.#selection.kind === "terminal" && this.#selection.id === terminal.id;
        const select = el(
          "button",
          {
            type: "button",
            class: `kabiro-runtime-process kabiro-console-terminal-btn${active ? " active" : ""}`,
            title: `${terminal.name} · Double-click or press F2 to rename`,
            dataset: { terminal: terminal.id },
            "aria-pressed": String(active),
            on: {
              click: () => {
                this.#selection = { kind: "terminal", id: terminal.id };
                this.#saveTerminals();
                this.#render();
                this.#focusTerminalView(terminal.id);
              },
              dblclick: () => this.#renameTerminal(terminal, select),
              keydown: (e) => {
                if (e.key === "F2") {
                  e.preventDefault();
                  this.#renameTerminal(terminal, select);
                }
              },
            },
          },
          codicon("terminal", "kabiro-console-kind-icon"),
          el("strong", null, terminal.name),
        );
        terminalNodes.push(
          el(
            "div",
            active ? "kabiro-console-row active" : "kabiro-console-row",
            select,
            el(
              "div",
              "kabiro-console-row-actions",
              iconBtn(
                "close",
                `Close ${terminal.name}`,
                () => void this.#closeTerminal(terminal.id),
              ),
            ),
          ),
        );
      }
    }
    this.#terminalList.replaceChildren(...terminalNodes);
  }

  #renderStage(runtime: KabiroRuntimeReference) {
    const canWrite = kabiroWriteContext.allows(runtime.workspaceID);
    if (canWrite && this.isVisible) {
      const mode = this.#currentThemeMode();
      const opts = this.#terminalThemeOptions();
      for (const t of this.#terminals) {
        if (this.#views.has(t.id)) continue;
        const view = new TerminalView(t.id, runtime, getComputedStyle(this.node), mode, opts);
        this.#views.set(t.id, view);
        this.#terminalPanels.append(view.host);
      }
    }

    const showingTerminal = this.#selection.kind === "terminal" && canWrite;
    const activeTerminalID = this.#selection.kind === "terminal" ? this.#selection.id : undefined;
    for (const view of this.#views.values())
      view.show(
        showingTerminal &&
          this.isVisible &&
          view.runtime.attemptID === runtime.attemptID &&
          view.id === activeTerminalID,
      );

    this.#terminalPanels.hidden = !showingTerminal;
    this.#output.hidden = showingTerminal;

    const existingAlert = this.#stage.querySelector<HTMLElement>(".kabiro-runtime-error");
    if (this.#actionError && !showingTerminal) {
      if (existingAlert) existingAlert.textContent = this.#actionError;
      else
        this.#stage.insertBefore(
          el("p", { class: "kabiro-runtime-error", role: "alert" }, this.#actionError),
          this.#output,
        );
    } else existingAlert?.remove();

    if (showingTerminal) return;
    const selected = this.#selectedService();
    const switched = selected?.name !== this.#renderedService;
    const prevScroll = this.#output.scrollTop;
    const atBottom = this.#output.scrollHeight - prevScroll - this.#output.clientHeight < 8;
    this.#renderedService = selected?.name;
    this.#output.setAttribute("aria-live", "off");
    const output = selected?.output ?? "";
    const cleared = selected ? this.#clearedOutput.get(selected.name) : undefined;
    this.#output.textContent =
      cleared !== undefined && output.startsWith(cleared)
        ? output.slice(cleared.length)
        : output || `${selected ? processLabel(selected) : "Workspace"} has no output yet.`;
    this.#output.scrollTop = switched || atBottom ? this.#output.scrollHeight : prevScroll;
  }

  #openServiceContextMenu(
    x: number,
    y: number,
    process: RuntimeProcess,
    runtime: KabiroRuntimeReference,
    canWrite: boolean,
  ) {
    this.#closeContextMenu();
    const item = (label: string, icon: string, disabled: boolean, action: () => void) =>
      menuItem(label, icon, disabled, () => {
        this.#closeContextMenu();
        action();
      });
    const items = [
      ...(process.name !== "setup"
        ? Object.values(this.#serviceActions(process, runtime, canWrite)).map((a) =>
            item(a.menuLabel, a.icon, a.disabled, a.run),
          )
        : []),
      item("Clear output", "clear-all", false, () => {
        this.#clearedOutput.set(process.name, process.output);
        this.#render();
      }),
    ];
    this.#contextMenu = mountFloatingMenu(
      el("div", { class: "kabiro-console-menu", role: "menu" }, ...items),
      { x, y },
      () => this.#closeContextMenu(),
    );
  }

  #closeContextMenu() {
    this.#contextMenu?.remove();
    this.#contextMenu = undefined;
  }

  #renameTerminal(terminal: StoredTerminal, button: HTMLButtonElement) {
    let finished = false;
    const commit = () => {
      if (finished) return;
      finished = true;
      const name = input.value.trim().slice(0, 32) || terminal.name;
      this.#terminals = this.#terminals.map((c) => (c.id === terminal.id ? { ...c, name } : c));
      this.#saveTerminals();
      this.#render();
    };
    const input = el("input", {
      class: "kabiro-console-rename",
      value: terminal.name,
      "aria-label": "Terminal name",
      on: {
        keydown: (event) => {
          if (event.key !== "Enter" && event.key !== "Escape") return;
          event.preventDefault();
          event.stopPropagation();
          if (event.key === "Escape") input.value = terminal.name;
          commit();
        },
      },
    });
    input.addEventListener("blur", commit, { once: true });
    button.replaceWith(input);
    input.select();
  }

  async #closeTerminal(id: string) {
    const view = this.#views.get(id);
    const runtime = view?.runtime ?? this.#runtime;
    if (!runtime || (view && !view.beginClose())) return;
    try {
      await closeKabiroTerminalSession(runtime, id);
    } catch {
      view?.cancelClose();
      view?.terminal.write(
        "\r\nTerminal close failed. Closure was not confirmed; retry closing this session.\r\n",
      );
      return;
    }
    this.#views.get(id)?.dispose();
    this.#views.delete(id);
    const retained = (
      this.#catalogue.get(runtime.attemptID) ?? readStoredTerminals(runtime)
    ).filter((t) => t.id !== id);
    this.#catalogue.set(runtime.attemptID, retained);
    writeStoredTerminals(runtime, retained);
    if (this.#runtime?.attemptID !== runtime.attemptID) return;
    this.#terminals = retained;
    if (this.#selection.kind === "terminal" && this.#selection.id === id)
      this.#selection = this.#terminals[0]
        ? { kind: "terminal", id: this.#terminals[0].id }
        : { kind: "service", name: this.#defaultServiceName() };
    this.#saveTerminals();
    this.#render();
  }

  async #runAction(process: RuntimeProcess, action: "start" | "stop" | "restart") {
    const runtime = this.#runtime;
    if (!runtime || this.#busyProcess || process.name === "setup") return;
    this.#busyProcess = process.name;
    this.#actionError = undefined;
    this.#render();
    try {
      const response = await fetch(kabiroProcessActionPath(runtime, process.name, action), {
        method: "POST",
        credentials: "same-origin",
      });
      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as { error?: string } | null;
        throw new Error(body?.error ?? `Process action returned ${response.status}`);
      }
    } catch (cause) {
      if (this.#runtime?.attemptID === runtime.attemptID)
        this.#actionError = cause instanceof Error ? cause.message : "Process action failed.";
    } finally {
      this.#busyProcess = undefined;
      if (this.#runtime?.attemptID === runtime.attemptID) this.#render();
    }
  }
}

@injectable()
export class KabiroRuntimeContribution extends AbstractViewContribution<KabiroRuntimeWidget> {
  constructor(
    @inject(FileNavigatorContribution)
    private readonly navigator: FileNavigatorContribution,
  ) {
    super({
      widgetId: kabiroRuntimeWidgetID,
      widgetName: "Terminal",
      defaultWidgetOptions: { area: "bottom", rank: 50 },
      toggleCommandId: "kabiro.run.toggle",
    });
  }
  async initializeLayout(): Promise<void> {
    await Promise.all([
      this.navigator.openView({ activate: false, reveal: true }),
      this.openView({ activate: false, reveal: true }),
    ]);
  }
}
