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

const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const PREPARING = new Set([
  "loading",
  "create-intended",
  "starting",
  "reconnecting",
  "pausing",
  "resuming",
  "stopping",
]);
export const UNAVAILABLE_RUNTIME_STATES = new Set([
  "failed",
  "stopped",
  "paused",
  "pausing",
  "resuming",
  "pause-uncertain",
]);

export function kabiroWorkspaceRuntimePath(workspaceID: string, href = window.location.href) {
  if (!UUID.test(workspaceID)) throw new Error("Workspace identity is invalid");
  return `${new URL("./", href).pathname}__kabiro/workspaces/${workspaceID}/runtime`;
}
export function kabiroRuntimePath(
  rt: KabiroRuntimeReference,
  resource: string,
  href = window.location.href,
) {
  if (!UUID.test(rt.attemptID)) throw new Error("Runtime Attempt identity is invalid");
  return `${kabiroWorkspaceRuntimePath(rt.workspaceID, href)}/${rt.attemptID}/${resource}`;
}
export const kabiroProcessActionPath = (
  rt: KabiroRuntimeReference,
  process: string,
  action: "start" | "stop" | "restart",
  href = window.location.href,
) => kabiroRuntimePath(rt, `processes/${encodeURIComponent(process)}/${action}`, href);
export const kabiroTerminalPath = (
  rt: KabiroRuntimeReference,
  id: string,
  href = window.location.href,
) => kabiroRuntimePath(rt, `terminal/${encodeURIComponent(id)}`, href);
export const kabiroTerminalClosePath = (
  rt: KabiroRuntimeReference,
  id: string,
  href = window.location.href,
) => kabiroRuntimePath(rt, `terminals/${encodeURIComponent(id)}`, href);
export const readyRuntime = (
  value: KabiroRuntimeState | undefined,
): KabiroRuntimeReference | undefined =>
  value?.state === "ready" && value.attemptID
    ? { workspaceID: value.workspaceID, attemptID: value.attemptID }
    : undefined;

