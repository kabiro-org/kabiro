import type { FrontendApplicationContribution } from "@theia/core/lib/browser/frontend-application-contribution";
import { StatusBar, StatusBarAlignment } from "@theia/core/lib/browser/status-bar/status-bar";
import { inject, injectable } from "@theia/core/shared/inversify";
import { el, menuItem } from "./kabiro-dom";
import {
  type KabiroRuntimeState,
  kabiroRuntimeContext,
  openKabiroPreview,
  readyRuntime,
} from "./kabiro-runtime-context";
import {
  computeLifecycleAction,
  KabiroRuntimeContribution,
  kabiroProcessHub,
  mountFloatingMenu,
  processLabel,
  type RuntimeProcess,
} from "./kabiro-runtime-widget";
import { kabiroWriteContext } from "./kabiro-write-context";

const STATUS_BAR_ID = "kabiro-compute-corner";

const STATE_STATUS_COPY: Record<string, readonly [text: string, tooltip: string]> = {
  paused: [
    "$(debug-pause) Paused",
    "Workspace compute is paused. Files and edits are preserved. Click to resume.",
  ],
  pausing: ["$(loading~spin) Pausing…", "Pausing workspace compute…"],
  starting: ["$(loading~spin) Starting…", "Preparing workspace compute…"],
  "create-intended": ["$(loading~spin) Starting…", "Preparing workspace compute…"],
  resuming: ["$(loading~spin) Resuming…", "Preparing workspace compute…"],
  "pause-uncertain": ["$(question) Pause uncertain", "Pause state is uncertain. Click to verify."],
  failed: ["$(error) Compute failed", "Workspace compute failed. Click to retry."],
  stopped: ["$(debug-stop) Stopped", "Workspace compute is stopped. Click to start."],
};

@injectable()
export class KabiroComputeStatusContribution implements FrontendApplicationContribution {
  #runtimeSubscription: { dispose(): void } | undefined;
  #writeSubscription: { dispose(): void } | undefined;
  #processSubscription: { dispose(): void } | undefined;
  #menu: HTMLElement | undefined;
  #state: KabiroRuntimeState | undefined;
  #processes: readonly RuntimeProcess[] = [];

  constructor(
    @inject(StatusBar) private readonly statusBar: StatusBar,
    @inject(KabiroRuntimeContribution)
    private readonly consoleContribution: KabiroRuntimeContribution,
  ) {}

  onDidInitializeLayout(): void {
    this.#runtimeSubscription = kabiroRuntimeContext.subscribe((state) => {
      this.#state = state;
      this.#renderStatusBar();
    });
    this.#writeSubscription = kabiroWriteContext.subscribe(() => {
      this.#renderStatusBar();
    });
    this.#processSubscription = kabiroProcessHub.subscribe((processes) => {
      this.#processes = processes;
      this.#renderStatusBar();
    });
  }

  onStop(): void {
    this.#closeMenu();
    this.#runtimeSubscription?.dispose();
    this.#writeSubscription?.dispose();
    this.#processSubscription?.dispose();
    void this.statusBar.removeElement(STATUS_BAR_ID);
  }

  #renderStatusBar() {
    const state = this.#state;
    if (!state) {
      void this.statusBar.removeElement(STATUS_BAR_ID);
      return;
    }
    const apps = this.#processes.filter((process) => process.name !== "setup");
    const runningApps = apps.filter((process) => process.state === "running").length;
    const failedApps = apps.filter((process) => process.state === "failed").length;

    let text = "$(vm-running) Workspace";
    let tooltip = "Workspace compute controls";
    if (state.state === "ready") {
      if (failedApps > 0) {
        text = `$(warning) Workspace · ${failedApps} failed`;
        tooltip = "One or more workspace apps failed. Click to inspect logs or restart.";
      } else if (runningApps > 0) {
        text = `$(vm-running) Workspace · ${runningApps} ${runningApps === 1 ? "app" : "apps"}`;
        tooltip = "Workspace is running. Click for compute and service controls.";
      }
    } else {
      const entry = STATE_STATUS_COPY[state.state];
      if (entry) [text, tooltip] = entry;
    }

    void this.statusBar.setElement(STATUS_BAR_ID, {
      text,
      tooltip,
      alignment: StatusBarAlignment.LEFT,
      priority: 1000,
      onclick: () => this.#toggleMenu(),
      accessibilityInformation: {
        label: `${text.replace(/\$\([^)]+\)/g, "").trim()}. ${tooltip}`,
      },
    });
  }

  #toggleMenu() {
    if (this.#menu) {
      this.#closeMenu();
      return;
    }
    const state = this.#state;
    if (!state) return;
    const runtime = readyRuntime(state);
    const canWrite = kabiroWriteContext.allows(state.workspaceID);
    const menu = el("div", {
      class: "kabiro-console-menu kabiro-compute-menu",
      role: "menu",
      "aria-label": "Workspace compute controls",
    });
    const addSection = (label: string) =>
      menu.append(el("div", "kabiro-console-menu-heading", label));
    const addItem = (
      label: string,
      icon: string,
      disabled: boolean,
      action: () => void,
      detail?: string,
    ) =>
      menu.append(
        menuItem(
          label,
          icon,
          disabled,
          () => {
            this.#closeMenu();
            action();
          },
          detail,
        ),
      );

    addSection("Workspace Compute");
    if (runtime) {
      const openConsole = (after: () => void) => () =>
        void this.consoleContribution.openView({ activate: true, reveal: true }).then(after);
      addItem(
        "New Linux terminal",
        "terminal",
        !canWrite,
        openConsole(() => kabiroProcessHub.openTerminal()),
        "Open interactive bash shell",
      );
      const apps = this.#processes.filter((process) => process.name !== "setup");
      const firstApp = apps[0];
      if (firstApp) {
        addItem(
          apps.length > 1 ? "Restart all apps" : `Restart ${processLabel(firstApp)}`,
          "debug-restart",
          !canWrite,
          () => void kabiroProcessHub.restartAllApps(),
        );
      }
      addItem(
        "Pause workspace",
        "debug-pause",
        !canWrite,
        () => void kabiroRuntimeContext.pause(),
        "Retains files & memory; stops active compute",
      );

      if (apps.length > 0) {
        addSection("Services");
        for (const process of apps) {
          addItem(
            `${processLabel(process)} · logs`,
            process.state === "failed" ? "error" : "output",
            false,
            openConsole(() => kabiroProcessHub.focusService(process.name)),
            process.state === "running" ? "Running" : process.state,
          );
          if (process.state === "running") {
            addItem(
              `Open ${processLabel(process)} preview`,
              "link-external",
              false,
              () => void openKabiroPreview(runtime, process.name, processLabel(process)),
            );
          }
        }
      }
    } else {
      const action = computeLifecycleAction(state, canWrite);
      addItem(action.label, action.icon, action.disabled, action.run);
    }

    this.#menu = mountFloatingMenu(
      menu,
      { anchor: document.getElementById(`status-bar-${STATUS_BAR_ID}`) },
      () => this.#closeMenu(),
    );
  }

  #closeMenu() {
    this.#menu?.remove();
    this.#menu = undefined;
  }
}
