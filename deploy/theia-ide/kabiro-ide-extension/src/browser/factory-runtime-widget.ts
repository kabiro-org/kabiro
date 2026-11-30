import { AbstractViewContribution } from "@theia/core/lib/browser/shell/view-contribution";
import { ThemeService } from "@theia/core/lib/browser/theming";
import { BaseWidget, type Message } from "@theia/core/lib/browser/widgets/widget";
import { inject, injectable, optional } from "@theia/core/shared/inversify";
import { FileNavigatorContribution } from "@theia/navigator/lib/browser/navigator-contribution";
import {
  type FactoryRuntimeReference,
  factoryProcessActionPath,
  factoryRuntimeContext,
  factoryRuntimePath,
  openFactoryPreview,
  readyRuntime,
  runtimePreparationCopy,
} from "./factory-runtime-context";
import {
  closeFactoryTerminalSession,
  readStoredTerminals,
  type StoredTerminal,
  TerminalView,
  writeStoredTerminals,
} from "./factory-terminal-widget";
import type { FactoryThemeMode } from "./factory-theme";
import { factoryWriteContext } from "./factory-write-context";

export type ProcessState = "starting" | "running" | "stopping" | "stopped" | "failed";

export type RuntimeProcess = {
  readonly name: string;
  readonly label?: string;
  readonly state: ProcessState;
  readonly output: string;
  readonly startedAt?: string;
  readonly exitCode?: number;
};

type RuntimeProcessResponse = {
  readonly processes: RuntimeProcess[];
};

type ActiveSelection = { kind: "service"; name: string } | { kind: "terminal"; id: string };

export const factoryRuntimeWidgetID = "factory-runtime";

export function processLabel(process: Pick<RuntimeProcess, "name" | "label">) {
  return (
    process.label ??
    (process.name === "setup"
      ? "Project setup"
      : process.name === "app"
        ? "Primary app"
        : process.name.replace(/^app-/, "").replaceAll("-", " "))
  );
}

function stateLabel(process: RuntimeProcess) {
  if (process.state === "failed" && process.exitCode !== undefined) {
    return `Failed · exit ${process.exitCode}`;
  }
  if (process.state === "stopped" && process.exitCode !== undefined) {
    return `Stopped · exit ${process.exitCode}`;
  }
  if (process.state === "running" && process.startedAt) {
    const seconds = Math.max(0, Math.floor((Date.now() - Date.parse(process.startedAt)) / 1_000));
    const minutes = Math.floor(seconds / 60);
    return minutes > 0 ? `Running · ${minutes}m ${seconds % 60}s` : `Running · ${seconds}s`;
  }
  return (process.state[0]?.toUpperCase() ?? "") + process.state.slice(1);
}

const CONSOLE_ICON_PATHS: Record<string, string> = {
  "debug-restart": "M3.5 8a4.5 4.5 0 1 1 1.3 3.2M3.5 11.5V8H7",
  play: "M5 3.8 12.2 8 5 12.2V3.8Z",
  "debug-stop": "M4.5 4.5h7v7h-7z",
  "link-external":
    "M9.5 3.5h3v3M12.5 3.5l-5 5M11.5 8.8v2.7a1 1 0 0 1-1 1H4.5a1 1 0 0 1-1-1v-6a1 1 0 0 1 1-1h2.7",
  "clear-all": "M3.5 4.5h9M5 8h7.5M6.5 11.5H12",
  trash: "M3.5 4.5h9M6 4.5V3.2h4v1.3M4.8 4.5l.6 8h5.2l.6-8",
  add: "M8 3.5v9M3.5 8h9",
  terminal: "M3.5 4.5 7 8l-3.5 3.5M8.5 11.5h4",
  close: "M4.5 4.5l7 7M11.5 4.5l-7 7",
};

function consoleIcon(name: string, className?: string) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("class", className ? `factory-console-svg ${className}` : "factory-console-svg");
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute("d", CONSOLE_ICON_PATHS[name] ?? CONSOLE_ICON_PATHS["terminal"] ?? "");
  svg.append(path);
  return svg;
}

function codiconButton(options: {
  icon: string;
  label: string;
  title?: string;
  control?: string;
  className?: string;
  action: () => void;
}) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = options.className
    ? `factory-console-icon-btn ${options.className}`
    : "factory-console-icon-btn";
  button.setAttribute("aria-label", options.label);
  button.title = options.title ?? options.label;
  if (options.control) button.dataset.control = options.control;
  button.append(consoleIcon(options.icon));
  button.addEventListener("click", (event) => {
    event.stopPropagation();
    options.action();
  });
  return button;
}

function textButton(label: string, action: () => void, control = label) {
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = label;
  button.dataset.control = control;
  button.addEventListener("click", action);
  return button;
}

type ProcessHubListener = (processes: readonly RuntimeProcess[]) => void;