// Native restore failures can carry whole log excerpts and host paths. Keep a readable bound.
function boundedFailure(failure: string, limit = 240) {
  const text = failure.replace(/\s+/g, " ").trim();
  if (text.length <= limit) return text;
  const cut = text.slice(0, limit);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(" "), limit - 40))}…`;
}

const runtimeSettled = (v: KabiroRuntimeState | undefined) =>
  !v ||
  !PREPARING.has(v.state) ||
  ((v.state === "pausing" || v.state === "resuming") && Boolean(v.failure));

export function runtimePreparationCopy(v: KabiroRuntimeState | undefined) {
  if (!v) return "Select a Workspace to use its environment.";
  if (v.state === "resuming" && v.failure)
    return "Could not confirm environment resume. Your files are safe — check status before retrying.";
  if (v.failure) return boundedFailure(v.failure);
  if (["loading", "create-intended", "starting", "reconnecting", "resuming"].includes(v.state))
    return "Starting environment… Your open files stay intact.";
  if (v.state === "pausing") return "Pausing environment for everyone… Your files are saved.";
  if (v.state === "paused")
    return "Environment paused. Resume to use terminals or previews — you can still browse files.";
  if (v.state === "stopping") return "Stopping environment… Your open files stay intact.";
  return "Environment stopped. Start it when you need a terminal or preview.";
}

export function createReconnectTimer(options: {
  baseMs: number;
  maxMs: number;
  maxAttempts?: number;
}) {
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
const PAUSE_UNCONFIRMED = "Pause status could not be confirmed. Click Refresh or Retry Pause.";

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
    ) => Promise<Response> = (...a) => fetch(...a),
  ) {}

  get value() {
    return this.#value;
  }
  subscribe(listener: (state: KabiroRuntimeState | undefined) => void) {
    this.#listeners.add(listener);
    listener(this.#value);
    return { dispose: () => void this.#listeners.delete(listener) };
  }
  select(workspaceID: string) {
    const same = workspaceID === this.#value?.workspaceID;
    this.#cancel?.abort();
    this.#cancel = new AbortController();
    const selection = ++this.#selection;
    this.#writable = false;
    this.#lastActivity = -Infinity;
    this.#preparationFailure = undefined;
    if (!same || !this.#value || this.#value.state === "loading")
      this.#set({ workspaceID, attemptID: null, state: "loading", failure: null });
    void this.#read(workspaceID, selection, this.#cancel.signal);
  }
  refresh(rt: KabiroRuntimeReference) {
    if (this.#value?.workspaceID === rt.workspaceID && this.#value.attemptID === rt.attemptID)
      void this.observe();
  }
  setWritable(workspaceID: string, allowed: boolean) {
    if (workspaceID === this.#value?.workspaceID) this.#writable = allowed;
  }
  async use() {
    const cur = this.#value;
    if (
      !cur ||
      !this.#writable ||
      cur.state !== "ready" ||
      Date.now() - this.#lastActivity < 15_000
    )
      return;
    this.#lastActivity = Date.now();
    try {
      const res = await this.fetcher(
        `${kabiroWorkspaceRuntimePath(cur.workspaceID, this.href())}/activity`,
        {
          method: "POST",
          credentials: "same-origin",
          signal: this.#cancel?.signal ?? null,
        },
      );
      if (res.status === 409 && this.#value?.workspaceID === cur.workspaceID) await this.observe();
    } catch {}
  }
  async observe() {
    if (this.#wakeWait) return this.#wakeWait();
    const cur = this.#value;
    const signal = this.#cancel?.signal;
    if (!cur || !signal || signal.aborted || this.#observing || !runtimeSettled(cur)) return;
    const selection = this.#selection;
    this.#observing = true;
    try {
      await this.#request(cur.workspaceID, selection, signal);
      if (!runtimeSettled(this.#value)) await this.#read(cur.workspaceID, selection, signal);
    } catch (cause) {
      this.#fail(cur.workspaceID, selection, signal, cause);
    } finally {
      this.#observing = false;
    }
  }
  async prepare() {
    const cur = this.#value;
    if (
      !cur ||
      PREPARING.has(cur.state) ||
      ["ready", "unavailable", "pause-uncertain"].includes(cur.state)
    )
      return;
    const selection = this.#selection;
    this.#preparationFailure = undefined;
    this.#cancel?.abort();
    this.#cancel = new AbortController();
    const { signal } = this.#cancel;
    this.#set({ ...cur, state: cur.state === "paused" ? "resuming" : "starting", failure: null });
    try {
      await this.#request(cur.workspaceID, selection, signal, true);
      if (!signal.aborted && !runtimeSettled(this.#value))
        await this.#read(cur.workspaceID, selection, signal);
    } catch (cause) {
      if (!signal.aborted && selection === this.#selection)
        this.#preparationFailure =
          cause instanceof Error ? cause.message : "Workspace preparation is unconfirmed";
      this.#fail(cur.workspaceID, selection, signal, cause);
    }
  }
  async pause() {
    const cur = this.#value;
    if (!cur?.attemptID || !this.#writable || !["ready", "pause-uncertain"].includes(cur.state))
      return;
    const selection = this.#selection;
    this.#cancel?.abort();
    this.#cancel = new AbortController();
    const { signal } = this.#cancel;
    this.#preparationFailure = undefined;
    this.#set({ ...cur, state: "pausing", failure: null });
    try {
      const res = await this.fetcher(
        `${kabiroWorkspaceRuntimePath(cur.workspaceID, this.href())}/pause`,
        {
          method: "POST",
          credentials: "same-origin",
          signal,
        },
      );
      const result: unknown = await res.json().catch(() => null);
      if (
        !res.ok ||
        typeof result !== "object" ||
        result === null ||
        !("state" in result) ||
        typeof result.state !== "string" ||
        result.state === "uncertain"
      )
        throw new Error(PAUSE_UNCONFIRMED);
      if (!signal.aborted && selection === this.#selection)
        await this.#read(cur.workspaceID, selection, signal);
    } catch {
      if (!signal.aborted && selection === this.#selection)
        this.#set({ ...cur, state: "pause-uncertain", failure: PAUSE_UNCONFIRMED });
    }
  }
  async #read(workspaceID: string, selection: number, signal: AbortSignal) {
    try {
      const deadline = Date.now() + POLL_DEADLINE_MS;
      for (
        let delay = POLL_INITIAL_MS;
        !signal.aborted && selection === this.#selection;
        delay = Math.min(delay * 2, POLL_MAX_MS)
      ) {
        await this.#request(workspaceID, selection, signal);
        if (runtimeSettled(this.#value)) return;
        if (Date.now() > deadline)
          throw new Error(
            "Compute status is not yet confirmed. Reopen this Workspace to check its progress.",
          );
        await this.#wait(delay, signal);
      }
    } catch (cause) {
      this.#fail(workspaceID, selection, signal, cause);
    }
  }
  #wait(ms: number, signal: AbortSignal) {
    return new Promise<void>((resolve, reject) => {
      if (signal.aborted) return reject(signal.reason);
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
    const res = await this.fetcher(
      `${kabiroWorkspaceRuntimePath(workspaceID, this.href())}${prepare ? "/ensure" : ""}`,
      { method: prepare ? "POST" : "GET", credentials: "same-origin", cache: "no-store", signal },
    );
    const val: unknown = await res.json().catch(() => null);
    if (!res.ok)
      throw new Error(
        typeof val === "object" && val !== null && "error" in val && typeof val.error === "string"
          ? val.error
          : "Workspace compute is unavailable",
      );
    const v = val as Record<string, unknown> | null;
    if (
      !v ||
      typeof v !== "object" ||
      v["workspaceID"] !== workspaceID ||
      typeof v["state"] !== "string" ||
      !("attemptID" in v) ||
      (v["attemptID"] !== null &&
        (typeof v["attemptID"] !== "string" || !UUID.test(v["attemptID"]))) ||
      !("failure" in v) ||
      (v["failure"] !== null && typeof v["failure"] !== "string")
    )
      throw new Error("Workspace compute context is invalid");
    if (signal.aborted || selection !== this.#selection) return;
    const observed = val as KabiroRuntimeState;
    const keepFailure =
      Boolean(this.#preparationFailure) &&
      !observed.failure &&
      ["stopped", "paused", "create-intended", "starting", "resuming"].includes(observed.state);
    if (!keepFailure) this.#preparationFailure = undefined;
    this.#set(
      keepFailure && this.#preparationFailure
        ? { ...observed, state: "failed", failure: this.#preparationFailure }
        : observed,
    );
  }
  #fail(workspaceID: string, selection: number, signal: AbortSignal, cause: unknown) {
    if (signal.aborted || selection !== this.#selection) return;
    this.#set(
      this.#value?.state === "pause-uncertain"
        ? {
            workspaceID,
            attemptID: this.#value.attemptID,
            state: "pause-uncertain",
            failure: PAUSE_UNCONFIRMED,
          }
        : {
            workspaceID,
            attemptID: null,
            state: "failed",
            failure: cause instanceof Error ? cause.message : "Workspace compute is unavailable",
          },
    );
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
    for (const l of this.#listeners) l(value);
  }
}
export const kabiroRuntimeContext = new KabiroRuntimeContext();

export async function openKabiroPreview(
  rt: KabiroRuntimeReference,
  process: string,
  label: string,
) {
  if (window.parent === window) return;
  const origin = await authorizedKabiroOrigin(window.location.href, document.referrer);
  if (origin)
    window.parent.postMessage(
      { type: "kabiro:open-development-preview", ...rt, process, label },
      origin,
    );
}

export async function runKabiroProcessAction(
  rt: KabiroRuntimeReference,
  name: string,
  action: "start" | "stop" | "restart",
) {
  const res = await fetch(kabiroProcessActionPath(rt, name, action), {
    method: "POST",
    credentials: "same-origin",
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new Error(body?.error ?? `Process action returned ${res.status}`);
  }
}

export type RuntimeProcess = {
  readonly name: string;
  readonly label?: string;
  readonly state: "starting" | "running" | "stopping" | "stopped" | "failed";
  readonly output: string;
  readonly startedAt?: string;
  readonly exitCode?: number;
};

type ProcessHost = {
  focusService(name?: string): void;
  openOrCreateTerminal(): void;
  triggerProcessAction(name: string, action: "start" | "stop" | "restart"): Promise<void>;
};

const LIFECYCLE_LABELS: Partial<Record<KabiroRuntimeState["state"], string>> = {
  pausing: "Pausing workspace…",
  resuming: "Resuming workspace…",
  failed: "Retry workspace",
  paused: "Resume workspace",
};

export const processLabel = (p: Pick<RuntimeProcess, "name" | "label">) =>
  p.label ??
  (p.name === "setup"
    ? "Project setup"
    : p.name === "app"
      ? "Primary app"
      : p.name.replace(/^app-/, "").replaceAll("-", " "));

export function processStateLabel(p: RuntimeProcess) {
  if ((p.state === "failed" || p.state === "stopped") && p.exitCode !== undefined)
    return `${p.state === "failed" ? "Failed" : "Stopped"} · exit ${p.exitCode}`;
  if (p.state === "running" && p.startedAt) {
    const s = Math.max(0, Math.floor((Date.now() - Date.parse(p.startedAt)) / 1_000));
    const m = Math.floor(s / 60);
    return m > 0 ? `Running · ${m}m ${s % 60}s` : `Running · ${s}s`;
  }
  return (p.state[0]?.toUpperCase() ?? "") + p.state.slice(1);
}

export function buildServiceActions(
  p: RuntimeProcess,
  rt: KabiroRuntimeReference,
  canWrite: boolean,
  busy: boolean,
  runAction: (action: "start" | "stop" | "restart") => void,
) {
  const name = processLabel(p);
  const canStart = p.state === "stopped" || p.state === "failed";
  const life = canStart ? "Start" : "Stop";
  const tip = (a: string) =>
    canWrite ? `${a} ${name}` : "Observation mode. Request editing to control services.";
  return [
    {
      icon: "debug-restart",
      label: "Restart",
      menu: `Restart ${name}`,
      title: tip("Restart"),
      control: "process-restart",
      disabled: !canWrite || busy || p.state === "starting" || p.state === "stopping",
      run: () => runAction("restart"),
    },
    {
      icon: canStart ? "play" : "debug-stop",
      label: life,
      menu: `${life} ${name}`,
      title: tip(life),
      control: "process-lifecycle",
      disabled: !canWrite || busy || p.state === "stopping",
      busy,
      run: () => runAction(canStart ? "start" : "stop"),
    },
    {
      icon: "link-external",
      label: "Preview",
      menu: "Open in Preview",
      title: `Open ${name} in Preview`,
      control: "process-preview",
      disabled: p.state !== "running",
      run: () => void openKabiroPreview(rt, p.name, name),
    },
  ] as const;
}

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

class KabiroProcessHub {
  readonly #listeners = new Set<(processes: readonly RuntimeProcess[]) => void>();
  #processes: RuntimeProcess[] = [];
  #host: ProcessHost | undefined;
  get processes(): readonly RuntimeProcess[] {
    return this.#processes;
  }
  attach = (host: ProcessHost) => {
    this.#host = host;
  };
  detach = (host: ProcessHost) => {
    if (this.#host === host) this.#host = undefined;
  };
  publish(processes: RuntimeProcess[]) {
    this.#processes = processes;
    for (const l of this.#listeners) l(processes);
  }
  subscribe(listener: (processes: readonly RuntimeProcess[]) => void) {
    this.#listeners.add(listener);
    listener(this.#processes);
    return { dispose: () => this.#listeners.delete(listener) };
  }
  focusService = (name?: string) => this.#host?.focusService(name);
  openTerminal = () => this.#host?.openOrCreateTerminal();
  runAction = (name: string, action: "start" | "stop" | "restart") =>
    this.#host?.triggerProcessAction(name, action) ?? Promise.resolve();
  restartAllApps = () =>
    Promise.allSettled(
      this.#processes
        .filter((p) => p.name !== "setup")
        .map((p) => this.runAction(p.name, "restart")),
    ).then(() => {});
}

export const kabiroProcessHub = new KabiroProcessHub();
