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
const ACTIVITY_EVENTS = ["pointerdown", "wheel", "keydown"] as const;
const WRITER_STATES = new Set<KabiroWriterState>(["human", "agent", "unavailable"]);

function parseWriterStatus(
  value: unknown,
): { state: KabiroWriterState; canWrite: boolean } | undefined {
  const v = value as Record<string, unknown> | null;
  return v &&
    typeof v === "object" &&
    typeof v["canWrite"] === "boolean" &&
    typeof v["state"] === "string" &&
    WRITER_STATES.has(v["state"] as KabiroWriterState)
    ? { state: v["state"] as KabiroWriterState, canWrite: v["canWrite"] }
    : undefined;
}

/** Read-only status bar contribution reflecting workspace editing availability. */
@injectable()
export class KabiroWriterContribution implements FrontendApplicationContribution {
  #workspaceID: string | undefined;
  #runtimeState: string | undefined;
  #busy = false;
  #cleanups: Array<() => void> = [];
  #abort = new AbortController();

  readonly #refresh = () => {
    if (!this.#workspaceID) return;
    void this.#read();
    void kabiroRuntimeContext.observe();
  };
  readonly #refreshVisible = () => {
    if (document.visibilityState === "visible") this.#refresh();
  };

  constructor(@inject(StatusBar) private readonly statusBar: StatusBar) {}

  onDidInitializeLayout() {
    const opts = { passive: true, capture: true };
    const onUse = (e: Event) => {
      if (e.isTrusted && !document.hidden) void kabiroRuntimeContext.use();
    };
    for (const ev of ACTIVITY_EVENTS) document.addEventListener(ev, onUse, opts);
    document.addEventListener("visibilitychange", this.#refreshVisible);
    window.addEventListener("focus", this.#refreshVisible);

    const unbindParent = listenKabiroParentMessages(
      (data) => {
        const type = (data as { type?: unknown } | null)?.type;
        if (type === "kabiro:refresh-writer" || type === "kabiro:refresh-runtime") this.#refresh();
      },
      { bufferEarly: true },
    );
    const sub = kabiroRuntimeContext.subscribe((state) => {
      if (state?.workspaceID === this.#workspaceID) {
        if (state?.state !== this.#runtimeState) {
          this.#runtimeState = state?.state;
          if (this.#workspaceID) void this.#read();
        }
        return;
      }
      this.#workspaceID = state?.workspaceID;
      this.#runtimeState = state?.state;
      this.#abort.abort();
      this.#abort = new AbortController();
      kabiroWriteContext.select(this.#workspaceID);
      void this.statusBar.removeElement(STATUS_BAR_ID);
      void this.#read();
    });

    this.#cleanups = [
      () => {
        for (const ev of ACTIVITY_EVENTS) document.removeEventListener(ev, onUse, opts);
      },
      () => document.removeEventListener("visibilitychange", this.#refreshVisible),
      () => window.removeEventListener("focus", this.#refreshVisible),
      unbindParent,
      () => sub.dispose(),
    ];
  }

  #publish(workspaceID: string, canWrite: boolean, agent: boolean, text: string, tooltip = text) {
    kabiroWriteContext.confirm(workspaceID, canWrite, agent);
    kabiroRuntimeContext.setWritable(workspaceID, canWrite);
    void this.statusBar.setElement(STATUS_BAR_ID, {
      text,
      tooltip,
      alignment: StatusBarAlignment.LEFT,
      priority: 97,
    });
  }

  async #read() {
    const ws = this.#workspaceID;
    if (!ws || this.#busy) return;
    const { signal } = this.#abort;
    this.#busy = true;
    try {
      const res = await fetch(kabiroWorkspaceRuntimePath(ws).replace(/\/runtime$/, "/writer"), {
        method: "GET",
        credentials: "same-origin",
        cache: "no-store",
        signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]),
      });
      const val: unknown = await res.json();
      if (this.#workspaceID !== ws || signal.aborted) return;
      if (!res.ok) {
        const err = (val as { error?: unknown } | null)?.error;
        throw new Error(typeof err === "string" ? err : "Editing status is unavailable.");
      }
      const status = parseWriterStatus(val);
      if (!status) throw new Error("Editing status is unavailable.");
      this.#publish(ws, status.canWrite, status.state === "agent", kabiroWriterLabel(status));
    } catch (cause) {
      if (this.#workspaceID === ws && !signal.aborted) {
        this.#publish(
          ws,
          false,
          false,
          "Editing status unavailable",
          cause instanceof Error ? cause.message : "Editing status is unavailable.",
        );
      }
    } finally {
      this.#busy = false;
    }
  }

  onStop() {
    this.#abort.abort();
    for (const fn of this.#cleanups) fn();
    this.#cleanups = [];
    void this.statusBar.removeElement(STATUS_BAR_ID);
  }
}
