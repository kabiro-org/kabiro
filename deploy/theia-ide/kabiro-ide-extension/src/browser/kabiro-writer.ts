import type { FrontendApplicationContribution } from "@theia/core/lib/browser/frontend-application-contribution";
import { StatusBar, StatusBarAlignment } from "@theia/core/lib/browser/status-bar/status-bar";
import { inject, injectable } from "@theia/core/shared/inversify";
import { listenKabiroParentMessages } from "./kabiro-parent-context";
import { kabiroRuntimeContext, kabiroWorkspaceRuntimePath } from "./kabiro-runtime-context";
import {
  type KabiroWriterState,
  kabiroWriteContext,
  kabiroWriterLabel,
} from "./kabiro-write-context";

const STATUS_BAR_ID = "kabiro-writing";

function observeKabiroRuntimeUse(target: Document, use: () => void | Promise<void>) {
  const listener = (event: Event) => {
    if (event.isTrusted && !target.hidden) void use();
  };
  // Lumino tabs stop propagation at their widget. Observe genuine use before
  // those handlers, without cancelling the widget's normal interaction.
  const options = { passive: true, capture: true };
  const events = ["pointerdown", "wheel", "keydown"] as const;
  for (const event of events) target.addEventListener(event, listener, options);
  return {
    dispose() {
      for (const event of events) target.removeEventListener(event, listener, options);
    },
  };
}

function parseWriterStatus(
  value: unknown,
): { state: KabiroWriterState; canWrite: boolean } | undefined {
  if (!value || typeof value !== "object") return undefined;
  if (!("canWrite" in value) || typeof value.canWrite !== "boolean") return undefined;
  if (
    !("state" in value) ||
    (value.state !== "human" && value.state !== "agent" && value.state !== "unavailable")
  )
    return undefined;
  return { state: value.state, canWrite: value.canWrite };
}

function isRefreshMessage(value: unknown): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    "type" in value &&
    (value.type === "kabiro:refresh-writer" || value.type === "kabiro:refresh-runtime")
  );
}

// Read-only status bar contribution reflecting workspace editing availability.
@injectable()
export class KabiroWriterContribution implements FrontendApplicationContribution {
  #workspaceID: string | undefined;
  #runtimeState: string | undefined;
  #busy = false;
  #subscription: { dispose(): void } | undefined;
  #runtimeUse: { dispose(): void } | undefined;
  #unbindParentMessages: (() => void) | undefined;
  #readCancellation = new AbortController();

  readonly #refreshVisible = () => {
    if (document.visibilityState === "visible" && this.#workspaceID) {
      void this.#read();
      void kabiroRuntimeContext.observe();
    }
  };

  constructor(@inject(StatusBar) private readonly statusBar: StatusBar) {}

  onDidInitializeLayout() {
    this.#runtimeUse = observeKabiroRuntimeUse(document, () => kabiroRuntimeContext.use());
    document.addEventListener("visibilitychange", this.#refreshVisible);
    window.addEventListener("focus", this.#refreshVisible);
    this.#bindParentMessages();
    this.#subscription = kabiroRuntimeContext.subscribe((state) => {
      const sameWorkspace = state?.workspaceID === this.#workspaceID;
      const nextState = state?.state;
      if (sameWorkspace) {
        if (nextState !== this.#runtimeState) {
          this.#runtimeState = nextState;
          if (this.#workspaceID) void this.#read();
        }
        return;
      }
      this.#workspaceID = state?.workspaceID;
      this.#runtimeState = nextState;
      this.#readCancellation.abort();
      this.#readCancellation = new AbortController();
      kabiroWriteContext.select(this.#workspaceID);
      void this.statusBar.removeElement(STATUS_BAR_ID);
      void this.#read();
      if (this.#workspaceID) void kabiroRuntimeContext.observe();
    });
  }

  #bindParentMessages() {
    this.#unbindParentMessages = listenKabiroParentMessages(
      (data) => {
        if (isRefreshMessage(data) && this.#workspaceID) {
          void this.#read();
          void kabiroRuntimeContext.observe();
        }
      },
      { bufferEarly: true },
    );
  }

  async #read() {
    const workspaceID = this.#workspaceID;
    if (!workspaceID || this.#busy) return;
    const cancellation = this.#readCancellation;
    this.#busy = true;
    try {
      const endpoint = kabiroWorkspaceRuntimePath(workspaceID).replace(/\/runtime$/, "/writer");
      const response = await fetch(endpoint, {
        method: "GET",
        credentials: "same-origin",
        cache: "no-store",
        signal: AbortSignal.any([cancellation.signal, AbortSignal.timeout(8_000)]),
      });
      const value: unknown = await response.json();
      if (this.#workspaceID !== workspaceID || cancellation.signal.aborted) return;
      if (!response.ok) {
        const message =
          value && typeof value === "object" && "error" in value && typeof value.error === "string"
            ? value.error
            : "Editing status is unavailable.";
        throw new Error(message);
      }
      const status = parseWriterStatus(value);
      if (!status) throw new Error("Editing status is unavailable.");
      kabiroWriteContext.confirm(workspaceID, status.canWrite, status.state === "agent");
      kabiroRuntimeContext.setWritable(workspaceID, status.canWrite);
      const label = kabiroWriterLabel(status);
      void this.statusBar.setElement(STATUS_BAR_ID, {
        text: label,
        tooltip: label,
        alignment: StatusBarAlignment.LEFT,
        priority: 97,
      });
    } catch (cause) {
      if (this.#workspaceID === workspaceID && !cancellation.signal.aborted) {
        kabiroWriteContext.confirm(workspaceID, false, false);
        kabiroRuntimeContext.setWritable(workspaceID, false);
        const tooltip = cause instanceof Error ? cause.message : "Editing status is unavailable.";
        void this.statusBar.setElement(STATUS_BAR_ID, {
          text: "Editing status unavailable",
          tooltip,
          alignment: StatusBarAlignment.LEFT,
          priority: 97,
        });
      }
    } finally {
      this.#busy = false;
    }
  }

  onStop() {
    this.#readCancellation.abort();
    document.removeEventListener("visibilitychange", this.#refreshVisible);
    window.removeEventListener("focus", this.#refreshVisible);
    this.#unbindParentMessages?.();
    this.#runtimeUse?.dispose();
    this.#subscription?.dispose();
    void this.statusBar.removeElement(STATUS_BAR_ID);
  }
}
