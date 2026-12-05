import type { FrontendApplicationContribution } from "@theia/core/lib/browser/frontend-application-contribution";
import { StatusBar, StatusBarAlignment } from "@theia/core/lib/browser/status-bar/status-bar";
import { inject, injectable } from "@theia/core/shared/inversify";
import {
  type KabiroRuntimeState,
  kabiroRuntimeContext,
  openKabiroPreview,
  readyRuntime,
} from "./kabiro-runtime-context";
import {
  KabiroRuntimeContribution,
  kabiroProcessHub,
  processLabel,
  type RuntimeProcess,
} from "./kabiro-runtime-widget";
import { kabiroWriteContext } from "./kabiro-write-context";

const STATUS_BAR_ID = "kabiro-compute-corner";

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
    } else if (state.state === "paused") {
      text = "$(debug-pause) Paused";
      tooltip = "Workspace compute is paused. Files and edits are preserved. Click to resume.";
    } else if (state.state === "pausing") {
      text = "$(loading~spin) Pausing…";
      tooltip = "Pausing workspace compute…";
    } else if (
      state.state === "starting" ||
      state.state === "resuming" ||
      state.state === "create-intended"
    ) {
      text = state.state === "resuming" ? "$(loading~spin) Resuming…" : "$(loading~spin) Starting…";
      tooltip = "Preparing workspace compute…";
    } else if (state.state === "pause-uncertain") {
      text = "$(question) Pause uncertain";
      tooltip = "Pause state is uncertain. Click to verify.";
    } else if (state.state === "failed") {
      text = "$(error) Compute failed";
      tooltip = "Workspace compute failed. Click to retry.";
    } else if (state.state === "stopped") {
      text = "$(debug-stop) Stopped";
      tooltip = "Workspace compute is stopped. Click to start.";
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
    const menu = document.createElement("div");
    menu.className = "kabiro-console-menu kabiro-compute-menu";
    menu.setAttribute("role", "menu");
    menu.setAttribute("aria-label", "Workspace compute controls");

    const addSection = (label: string) => {
      const heading = document.createElement("div");
      heading.className = "kabiro-console-menu-heading";
      heading.textContent = label;
      menu.append(heading);
    };

    const addItem = (
      label: string,
      icon: string,
      disabled: boolean,
      action: () => void,
      detail?: string,
    ) => {
      const item = document.createElement("button");
      item.type = "button";
      item.setAttribute("role", "menuitem");
      item.disabled = disabled;
      const glyph = document.createElement("span");
      glyph.className = `codicon codicon-${icon}`;
      glyph.setAttribute("aria-hidden", "true");
      const copy = document.createElement("span");
      copy.className = "kabiro-console-menu-copy";
      const title = document.createElement("span");
      title.textContent = label;
      copy.append(title);
      if (detail) {
        const sub = document.createElement("small");
        sub.textContent = detail;
        copy.append(sub);
      }
      item.append(glyph, copy);
      item.addEventListener("click", () => {
        this.#closeMenu();
        action();
      });
      menu.append(item);
    };

    addSection("Workspace Compute");
    if (runtime) {
      addItem(
        "New Linux terminal",
        "terminal",
        !canWrite,
        () => {
          void this.consoleContribution.openView({ activate: true, reveal: true }).then(() => {
            kabiroProcessHub.openTerminal();
          });
        },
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
            () => {
              void this.consoleContribution.openView({ activate: true, reveal: true }).then(() => {
                kabiroProcessHub.focusService(process.name);
              });
            },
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
      const checking =
        state.state === "pause-uncertain" ||
        (["pausing", "resuming"].includes(state.state) && Boolean(state.failure));
      const pending = !checking && ["pausing", "resuming"].includes(state.state);
      const label = checking
        ? state.state === "pause-uncertain"
          ? "Check Pause status"
          : "Check compute status"
        : state.state === "paused"
          ? "Resume workspace"
          : state.state === "failed"
            ? "Retry workspace"
            : "Start workspace";
      addItem(
        label,
        checking ? "sync" : "play",
        pending || (!checking && !canWrite),
        () =>
          void (checking
            ? state.state === "pause-uncertain"
              ? kabiroRuntimeContext.pause()
              : kabiroRuntimeContext.observe()
            : kabiroRuntimeContext.prepare()),
      );
    }

    document.body.append(menu);
    const anchor = document.getElementById(`status-bar-${STATUS_BAR_ID}`);
    const anchorRect = anchor?.getBoundingClientRect();
    const menuRect = menu.getBoundingClientRect();
    const left = Math.max(
      8,
      Math.min(anchorRect?.left ?? 8, window.innerWidth - menuRect.width - 8),
    );
    const top = Math.max(8, (anchorRect?.top ?? window.innerHeight - 28) - menuRect.height - 6);
    menu.style.left = `${left}px`;
    menu.style.top = `${top}px`;
    this.#menu = menu;

    const dismiss = (event: Event) => {
      if (event instanceof KeyboardEvent && event.key !== "Escape") return;
      if (
        event.target instanceof Node &&
        (menu.contains(event.target) || anchor?.contains(event.target))
      )
        return;
      this.#closeMenu();
    };
    window.addEventListener("pointerdown", dismiss, true);
    window.addEventListener("keydown", dismiss, true);
    const originalRemove = menu.remove.bind(menu);
    menu.remove = () => {
      window.removeEventListener("pointerdown", dismiss, true);
      window.removeEventListener("keydown", dismiss, true);
      originalRemove();
    };
  }

  #closeMenu() {
    this.#menu?.remove();
    this.#menu = undefined;
  }
}