class FactoryProcessHub {
  readonly #listeners = new Set<ProcessHubListener>();
  #processes: RuntimeProcess[] = [];
  #widget: FactoryRuntimeWidget | undefined;

  get processes(): readonly RuntimeProcess[] {
    return this.#processes;
  }

  attach(widget: FactoryRuntimeWidget) {
    this.#widget = widget;
  }

  detach(widget: FactoryRuntimeWidget) {
    if (this.#widget === widget) this.#widget = undefined;
  }

  publish(processes: RuntimeProcess[]) {
    this.#processes = processes;
    for (const listener of this.#listeners) listener(this.#processes);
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
    const apps = this.#processes.filter((process) => process.name !== "setup");
    await Promise.allSettled(apps.map((process) => this.runAction(process.name, "restart")));
  }
}

export const factoryProcessHub = new FactoryProcessHub();

@injectable()
export class FactoryRuntimeWidget extends BaseWidget {
  readonly #header = document.createElement("div");
  readonly #body = document.createElement("div");
  readonly #stage = document.createElement("div");
  readonly #sidebar = document.createElement("aside");
  readonly #serviceList = document.createElement("div");
  readonly #terminalList = document.createElement("div");
  readonly #output = document.createElement("pre");
  readonly #terminalPanels = document.createElement("div");
  readonly #statusBanner = document.createElement("div");
  readonly #clearedOutput = new Map<string, string>();
  readonly #views = new Map<string, TerminalView>();
  readonly #catalogue = new Map<string, StoredTerminal[]>();
  #selection: ActiveSelection = { kind: "service", name: "app" };
  #processes: RuntimeProcess[] = [];
  #terminals: StoredTerminal[] = [];
  #events: EventSource | undefined;
  #reconnectTimer: number | undefined;
  #reconnectDelay = 1_000;
  readonly #visibility = () => {
    if (document.hidden) this.#disconnect();
    else this.#connect();
  };
  #busyProcess: string | undefined;
  readonly #follow = true;
  readonly #wrap = true;
  #renderedService: string | undefined;
  #actionError: string | undefined;
  #runtime: FactoryRuntimeReference | undefined;
  #contextMenu: HTMLElement | undefined;
  #contextSubscription: { dispose(): void };
  #writeSubscription: { dispose(): void };
  #themeSubscription: { dispose(): void } | undefined;

  constructor(@optional() @inject(ThemeService) private readonly themes?: ThemeService) {
    super();
    this.id = factoryRuntimeWidgetID;
    this.title.label = "Terminal";
    this.title.caption = "Workspace terminal and running services";
    this.title.closable = true;
    this.node.classList.add("factory-runtime-widget", "factory-console-widget");
    this.node.setAttribute("role", "region");
    this.node.setAttribute("aria-label", "Workspace terminal and services");

    this.#header.className = "factory-console-header";
    this.#body.className = "factory-console-body";
    this.#stage.className = "factory-console-stage";

    this.#output.className = "factory-runtime-output wrap";
    this.#output.setAttribute("aria-label", "Process output");
    this.#output.setAttribute("aria-live", "off");
    this.#output.tabIndex = 0;
    this.#output.textContent = "Connecting to Workspace services…";
    this.#output.addEventListener("keydown", (event) => {
      if (
        (event.metaKey && event.key.toLowerCase() === "k") ||
        (event.ctrlKey && event.key.toLowerCase() === "l")
      ) {
        event.preventDefault();
        this.#clearActiveOutput();
      }
    });

    this.#terminalPanels.className = "factory-terminal-panels";
    this.#terminalPanels.hidden = true;

    this.#statusBanner.className = "factory-compute-status";
    this.#statusBanner.setAttribute("role", "status");
    this.#statusBanner.hidden = true;

    this.#stage.append(this.#statusBanner, this.#output, this.#terminalPanels);

    this.#sidebar.className = "factory-console-sidebar";
    this.#sidebar.setAttribute("aria-label", "Terminal and service sessions");
    this.#serviceList.className = "factory-runtime-processes";
    this.#serviceList.setAttribute("role", "group");
    this.#serviceList.setAttribute("aria-label", "Workspace processes");
    this.#terminalList.className = "factory-console-terminals";
    this.#terminalList.setAttribute("role", "group");
    this.#terminalList.setAttribute("aria-label", "Terminal sessions");
    this.#sidebar.append(this.#serviceList, this.#terminalList);

