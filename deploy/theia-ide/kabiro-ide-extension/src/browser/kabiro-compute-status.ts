import {
  type FrontendApplicationContribution,
  QuickInputService,
  type QuickPickItem,
  type QuickPickSeparator,
} from "@theia/core/lib/browser";
import { StatusBar, StatusBarAlignment } from "@theia/core/lib/browser/status-bar/status-bar";
import { inject, injectable } from "@theia/core/shared/inversify";
import {
  computeLifecycleAction,
  type KabiroRuntimeState,
  kabiroProcessHub,
  kabiroRuntimeContext,
  openKabiroPreview,
  processLabel,
  type RuntimeProcess,
  readyRuntime,
} from "./kabiro-runtime-context";
import { KabiroRuntimeContribution } from "./kabiro-runtime-widget";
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

type ActionPick = QuickPickItem & { run: () => void };

@injectable()
export class KabiroComputeStatusContribution implements FrontendApplicationContribution {
  #subs: Array<{ dispose(): void }> = [];
  #state: KabiroRuntimeState | undefined;
  #processes: readonly RuntimeProcess[] = [];

  constructor(
    @inject(StatusBar) private readonly statusBar: StatusBar,
    @inject(QuickInputService) private readonly quickInput: QuickInputService,
    @inject(KabiroRuntimeContribution)
    private readonly consoleContribution: KabiroRuntimeContribution,
  ) {}

  onDidInitializeLayout(): void {
    this.#subs = [
      kabiroRuntimeContext.subscribe((state) => {
        this.#state = state;
        this.#renderStatusBar();
      }),
      kabiroWriteContext.subscribe(() => this.#renderStatusBar()),
      kabiroProcessHub.subscribe((processes) => {
        this.#processes = processes;
        this.#renderStatusBar();
      }),
    ];
  }

  onStop(): void {
    for (const sub of this.#subs) sub.dispose();
    this.#subs = [];
    void this.statusBar.removeElement(STATUS_BAR_ID);
  }

  #renderStatusBar() {
    const state = this.#state;
    if (!state) {
      void this.statusBar.removeElement(STATUS_BAR_ID);
      return;
    }
    const apps = this.#processes.filter((p) => p.name !== "setup");
    const running = apps.filter((p) => p.state === "running").length;
    const failed = apps.filter((p) => p.state === "failed").length;

    let text = "$(vm-running) Workspace";
    let tooltip = "Workspace compute controls";
    if (state.state === "ready") {
      if (failed > 0) {
        text = `$(warning) Workspace · ${failed} failed`;
        tooltip = "One or more workspace apps failed. Click to inspect logs or restart.";
      } else if (running > 0) {
        text = `$(vm-running) Workspace · ${running} ${running === 1 ? "app" : "apps"}`;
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
      onclick: () => void this.#openPicker(),
      accessibilityInformation: {
        label: `${text.replace(/\$\([^)]+\)/g, "").trim()}. ${tooltip}`,
      },
    });
  }

  async #openPicker() {
    const state = this.#state;
    if (!state) return;
    const runtime = readyRuntime(state);
    const canWrite = kabiroWriteContext.allows(state.workspaceID);
    const items: Array<ActionPick | QuickPickSeparator> = [];
    const pick = (icon: string, label: string, run: () => void, description?: string) =>
      items.push({ label: `$(${icon}) ${label}`, ...(description ? { description } : {}), run });

    if (runtime) {
      const openConsole = (after: () => void) => () =>
        void this.consoleContribution.openView({ activate: true, reveal: true }).then(after);
      const apps = this.#processes.filter((p) => p.name !== "setup");
      if (canWrite) {
        pick(
          "terminal",
          "New Linux terminal",
          openConsole(() => kabiroProcessHub.openTerminal()),
          "Open interactive bash shell",
        );
        if (apps[0])
          pick(
            "debug-restart",
            apps.length > 1 ? "Restart all apps" : `Restart ${processLabel(apps[0])}`,
            () => void kabiroProcessHub.restartAllApps(),
          );
        pick(
          "debug-pause",
          "Pause workspace",
          () => void kabiroRuntimeContext.pause(),
          "Retains files & memory; stops active compute",
        );
      }
      if (apps.length > 0) {
        items.push({ type: "separator", label: "Services" });
        for (const p of apps) {
          pick(
            p.state === "failed" ? "error" : "output",
            `${processLabel(p)} · logs`,
            openConsole(() => kabiroProcessHub.focusService(p.name)),
            p.state === "running" ? "Running" : p.state,
          );
          if (p.state === "running")
            pick(
              "link-external",
              `Open ${processLabel(p)} preview`,
              () => void openKabiroPreview(runtime, p.name, processLabel(p)),
            );
        }
      }
    } else {
      const action = computeLifecycleAction(state, canWrite);
      if (!action.disabled) pick(action.icon, action.label, action.run);
    }

    if (items.length === 0) return;
    const chosen = await this.quickInput.showQuickPick(items, {
      placeholder: "Workspace compute controls",
    });
    chosen?.run();
  }
}
