import { authorizedKabiroOrigin } from "./kabiro-parent-context";

export interface KabiroRuntimeReference {
  readonly workspaceID: string;
  readonly attemptID: string;
}
export interface KabiroRuntimeState {
  readonly workspaceID: string;
  readonly attemptID: string | null;
  readonly kind?: string;
  readonly state: string;
  readonly failure: string | null;
}
const identity = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const preparingStates = new Set([
  "loading",
  "create-intended",
  "starting",
  "reconnecting",
  "pausing",
  "resuming",
  "stopping",
]);

export function kabiroWorkspaceRuntimePath(workspaceID: string, href = window.location.href) {
  if (!identity.test(workspaceID)) throw new Error("Workspace identity is invalid");
  return `${new URL("./", href).pathname}__kabiro/workspaces/${workspaceID}/runtime`;
}
export function kabiroRuntimePath(
  runtime: KabiroRuntimeReference,
  resource: string,
  href = window.location.href,
) {
  if (!identity.test(runtime.attemptID)) throw new Error("Runtime Attempt identity is invalid");
  return `${kabiroWorkspaceRuntimePath(runtime.workspaceID, href)}/${runtime.attemptID}/${resource}`;
}
export function kabiroProcessActionPath(
  runtime: KabiroRuntimeReference,
  process: string,
  action: "start" | "stop" | "restart",
  href = window.location.href,
) {
  return kabiroRuntimePath(runtime, `processes/${encodeURIComponent(process)}/${action}`, href);
}
export function kabiroTerminalPath(
  runtime: KabiroRuntimeReference,
  sessionID: string,
  href = window.location.href,
) {
  return kabiroRuntimePath(runtime, `terminal/${encodeURIComponent(sessionID)}`, href);
}
export function kabiroTerminalClosePath(
  runtime: KabiroRuntimeReference,
  sessionID: string,
  href = window.location.href,
) {
  return kabiroRuntimePath(runtime, `terminals/${encodeURIComponent(sessionID)}`, href);
}
export function readyRuntime(
  value: KabiroRuntimeState | undefined,
): KabiroRuntimeReference | undefined {
  return value?.state === "ready" && value.attemptID
    ? { workspaceID: value.workspaceID, attemptID: value.attemptID }
    : undefined;
}
// Native restore failures can carry whole log excerpts and host paths. Keep a readable bound.
function boundedFailure(failure: string, limit = 240) {
  const text = failure.replace(/\s+/g, " ").trim();
  if (text.length <= limit) return text;
  const cut = text.slice(0, limit);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(" "), limit - 40))}…`;
}

export function runtimeSettled(value: KabiroRuntimeState | undefined) {
  return (
    !value ||
    !preparingStates.has(value.state) ||
    (["pausing", "resuming"].includes(value.state) && Boolean(value.failure))
  );
}

export function runtimePreparationCopy(value: KabiroRuntimeState | undefined) {
  if (!value) return "Select a Workspace to use its environment.";
  if (value.state === "resuming" && value.failure)
    return "Could not confirm environment resume. Your files are safe — check status before retrying.";
  if (value.failure) return boundedFailure(value.failure);
  if (["loading", "create-intended", "starting", "reconnecting", "resuming"].includes(value.state))
    return "Starting environment… Your open files stay intact.";
  if (value.state === "pausing") return "Pausing environment for everyone… Your files are saved.";
  if (value.state === "paused")
    return "Environment paused. Resume to use terminals or previews — you can still browse files.";
  if (value.state === "stopping") return "Stopping environment… Your open files stay intact.";
  return "Environment stopped. Start it when you need a terminal or preview.";
}

export interface ReconnectTimer {
  schedule(callback: () => void): number | null;
  cancel(): void;
  reset(): void;
  readonly pending: boolean;
}

export function createReconnectTimer(options: {
  baseMs: number;
  maxMs: number;
  maxAttempts?: number;
}): ReconnectTimer {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let attempts = 0;
  const cancel = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };
  return {
    get pending() {
      return timer !== undefined;
    },
    cancel,
    reset() {
      cancel();
      attempts = 0;
    },
    schedule(callback: () => void) {
      if (options.maxAttempts !== undefined && attempts >= options.maxAttempts) return null;
      cancel();
      const delay = Math.min(options.baseMs * 2 ** Math.min(attempts, 10), options.maxMs);
      attempts += 1;
      timer = setTimeout(() => {
        timer = undefined;
        callback();
      }, delay);
      return delay;
    },
  };
}

const POLL_INITIAL_MS = 1_000;
const POLL_MAX_MS = 5_000;
const POLL_DEADLINE_MS = 300_000;
const PAUSE_UNCONFIRMED_MESSAGE =
  "Pause status could not be confirmed. Click Refresh or Retry Pause.";

export class KabiroRuntimeContext {
  readonly #listeners = new Set<(state: KabiroRuntimeState | undefined) => void>();
  #value: KabiroRuntimeState | undefined;
  #selection = 0;
  #cancel: AbortController | undefined;
  #observing = false;
  #writable = false;
  #lastActivity = -Infinity;
  #preparationFailure: string | undefined;
  #wakeWait: (() => void) | undefined;
  constructor(
    private readonly href: () => string = () => window.location.href,
    private readonly fetcher: (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => Promise<Response> = (...args) => fetch(...args),
  ) {}
  get value() {
    return this.#value;
  }
  subscribe(listener: (state: KabiroRuntimeState | undefined) => void) {
    this.#listeners.add(listener);
    listener(this.#value);
    return {
      dispose: () => {
        this.#listeners.delete(listener);
      },
    };
  }
  select(workspaceID: string) {
    const sameWorkspace = workspaceID === this.#value?.workspaceID;
    this.#cancel?.abort();
    this.#cancel = new AbortController();
    const selection = ++this.#selection;
    this.#writable = false;
    this.#lastActivity = -Infinity;
    this.#preparationFailure = undefined;
    if (!sameWorkspace || !this.#value || this.#value.state === "loading") {
      this.#set({ workspaceID, attemptID: null, state: "loading", failure: null });
    }
    void this.#read(workspaceID, selection, this.#cancel.signal);
  }
  refresh(runtime: KabiroRuntimeReference) {
    if (
      this.#value?.workspaceID === runtime.workspaceID &&
      this.#value.attemptID === runtime.attemptID
    )
      void this.observe();
  }
  setWritable(workspaceID: string, allowed: boolean) {
    if (workspaceID !== this.#value?.workspaceID) return;
    this.#writable = allowed;
    // Source selection and changes in editing authority never demand compute.
  }
  async use() {
    const current = this.#value;
    if (!current || !this.#writable) return;
    if (current.state !== "ready" || Date.now() - this.#lastActivity < 15_000) return;
    this.#lastActivity = Date.now();
    try {
      const response = await this.fetcher(
        `${kabiroWorkspaceRuntimePath(current.workspaceID, this.href())}/activity`,
        { method: "POST", credentials: "same-origin", signal: this.#cancel?.signal ?? null },
      );
      if (response.status === 409 && this.#value?.workspaceID === current.workspaceID) {
        await this.observe();
      }
    } catch {
      // A lost activity report does not authorize a second Start.
    }
  }
  async observe() {
    if (this.#wakeWait) {
      this.#wakeWait();
      return;
    }
    const current = this.#value;
    const signal = this.#cancel?.signal;
    if (!current || !signal || signal.aborted || this.#observing || !runtimeSettled(current))
      return;
    const selection = this.#selection;
    this.#observing = true;
    try {
      await this.#request(current.workspaceID, selection, signal);
      if (!runtimeSettled(this.#value)) await this.#read(current.workspaceID, selection, signal);
    } catch (cause) {
      this.#fail(current.workspaceID, selection, signal, cause);
    } finally {
      this.#observing = false;
    }
  }
  async prepare() {
    const current = this.#value;
    if (
      !current ||
      preparingStates.has(current.state) ||
      ["ready", "unavailable", "pause-uncertain"].includes(current.state)
    )
      return;
    const selection = this.#selection;
    this.#preparationFailure = undefined;
    this.#cancel?.abort();
    this.#cancel = new AbortController();
    const signal = this.#cancel.signal;
    this.#set({
      ...current,
      state: current.state === "paused" ? "resuming" : "starting",
      failure: null,
    });
    try {
      await this.#request(current.workspaceID, selection, signal, true);
      if (!signal.aborted && !runtimeSettled(this.#value))
        await this.#read(current.workspaceID, selection, signal);
    } catch (cause) {
      if (!signal.aborted && selection === this.#selection)
        this.#preparationFailure =
          cause instanceof Error ? cause.message : "Workspace preparation is unconfirmed";
      this.#fail(current.workspaceID, selection, signal, cause);
    }
  }
  async pause() {
    const current = this.#value;
    if (
      !current?.attemptID ||
      !this.#writable ||
      !["ready", "pause-uncertain"].includes(current.state)
    )
      return;
    const selection = this.#selection;
    this.#cancel?.abort();
    this.#cancel = new AbortController();
    const signal = this.#cancel.signal;
    this.#preparationFailure = undefined;
    this.#set({ ...current, state: "pausing", failure: null });
    try {
      const response = await this.fetcher(
        `${kabiroWorkspaceRuntimePath(current.workspaceID, this.href())}/pause`,
        {
          method: "POST",
          credentials: "same-origin",
          signal,
        },
      );
      const result: unknown = await response.json().catch(() => null);
      if (
        !response.ok ||
        typeof result !== "object" ||
        result === null ||
        !("state" in result) ||
        typeof result.state !== "string" ||
        result.state === "uncertain"
      )
        throw new Error(PAUSE_UNCONFIRMED_MESSAGE);
      if (signal.aborted || selection !== this.#selection) return;
      await this.#read(current.workspaceID, selection, signal);
    } catch {
      if (!signal.aborted && selection === this.#selection) {
        this.#set({
          ...current,
          state: "pause-uncertain",
          failure: PAUSE_UNCONFIRMED_MESSAGE,
        });
      }
    }
  }
  async #read(workspaceID: string, selection: number, signal: AbortSignal) {
    try {
      const deadline = Date.now() + POLL_DEADLINE_MS;
      let delayMS = POLL_INITIAL_MS;
      while (!signal.aborted && selection === this.#selection) {
        await this.#request(workspaceID, selection, signal);
        if (runtimeSettled(this.#value)) return;
        if (Date.now() > deadline)
          throw new Error(
            "Compute status is not yet confirmed. Reopen this Workspace to check its progress.",
          );
        await this.#wait(delayMS, signal);
        delayMS = Math.min(delayMS * 2, POLL_MAX_MS);
      }
    } catch (cause) {
      this.#fail(workspaceID, selection, signal, cause);
    }
  }
  #wait(ms: number, signal: AbortSignal) {
    return new Promise<void>((resolve, reject) => {
      if (signal.aborted) {
        reject(signal.reason);
        return;
      }
      const finish = (cb: () => void) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        if (this.#wakeWait === onWake) this.#wakeWait = undefined;
        cb();
      };
      const onAbort = () => finish(() => reject(signal.reason));
      const onWake = () => finish(resolve);
      const timer = setTimeout(onWake, ms);
      this.#wakeWait = onWake;
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }
  async #request(workspaceID: string, selection: number, signal: AbortSignal, prepare = false) {
    const response = await this.fetcher(
      `${kabiroWorkspaceRuntimePath(workspaceID, this.href())}${prepare ? "/ensure" : ""}`,
      {
        method: prepare ? "POST" : "GET",
        credentials: "same-origin",
        cache: "no-store",
        signal,
      },
    );
    const value: unknown = await response.json().catch(() => null);
    if (!response.ok)
      throw new Error(
        typeof value === "object" &&
          value !== null &&
          "error" in value &&
          typeof value.error === "string"
          ? value.error
          : "Workspace compute is unavailable",
      );
    if (
      typeof value !== "object" ||
      value === null ||
      !("workspaceID" in value) ||
      value.workspaceID !== workspaceID ||
      !("state" in value) ||
      typeof value.state !== "string" ||
      !("attemptID" in value) ||
      (value.attemptID !== null &&
        (typeof value.attemptID !== "string" || !identity.test(value.attemptID))) ||
      !("failure" in value) ||
      (value.failure !== null && typeof value.failure !== "string")
    )
      throw new Error("Workspace compute context is invalid");
    if (!signal.aborted && selection === this.#selection) {
      const observed = value as KabiroRuntimeState;
      // A capacity-wait or unconfirmed /ensure rejection can leave the persisted
      // attempt in "starting" with failure=null. Keep surfacing the rejection
      // until the attempt reaches ready, reports its own failure, or moves on.
      const keepPreparationFailure =
        Boolean(this.#preparationFailure) &&
        !observed.failure &&
        ["stopped", "paused", "create-intended", "starting", "resuming"].includes(observed.state);
      if (!keepPreparationFailure) this.#preparationFailure = undefined;
      this.#set(
        keepPreparationFailure && this.#preparationFailure
          ? { ...observed, state: "failed", failure: this.#preparationFailure }
          : observed,
      );
    }
  }
  #fail(workspaceID: string, selection: number, signal: AbortSignal, cause: unknown) {
    if (signal.aborted || selection !== this.#selection) return;
    if (this.#value?.state === "pause-uncertain") {
      this.#set({
        workspaceID,
        attemptID: this.#value.attemptID,
        state: "pause-uncertain",
        failure: PAUSE_UNCONFIRMED_MESSAGE,
      });
    } else
      this.#set({
        workspaceID,
        attemptID: null,
        state: "failed",
        failure: cause instanceof Error ? cause.message : "Workspace compute is unavailable",
      });
  }
  #set(value: KabiroRuntimeState) {
    if (
      this.#value?.workspaceID === value.workspaceID &&
      this.#value.attemptID === value.attemptID &&
      this.#value.state === value.state &&
      this.#value.failure === value.failure
    )
      return;
    this.#value = value;
    for (const listener of this.#listeners) listener(value);
  }
}
export const kabiroRuntimeContext = new KabiroRuntimeContext();

export async function openKabiroPreview(
  runtime: KabiroRuntimeReference,
  process: string,
  label: string,
) {
  if (window.parent === window) return;
  const origin = await authorizedKabiroOrigin(window.location.href, document.referrer);
  if (origin)
    window.parent.postMessage(
      { type: "kabiro:open-development-preview", ...runtime, process, label },
      origin,
    );
}