    this.#body.append(this.#stage, this.#sidebar);
    this.node.append(this.#header, this.#body);

    factoryProcessHub.attach(this);

    this.#contextSubscription = factoryRuntimeContext.subscribe((state) => {
      const nextRuntime = readyRuntime(state);
      if (
        nextRuntime &&
        this.#runtime &&
        nextRuntime.workspaceID === this.#runtime.workspaceID &&
        nextRuntime.attemptID === this.#runtime.attemptID
      ) {
        this.#connect();
        this.#render();
        return;
      }
      const computeFocused =
        (this.node.contains(document.activeElement) &&
          (document.activeElement as HTMLElement).dataset.control === "compute-lifecycle") ||
        (document.activeElement === this.#output && this.#output.dataset.computeFocus === "true");
      this.#disconnect();
      for (const [id, view] of this.#views) {
        if (!nextRuntime || view.runtime.attemptID !== nextRuntime.attemptID) {
          view.dispose();
          this.#views.delete(id);
        }
      }
      this.#runtime = nextRuntime;
      this.#processes = [];
      factoryProcessHub.publish([]);
      this.#renderedService = undefined;
      this.#actionError = undefined;
      this.#terminals = nextRuntime
        ? (this.#catalogue.get(nextRuntime.attemptID) ?? readStoredTerminals(nextRuntime))
        : [];
      // Default to primary service logs on startup (Q16=A) so no idle PTY blocks automatic Pause.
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
    });

    this.#writeSubscription = factoryWriteContext.subscribe(() => {
      for (const [id, view] of this.#views) {
        if (!factoryWriteContext.allows(view.runtime.workspaceID)) {
          view.dispose();
          this.#views.delete(id);
        }
      }
      if (
        this.#selection.kind === "terminal" &&
        this.#runtime &&
        !factoryWriteContext.allows(this.#runtime.workspaceID)
      ) {
        this.#selection = { kind: "service", name: this.#processes[0]?.name ?? "app" };
      }
      this.#render();
    });

