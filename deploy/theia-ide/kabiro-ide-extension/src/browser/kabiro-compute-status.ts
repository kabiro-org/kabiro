import {
  type FrontendApplicationContribution,
  QuickInputService,
  type QuickPickItem,
  type QuickPickSeparator,
} from "@theia/core/lib/browser";
import { StatusBar, StatusBarAlignment } from "@theia/core/lib/browser/status-bar/status-bar";
import { inject, injectable } from "@theia/core/shared/inversify";
import { listenKabiroParentMessages } from "./kabiro-parent-context";
import {
  computeLifecycleAction,
  kabiroProcessHub,
  kabiroRuntimeContext,
  openKabiroPreview,
  processLabel,
  readyRuntime,
} from "./kabiro-runtime-context";
import { KabiroRuntimeContribution } from "./kabiro-runtime-widget";
import { kabiroWriteContext, kabiroWriterLabel } from "./kabiro-write-context";

const STATUS_BAR_ID = "kabiro-compute-corner";
const WRITER_STATUS_BAR_ID = "kabiro-writing";
const ACTIVITY_EVENTS = ["pointerdown", "wheel", "keydown"] as const;

const STATE_STATUS_COPY: Record<string, readonly [text: string, tooltip: string]> = {
  paused: [
    "$(debug-pause) Paused",
    "Workspace compute is paused. Files and edits are preserved. Click to resume.",
  ],
  starting: ["$(loading~spin) Starting…", "Preparing workspace compute…"],
  failed: ["$(error) Compute failed", "Workspace compute failed. Click to retry."],
  stopped: ["$(debug-stop) Stopped", "Workspace compute is stopped. Click to start."],
};

type ActionPick = QuickPickItem & { run: () => void };

@injectable()
export class KabiroComputeStatusContribution implements FrontendApplicationContribution {
  #subs: Array<{ dispose(): void }> = [];
  #lifecycle: AbortController | undefined;

  constructor(
    @inject(StatusBar) private readonly statusBar: StatusBar,
    @inject(QuickInputService) private readonly quickInput: QuickInputService,
    @inject(KabiroRuntimeContribution)
    private readonly consoleContribution: KabiroRuntimeContribution,
  ) {}

  onDidInitializeLayout(): void {
    this.#lifecycle?.abort();
    this.#lifecycle = new AbortController();
    const { signal } = this.#lifecycle;
    const onUse = (e: Event) => {
      if (e.isTrusted && !document.hidden) void kabiroRuntimeContext.use();
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") void kabiroRuntimeContext.observe();
    };
    for (const ev of ACTIVITY_EVENTS)
      document.addEventListener(ev, onUse, { passive: true, capture: true, signal });
    document.addEventListener("visibilitychange", onVisible, { signal });
    window.addEventListener("focus", onVisible, { signal });

    const render = () => this.#renderStatusBar();
    const stopParent = listenKabiroParentMessages(
      (data) => {
        const type = (data as { type?: unknown } | null)?.type;
        if (type === "kabiro:refresh-runtime") void kabiroRuntimeContext.observe();
      },
      { bufferEarly: true },
    );
    this.#subs = [
      kabiroRuntimeContext.subscribe(render),
      kabiroWriteContext.subscribe(render),
      kabiroProcessHub.subscribe(render),
      { dispose: stopParent },
    ];
  }

  onStop(): void {
    this.#lifecycle?.abort();
    this.#lifecycle = undefined;
    for (const sub of this.#subs) sub.dispose();
    this.#subs = [];
    void this.statusBar.removeElement(STATUS_BAR_ID);
    void this.statusBar.removeElement(WRITER_STATUS_BAR_ID);
  }

  #apps() {
    return kabiroProcessHub.processes.filter((p) => p.name !== "setup");
  }

  #renderStatusBar() {
    const state = kabiroRuntimeContext.value;
    if (!state) {
      void this.statusBar.removeElement(STATUS_BAR_ID);
      void this.statusBar.removeElement(WRITER_STATUS_BAR_ID);
      return;
    }
    if (state.writerState && typeof state.canWrite === "boolean") {
      const writerText = kabiroWriterLabel({ state: state.writerState, canWrite: state.canWrite });
      void this.statusBar.setElement(WRITER_STATUS_BAR_ID, {
        text: writerText,
        tooltip: writerText,
        alignment: StatusBarAlignment.LEFT,
        priority: 97,
      });
    } else {
      void this.statusBar.removeElement(WRITER_STATUS_BAR_ID);
    }
    const apps = this.#apps();
    const running = apps.filter((p) => p.state === "running").length;
    const failed = apps.filter((p) => p.state === "failed").length;

    let [text, tooltip]: readonly [string, string] = STATE_STATUS_COPY[state.state] ?? [
      "$(vm-running) Workspace",
      "Workspace compute controls",
    ];
    if (state.state === "ready") {
      if (failed > 0) {
        text = `$(warning) Workspace · ${failed} failed`;
        tooltip = "One or more workspace apps failed. Click to inspect logs or restart.";
      } else if (running > 0) {
        text = `$(vm-running) Workspace · ${running} ${running === 1 ? "app" : "apps"}`;
        tooltip = "Workspace is running. Click for compute and service controls.";
      }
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
    const state = kabiroRuntimeContext.value;
    if (!state) return;
    const runtime = readyRuntime(state);
    const canWrite = kabiroWriteContext.allows(state.workspaceID);
    const items: Array<ActionPick | QuickPickSeparator> = [];
    const pick = (icon: string, label: string, run: () => void, description?: string) =>
      items.push({ label: `$(${icon}) ${label}`, ...(description ? { description } : {}), run });

    if (runtime) {
      const openConsole = (after: () => void) => () =>
        void this.consoleContribution.openView({ activate: true, reveal: true }).then(after);
      const apps = this.#apps();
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
          const label = processLabel(p);
          pick(
            p.state === "failed" ? "error" : "output",
            `${label} · logs`,
            openConsole(() => kabiroProcessHub.focusService(p.name)),
            p.state === "running" ? "Running" : p.state,
          );
          if (p.state === "running")
            pick(
              "link-external",
              `Open ${label} preview`,
              () => void openKabiroPreview(runtime, p.name, label),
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
