import type { FrontendApplicationContribution } from "@theia/core/lib/browser/frontend-application-contribution";
import { StatusBar, StatusBarAlignment } from "@theia/core/lib/browser/status-bar/status-bar";
import { inject, injectable } from "@theia/core/shared/inversify";
import { authorizedKabiroOrigin } from "./kabiro-parent-context";
import { kabiroRuntimeContext, kabiroWorkspaceRuntimePath } from "./kabiro-runtime-context";
import { observeKabiroRuntimeUse } from "./kabiro-runtime-use";
import { kabiroWriteContext } from "./kabiro-write-context";
import { type KabiroWriterState, kabiroWriterLabel } from "./kabiro-writer-label";

const STATUS_BAR_ID = "kabiro-writing";
const POLL_INTERVAL_MS = 60_000;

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

function isRefreshWriterMessage(value: unknown): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    "type" in value &&
    value.type === "kabiro:refresh-writer"
  );
}

// Read-only status bar contribution reflecting workspace editing availability.
@injectable()
export class KabiroWriterContribution implements FrontendApplicationContribution {
  #workspaceID: string | undefined;
  #busy = false;
  #timer: ReturnType<typeof setInterval> | undefined;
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
      if (state?.workspaceID === this.#workspaceID) return;
      this.#workspaceID = state?.workspaceID;
      this.#readCancellation.abort();
      this.#readCancellation = new AbortController();
      kabiroWriteContext.select(this.#workspaceID);
      void this.statusBar.removeElement(STATUS_BAR_ID);
      void this.#read();
      if (this.#workspaceID) void kabiroRuntimeContext.observe();
    });
    this.#timer = setInterval(() => {
      if (document.visibilityState === "visible" && this.#workspaceID) {
        void this.#read();
      }
    }, POLL_INTERVAL_MS);
  }

  #bindParentMessages() {
    let kabiroOrigin: string | undefined;
    let pendingRefreshOrigin: string | undefined;
    let disposed = false;
    void authorizedKabiroOrigin(window.location.href, document.referrer)
      .then((origin) => {
        if (disposed) return;
        kabiroOrigin = origin;
        if (pendingRefreshOrigin && pendingRefreshOrigin === origin) {
          pendingRefreshOrigin = undefined;
          if (this.#workspaceID) void this.#read();
        }
      })
      .catch(() => {
        /* Standalone or unauthorized parent contexts fall back to focus/visibility/safety polling. */
      });
    const onMessage = (event: MessageEvent<unknown>) => {
      if (window.parent === window || event.source !== window.parent) return;
      if (!isRefreshWriterMessage(event.data)) return;
      if (!kabiroOrigin) {
        pendingRefreshOrigin = event.origin;
        return;
      }
      if (event.origin !== kabiroOrigin) return;
      if (this.#workspaceID) void this.#read();
    };
    window.addEventListener("message", onMessage);
    this.#unbindParentMessages = () => {
      disposed = true;
      window.removeEventListener("message", onMessage);
    };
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
    if (this.#timer) clearInterval(this.#timer);
    void this.statusBar.removeElement(STATUS_BAR_ID);
  }
}