    this.#themeSubscription = this.themes?.onDidColorThemeChange(() => {
      this.#syncTerminalThemes();
    });

    document.addEventListener("visibilitychange", this.#visibility);
  }

  #currentThemeMode(): FactoryThemeMode {
    if (this.themes) return this.themes.getCurrentTheme().type === "dark" ? "dark" : "light";
    return document.documentElement.dataset.factoryTheme === "dark" ? "dark" : "light";
  }

  #terminalThemeOptions() {
    const rootStyle = getComputedStyle(document.documentElement);
    const accent = rootStyle.getPropertyValue("--factory-accent").trim() || undefined;
    const transparent =
      document.documentElement.dataset.factoryEmbedded === "true" &&
      !window.matchMedia?.("(prefers-reduced-transparency: reduce)").matches;
    return { accent, transparent };
  }

  #syncTerminalThemes() {
    const mode = this.#currentThemeMode();
    const options = this.#terminalThemeOptions();
    for (const view of this.#views.values()) view.setTheme(mode, options);
  }

  focusService(name?: string) {
    const target =
      (name && this.#processes.find((process) => process.name === name)?.name) ??
      this.#processes.find((process) => process.state === "failed")?.name ??
      this.#processes.find((process) => process.name === "app")?.name ??
      this.#processes[0]?.name ??
      name ??
      "app";
    this.#selection = { kind: "service", name: target };
    this.#render();
    this.#output.focus({ preventScroll: true });
  }

  openOrCreateTerminal() {
    const runtime = this.#runtime;
    if (!runtime || !factoryWriteContext.allows(runtime.workspaceID)) return;
    const existing = this.#terminals[0];
    if (existing) {
      this.#selection = { kind: "terminal", id: existing.id };
      this.#render();
      const view = this.#views.get(existing.id);
      view?.reconnect();
      view?.focus();
      return;
    }
    this.#createTerminal();
  }

  triggerProcessAction(name: string, action: "start" | "stop" | "restart") {
    const process = this.#processes.find((candidate) => candidate.name === name);
    if (!process) return Promise.resolve();
    return this.#runAction(process, action);
  }

  override dispose(): void {
    factoryProcessHub.detach(this);
    this.#closeContextMenu();
    this.#contextSubscription.dispose();
    this.#writeSubscription.dispose();
    this.#themeSubscription?.dispose();
    document.removeEventListener("visibilitychange", this.#visibility);
    this.#disconnect();
    for (const view of this.#views.values()) view.dispose();
    this.#views.clear();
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
    if (this.#selection.kind === "terminal") {
      const view = this.#views.get(this.#selection.id);
      view?.reconnect();
      view?.focus();
    } else {
      this.#output.focus({ preventScroll: true });
    }
  }

  protected override onBeforeHide(message: Message): void {
    this.#closeContextMenu();
    this.#disconnect();
    super.onBeforeHide(message);
  }

  #disconnect() {
    window.clearTimeout(this.#reconnectTimer);
    this.#reconnectTimer = undefined;
    this.#events?.close();
    this.#events = undefined;
  }

  #connect() {
    if (this.#events || !this.isAttached || !this.isVisible || document.hidden) return;
    const runtime = this.#runtime;
    if (!runtime) return;
    window.clearTimeout(this.#reconnectTimer);
    this.#reconnectTimer = undefined;
    const source = new EventSource(factoryRuntimePath(runtime, "processes/events"), {
      withCredentials: true,
    });
    this.#events = source;
    source.addEventListener("snapshot", (event) => {
      if (this.#events !== source || this.#runtime?.attemptID !== runtime.attemptID) return;
      this.#reconnectDelay = 1_000;
      try {
        const value = JSON.parse((event as MessageEvent<string>).data) as RuntimeProcessResponse;
        this.#processes = Array.isArray(value.processes) ? value.processes : [];
        factoryProcessHub.publish(this.#processes);
        const current = this.#selection;
        if (
          current.kind === "service" &&
          !this.#processes.some((process) => process.name === current.name)
        ) {
          this.#selection = {
            kind: "service",
            name:
              this.#processes.find((process) => process.name === "app")?.name ??
              this.#processes[0]?.name ??
              "app",
          };
        }
        this.#render();
      } catch {
        this.#output.textContent = "Process events are unavailable.";
      }
    });
    source.addEventListener("error", () => {
      if (this.#events !== source) return;
      this.#disconnect();
      this.#output.textContent = "Workspace services are reconnecting…";
      factoryRuntimeContext.refresh(runtime);
      const delay = this.#reconnectDelay;
      this.#reconnectDelay = Math.min(this.#reconnectDelay * 2, 5_000);
      this.#reconnectTimer = window.setTimeout(() => {
        this.#reconnectTimer = undefined;
        if (this.#runtime?.attemptID === runtime.attemptID) this.#connect();
      }, delay);
    });
  }

  #newTerminal(index: number): StoredTerminal {
    while (this.#terminals.some((terminal) => terminal.name === `Terminal ${index}`)) index++;
    return { id: crypto.randomUUID().replaceAll("-", ""), name: `Terminal ${index}` };
  }

  #saveTerminals() {
    if (!this.#runtime) return;
    this.#catalogue.set(this.#runtime.attemptID, this.#terminals);
    const activeID = this.#selection.kind === "terminal" ? this.#selection.id : undefined;
    writeStoredTerminals(this.#runtime, this.#terminals, activeID);
  }

  #createTerminal() {
    if (
      !this.#runtime ||
      this.#terminals.length >= 8 ||
      !factoryWriteContext.allows(this.#runtime.workspaceID)
    )
      return;
    const terminal = this.#newTerminal(this.#terminals.length + 1);
    this.#terminals = [...this.#terminals, terminal];
    this.#selection = { kind: "terminal", id: terminal.id };
    this.#saveTerminals();
    this.#render();
    this.#views.get(terminal.id)?.focus();
  }

  #clearActiveOutput() {
    if (this.#selection.kind === "terminal") {
      this.#views.get(this.#selection.id)?.clear();
      return;
    }
    const selected = this.#selectedService();
    if (selected) {
      this.#clearedOutput.set(selected.name, selected.output);
      this.#render();
    }
  }

  #selectedService(): RuntimeProcess | undefined {
    if (this.#selection.kind !== "service") return undefined;
    const targetName = this.#selection.name;
    return this.#processes.find((process) => process.name === targetName) ?? this.#processes[0];
  }

  #render() {
    const focused = this.node.contains(document.activeElement)
      ? (document.activeElement as HTMLElement)
      : undefined;
    const focusControl = focused?.dataset.control;
    const focusProcess = focused?.dataset.process;
    const focusTerminal = focused?.dataset.terminal;

    if (!this.#runtime) {
      this.#renderUnavailable();
      return;
    }

    this.#sidebar.hidden = false;
    this.#statusBanner.hidden = true;
    this.#statusBanner.replaceChildren();
    this.#renderHeader();
    this.#renderSidebar();
    this.#renderStage();

    if (focusControl)
      this.node.querySelector<HTMLElement>(`[data-control="${CSS.escape(focusControl)}"]`)?.focus();
    else if (focusProcess)
      this.node
        .querySelector<HTMLButtonElement>(`[data-process="${CSS.escape(focusProcess)}"]`)
        ?.focus();
    else if (focusTerminal)
      this.node
        .querySelector<HTMLButtonElement>(`[data-terminal="${CSS.escape(focusTerminal)}"]`)
        ?.focus();
  }

  #renderUnavailable() {
    const state = factoryRuntimeContext.value;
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
    if (
      state &&
      ["failed", "stopped", "paused", "pausing", "resuming", "pause-uncertain"].includes(
        state.state,
      )
    ) {
      const checking =
        state.state === "pause-uncertain" ||
        (["pausing", "resuming"].includes(state.state) && Boolean(state.failure));
      const label = checking
        ? state.state === "pause-uncertain"
          ? "Check Pause"
          : "Check compute status"
        : state.state === "pausing"
          ? "Pausing workspace…"
          : state.state === "resuming"
            ? "Resuming workspace…"
            : state.state === "failed"
              ? "Retry workspace"
              : state.state === "paused"
                ? "Resume workspace"
                : "Start workspace";
      const pending = !checking && ["pausing", "resuming"].includes(state.state);
      const start = textButton(
        label,
        () =>
          void (checking
            ? state.state === "pause-uncertain"
              ? factoryRuntimeContext.pause()
              : factoryRuntimeContext.observe()
            : factoryRuntimeContext.prepare()),
        "compute-lifecycle",
      );
      start.disabled =
        pending ||
        (label !== "Check compute status" && !factoryWriteContext.allows(state.workspaceID));
      start.setAttribute("aria-busy", String(pending));
      this.#statusBanner.append(start);
      this.#statusBanner.hidden = false;
    }
  }

  #renderHeader() {
    this.#header.replaceChildren();
    const runtime = this.#runtime;
    if (!runtime) return;
    const canWrite = factoryWriteContext.allows(runtime.workspaceID);

    const left = document.createElement("div");
    left.className = "factory-console-header-left";

    if (this.#selection.kind === "terminal") {
      const activeTerminal = this.#terminals.find(
        (t) => t.id === (this.#selection as { kind: "terminal"; id: string }).id,
      );
      const icon = consoleIcon("terminal", "factory-console-kind-icon");
      const title = document.createElement("strong");
      title.className = "factory-console-active-title";
      title.textContent = activeTerminal?.name ?? "Terminal";
      const meta = document.createElement("span");
      meta.className = "factory-console-active-meta";
      meta.textContent = "Interactive shell";
      left.append(icon, title, meta);
    } else {
      const selected = this.#selectedService();
      if (selected) {
        const dot = document.createElement("span");
        dot.className = `factory-runtime-state ${selected.state}`;
        const title = document.createElement("strong");
        title.className = "factory-console-active-title";
        title.textContent = processLabel(selected);
        const meta = document.createElement("span");
        meta.className = "factory-console-active-meta";
        meta.textContent = stateLabel(selected);
        left.append(dot, title, meta);
      } else {
        const title = document.createElement("strong");
        title.className = "factory-console-active-title";
        title.textContent = "Workspace";
        left.append(title);
      }
    }

    // Compact switcher shown only when sidebar collapses on narrow widths (< 640px).
    const compactSwitcher = document.createElement("select");
    compactSwitcher.className = "factory-console-compact-select";
    compactSwitcher.setAttribute("aria-label", "Switch terminal or service");
    const currentSelection = this.#selection;
    for (const process of this.#processes) {
      const option = document.createElement("option");
      option.value = `service:${process.name}`;
      option.textContent = `${processLabel(process)} · ${stateLabel(process)}`;
      option.selected =
        currentSelection.kind === "service" && currentSelection.name === process.name;
      compactSwitcher.append(option);
    }
    for (const terminal of this.#terminals) {
      const option = document.createElement("option");
      option.value = `terminal:${terminal.id}`;
      option.textContent = `>_ ${terminal.name}`;
      option.selected = currentSelection.kind === "terminal" && currentSelection.id === terminal.id;
      compactSwitcher.append(option);
    }
    compactSwitcher.addEventListener("change", () => {
      const value = compactSwitcher.value;
      if (value.startsWith("service:")) {
        this.#selection = { kind: "service", name: value.slice("service:".length) };
        this.#render();
      } else if (value.startsWith("terminal:")) {
        const id = value.slice("terminal:".length);
        this.#selection = { kind: "terminal", id };
        this.#saveTerminals();
        this.#render();
        const view = this.#views.get(id);
        view?.reconnect();
        view?.focus();
      }
    });
    if (compactSwitcher.options.length > 0) left.append(compactSwitcher);

    const actions = document.createElement("div");
    actions.className = "factory-console-header-actions";

    if (this.#selection.kind === "service") {
      const selected = this.#selectedService();
      if (selected && selected.name !== "setup") {
        const canStart = selected.state === "stopped" || selected.state === "failed";
        const restart = codiconButton({
          icon: "debug-restart",
          label: "Restart",
          title: canWrite
            ? `Restart ${processLabel(selected)}`
            : "Observation mode. Request editing to control services.",
          control: "process-restart",
          action: () => void this.#runAction(selected, "restart"),
        });
        restart.disabled =
          !canWrite ||
          this.#busyProcess === selected.name ||
          selected.state === "starting" ||
          selected.state === "stopping";

        const lifecycle = codiconButton({
          icon: canStart ? "play" : "debug-stop",
          label: canStart ? "Start" : "Stop",
          title: canWrite
            ? `${canStart ? "Start" : "Stop"} ${processLabel(selected)}`
            : "Observation mode. Request editing to control services.",
          control: "process-lifecycle",
          action: () => void this.#runAction(selected, canStart ? "start" : "stop"),
        });
        lifecycle.disabled =
          !canWrite || this.#busyProcess === selected.name || selected.state === "stopping";
        lifecycle.setAttribute("aria-busy", String(this.#busyProcess === selected.name));

        const preview = codiconButton({
          icon: "link-external",
          label: "Preview",
          title: `Open ${processLabel(selected)} in Preview`,
          control: "process-preview",
          action: () => void openFactoryPreview(runtime, selected.name, processLabel(selected)),
        });
        preview.disabled = selected.state !== "running";

        actions.append(restart, lifecycle, preview);
      }
      const clear = codiconButton({
        icon: "clear-all",
        label: "Clear",
        title: "Clear output (⌘K / Ctrl+L)",
        control: "clear",
        action: () => this.#clearActiveOutput(),
      });
      actions.append(clear);
    } else {
      const terminalID = this.#selection.id;
      const clear = codiconButton({
        icon: "clear-all",
        label: "Clear",
        title: "Clear terminal",
        control: "clear",
        action: () => this.#clearActiveOutput(),
      });
      const kill = codiconButton({
        icon: "trash",
        label: "Close terminal",
        title: "Close active terminal session",
        control: "terminal-close",
        action: () => void this.#closeTerminal(terminalID),
      });
      actions.append(clear, kill);
    }

    const addTerminal = codiconButton({
      icon: "add",
      label: "New terminal",
      title: canWrite
        ? "New Linux terminal (bash)"
        : "Observation mode. Take over editing to open a terminal.",
      control: "new-terminal",
      action: () => this.#createTerminal(),
    });
    addTerminal.disabled = !canWrite || this.#terminals.length >= 8;
    actions.append(addTerminal);

    this.#header.append(left, actions);
  }

  #renderSidebar() {
    this.#serviceList.replaceChildren();
    this.#terminalList.replaceChildren();
    const runtime = this.#runtime;
    if (!runtime) return;
    const canWrite = factoryWriteContext.allows(runtime.workspaceID);

    if (this.#processes.length > 0) {
      const heading = document.createElement("div");
      heading.className = "factory-console-section-title";
      heading.textContent = "Services";
      this.#serviceList.append(heading);

      for (const process of this.#processes) {
        const isSelected =
          this.#selection.kind === "service" && this.#selection.name === process.name;
        const row = document.createElement("div");
        row.className = "factory-console-row";
        row.classList.toggle("active", isSelected);

        const button = document.createElement("button");
        button.type = "button";
        button.className = "factory-runtime-process";
        button.dataset.process = process.name;
        button.classList.toggle("active", isSelected);
        button.setAttribute("aria-pressed", String(isSelected));

        const dot = document.createElement("span");
        dot.className = `factory-runtime-state ${process.state}`;
        const copy = document.createElement("span");
        copy.className = "factory-console-row-copy";
        const label = document.createElement("strong");
        label.textContent = processLabel(process);
        const state = document.createElement("small");
        state.textContent = stateLabel(process);
        copy.append(label, state);
        button.append(dot, copy);
        button.addEventListener("click", () => {
          this.#selection = { kind: "service", name: process.name };
          this.#render();
        });
        row.addEventListener("contextmenu", (event) => {
          event.preventDefault();
          this.#openServiceContextMenu(event.clientX, event.clientY, process, runtime, canWrite);
        });
        row.append(button);

        if (process.name !== "setup") {
          const quick = document.createElement("div");
          quick.className = "factory-console-row-actions";
          const restart = codiconButton({
            icon: "debug-restart",
            label: "Restart service",
            title: `Restart ${processLabel(process)}`,
            action: () => void this.#runAction(process, "restart"),
          });
          restart.disabled =
            !canWrite ||
            this.#busyProcess === process.name ||
            process.state === "starting" ||
            process.state === "stopping";
          const preview = codiconButton({
            icon: "link-external",
            label: "Open service preview",
            title: `Open ${processLabel(process)} preview`,
            action: () => void openFactoryPreview(runtime, process.name, processLabel(process)),
          });
          preview.disabled = process.state !== "running";
          quick.append(restart, preview);
          row.append(quick);
        }
        this.#serviceList.append(row);
      }
    }

    const termHeader = document.createElement("div");
    termHeader.className = "factory-console-section-title";
    const termLabel = document.createElement("span");
    termLabel.textContent = "Terminals";
    const termAdd = codiconButton({
      icon: "add",
      label: "New terminal session",
      title: "New Linux terminal",
      className: "factory-console-section-add",
      action: () => this.#createTerminal(),
    });
    termAdd.disabled = !canWrite || this.#terminals.length >= 8;
    termHeader.append(termLabel, termAdd);
    this.#terminalList.append(termHeader);

    if (this.#terminals.length === 0) {
      const spawn = document.createElement("button");
      spawn.type = "button";
      spawn.className = "factory-console-spawn";
      spawn.disabled = !canWrite;
      const icon = consoleIcon("terminal", "factory-console-kind-icon");
      const label = document.createElement("span");
      label.textContent = canWrite ? "New terminal" : "Read-only";
      spawn.append(icon, label);
      spawn.addEventListener("click", () => this.#createTerminal());
      this.#terminalList.append(spawn);
    } else {
      for (const terminal of this.#terminals) {
        const isSelected =
          this.#selection.kind === "terminal" && this.#selection.id === terminal.id;
        const row = document.createElement("div");
        row.className = "factory-console-row";
        row.classList.toggle("active", isSelected);

        const select = document.createElement("button");
        select.type = "button";
        select.className = "factory-runtime-process factory-console-terminal-btn";
        select.dataset.terminal = terminal.id;
        select.classList.toggle("active", isSelected);
        select.setAttribute("aria-pressed", String(isSelected));
        select.title = `${terminal.name} · Double-click or press F2 to rename`;

        const icon = consoleIcon("terminal", "factory-console-kind-icon");
        const name = document.createElement("strong");
        name.textContent = terminal.name;
        select.append(icon, name);

        select.addEventListener("click", () => {
          this.#selection = { kind: "terminal", id: terminal.id };
          this.#saveTerminals();
          this.#render();
          const view = this.#views.get(terminal.id);
          view?.reconnect();
          view?.focus();
        });
        select.addEventListener("dblclick", () => this.#renameTerminal(terminal, select));
        select.addEventListener("keydown", (event) => {
          if (event.key === "F2") {
            event.preventDefault();
            this.#renameTerminal(terminal, select);
          }
        });

        const quick = document.createElement("div");
        quick.className = "factory-console-row-actions";
        const close = codiconButton({
          icon: "close",
          label: `Close ${terminal.name}`,
          action: () => void this.#closeTerminal(terminal.id),
        });
        quick.append(close);

        row.append(select, quick);
        this.#terminalList.append(row);
      }
    }
  }

  #renderStage() {
    const runtime = this.#runtime;
    if (!runtime) return;
    const canWrite = factoryWriteContext.allows(runtime.workspaceID);

    // Ensure TerminalViews exist for open terminals only when visible and writable.
    if (canWrite && this.isVisible) {
      const mode = this.#currentThemeMode();
      const options = this.#terminalThemeOptions();
      for (const terminal of this.#terminals) {
        if (!this.#views.has(terminal.id)) {
          const view = new TerminalView(
            terminal.id,
            runtime,
            getComputedStyle(this.node),
            mode,
            options,
          );
          this.#views.set(terminal.id, view);
          this.#terminalPanels.append(view.host);
        }
      }
    }

    const showingTerminal = this.#selection.kind === "terminal" && canWrite;
    const activeTerminalID = this.#selection.kind === "terminal" ? this.#selection.id : undefined;

    for (const view of this.#views.values()) {
      view.show(
        showingTerminal &&
          this.isVisible &&
          view.runtime.attemptID === runtime.attemptID &&
          view.id === activeTerminalID,
      );
    }

    this.#terminalPanels.hidden = !showingTerminal;
    this.#output.hidden = showingTerminal;

    const existingAlert = this.#stage.querySelector<HTMLElement>(".factory-runtime-error");
    if (this.#actionError && !showingTerminal) {
      const alert = existingAlert ?? document.createElement("p");
      alert.setAttribute("role", "alert");
      alert.className = "factory-runtime-error";
      alert.textContent = this.#actionError;
      if (!existingAlert) this.#stage.insertBefore(alert, this.#output);
    } else {
      existingAlert?.remove();
    }

    if (showingTerminal) return;

    const selected = this.#selectedService();
    const switchedService = selected?.name !== this.#renderedService;
    const previousScrollTop = this.#output.scrollTop;
    const wasAtBottom =
      this.#output.scrollHeight - this.#output.scrollTop - this.#output.clientHeight < 8;
    this.#renderedService = selected?.name;
    this.#output.classList.toggle("wrap", this.#wrap);
    this.#output.setAttribute("aria-live", "off");
    const output = selected?.output ?? "";
    const cleared = selected ? this.#clearedOutput.get(selected.name) : undefined;
    this.#output.textContent =
      cleared !== undefined && output.startsWith(cleared)
        ? output.slice(cleared.length)
        : output || `${selected ? processLabel(selected) : "Workspace"} has no output yet.`;
    if (this.#follow && (switchedService || wasAtBottom)) {
      this.#output.scrollTop = this.#output.scrollHeight;
    } else {
      this.#output.scrollTop = previousScrollTop;
    }
  }

  #openServiceContextMenu(
    x: number,
    y: number,
    process: RuntimeProcess,
    runtime: FactoryRuntimeReference,
    canWrite: boolean,
  ) {
    this.#closeContextMenu();
    const menu = document.createElement("div");
    menu.className = "factory-console-menu";
    menu.setAttribute("role", "menu");

    const addItem = (label: string, icon: string, disabled: boolean, action: () => void) => {
      const item = document.createElement("button");
      item.type = "button";
      item.setAttribute("role", "menuitem");
      item.disabled = disabled;
      const text = document.createElement("span");
      text.textContent = label;
      item.append(consoleIcon(icon), text);
      item.addEventListener("click", () => {
        this.#closeContextMenu();
        action();
      });
      menu.append(item);
    };

    if (process.name !== "setup") {
      const canStart = process.state === "stopped" || process.state === "failed";
      addItem(
        `Restart ${processLabel(process)}`,
        "debug-restart",
        !canWrite || process.state === "starting" || process.state === "stopping",
        () => void this.#runAction(process, "restart"),
      );
      addItem(
        canStart ? `Start ${processLabel(process)}` : `Stop ${processLabel(process)}`,
        canStart ? "play" : "debug-stop",
        !canWrite || process.state === "stopping",
        () => void this.#runAction(process, canStart ? "start" : "stop"),
      );
      addItem(
        "Open in Preview",
        "link-external",
        process.state !== "running",
        () => void openFactoryPreview(runtime, process.name, processLabel(process)),
      );
    }
    addItem("Clear output", "clear-all", false, () => {
      this.#clearedOutput.set(process.name, process.output);
      this.#render();
    });

    document.body.append(menu);
    const rect = menu.getBoundingClientRect();
    menu.style.left = `${Math.max(8, Math.min(x, window.innerWidth - rect.width - 8))}px`;
    menu.style.top = `${Math.max(8, Math.min(y, window.innerHeight - rect.height - 8))}px`;
    this.#contextMenu = menu;

    const dismiss = (event: Event) => {
      if (event instanceof KeyboardEvent && event.key !== "Escape") return;
      if (event.target instanceof Node && menu.contains(event.target)) return;
      this.#closeContextMenu();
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
  }

  #closeContextMenu() {
    this.#contextMenu?.remove();
    this.#contextMenu = undefined;
  }

  #renameTerminal(terminal: StoredTerminal, button: HTMLButtonElement) {
    const input = document.createElement("input");
    input.className = "factory-console-rename";
    input.value = terminal.name;
    input.setAttribute("aria-label", "Terminal name");
    let finished = false;
    const commit = () => {
      if (finished) return;
      finished = true;
      const name = input.value.trim().slice(0, 32) || terminal.name;
      this.#terminals = this.#terminals.map((candidate) =>
        candidate.id === terminal.id ? { ...candidate, name } : candidate,
      );
      this.#saveTerminals();
      this.#render();
    };
    input.addEventListener("blur", commit, { once: true });
    input.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" && event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      if (event.key === "Escape") input.value = terminal.name;
      commit();
    });
    button.replaceWith(input);
    input.select();
  }

  async #closeTerminal(id: string) {
    const view = this.#views.get(id);
    const runtime = view?.runtime ?? this.#runtime;
    if (!runtime) return;
    if (view && !view.beginClose()) return;
    try {
      await closeFactoryTerminalSession(runtime, id);
    } catch {
      view?.cancelClose();
      view?.terminal.write(
        "\r\nTerminal close failed. Closure was not confirmed; retry closing this session.\r\n",
      );
      return;
    }
    this.#views.get(id)?.dispose();
    this.#views.delete(id);
    const original = this.#catalogue.get(runtime.attemptID) ?? readStoredTerminals(runtime);
    const retained = original.filter((terminal) => terminal.id !== id);
    this.#catalogue.set(runtime.attemptID, retained);
    writeStoredTerminals(runtime, retained);
    if (this.#runtime?.attemptID !== runtime.attemptID) return;
    this.#terminals = retained;
    if (this.#selection.kind === "terminal" && this.#selection.id === id) {
      const nextTerm = this.#terminals[0];
      this.#selection = nextTerm
        ? { kind: "terminal", id: nextTerm.id }
        : { kind: "service", name: this.#processes[0]?.name ?? "app" };
    }
    this.#saveTerminals();
    this.#render();
  }

  async #runAction(process: RuntimeProcess, action: "start" | "stop" | "restart") {
    const runtime = this.#runtime;
    if (!runtime || this.#busyProcess || process.name === "setup") return;
    const path = factoryProcessActionPath(runtime, process.name, action);
    this.#busyProcess = process.name;
    this.#actionError = undefined;
    this.#render();
    try {
      const response = await fetch(path, { method: "POST", credentials: "same-origin" });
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
export class FactoryRuntimeContribution extends AbstractViewContribution<FactoryRuntimeWidget> {
  constructor(
    @inject(FileNavigatorContribution)
    private readonly navigator: FileNavigatorContribution,
  ) {
    super({
      widgetId: factoryRuntimeWidgetID,
      widgetName: "Terminal",
      defaultWidgetOptions: { area: "bottom", rank: 50 },
      toggleCommandId: "factory.run.toggle",
    });
  }

  async initializeLayout(): Promise<void> {
    await this.navigator.openView({ activate: false, reveal: true });
    await this.openView({ activate: false, reveal: true });
  }
}
