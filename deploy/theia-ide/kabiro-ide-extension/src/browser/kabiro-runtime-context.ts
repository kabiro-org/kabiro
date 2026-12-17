import { authorizedKabiroOrigin } from "./kabiro-parent-context";

export type KabiroWriterState = "human" | "agent" | "unavailable";

interface KabiroWriterStatus {
  readonly state: KabiroWriterState;
  readonly canWrite: boolean;
}

/** Display label for workspace editing status. Never grants authority or replaces canWrite. */
export function kabiroWriterLabel(value: KabiroWriterStatus): string {
  if (value.state === "unavailable") return "Workspace unavailable";
  if (value.state === "agent") return "Agent working · Observation mode";
  if (value.canWrite) return "You are editing";
  return "Read-only · Observation mode";
}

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
  readonly writerState?: KabiroWriterState;
  readonly canWrite?: boolean;
}

const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const PREPARING = new Set(["loading", "starting", "reconnecting"]);
export const UNAVAILABLE_RUNTIME_STATES = new Set(["failed", "stopped", "paused"]);
const PAUSE_UNCONFIRMED = "Pause status could not be confirmed. Click Refresh or Retry Pause.";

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
  v: KabiroRuntimeState | undefined,
): KabiroRuntimeReference | undefined =>
  v?.state === "ready" && v.attemptID
    ? { workspaceID: v.workspaceID, attemptID: v.attemptID }
    : undefined;

function boundedFailure(failure: string, limit = 240) {
  const text = failure.replace(/\s+/g, " ").trim();
  if (text.length <= limit) return text;
  const cut = text.slice(0, limit);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(" "), limit - 40))}…`;
}

export function runtimePreparationCopy(v: KabiroRuntimeState | undefined) {
  if (!v) return "Select a Workspace to use its environment.";
  if (v.failure) return boundedFailure(v.failure);
  if (PREPARING.has(v.state)) return "Starting environment… Your open files stay intact.";
  if (v.state === "paused")
    return "Environment paused. Resume to use terminals or previews — you can still browse files.";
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
    clearTimeout(timer);
    timer = undefined;
  };
  return {
    get pending() {
      return timer !== undefined;
    },
    cancel,
    reset: () => {
      cancel();
      attempts = 0;
    },
    schedule(cb: () => void) {
      if (options.maxAttempts !== undefined && attempts >= options.maxAttempts) return null;
      cancel();
      const delay = Math.min(options.baseMs * 2 ** Math.min(attempts++, 10), options.maxMs);
      timer = setTimeout(() => {
        timer = undefined;
        cb();
      }, delay);
      return delay;
    },
  };
}

const WRITER_STATES = new Set(["human", "agent", "unavailable"]);

function isValidRuntimeState(val: unknown, workspaceID: string): val is KabiroRuntimeState {
  if (!val || typeof val !== "object") return false;
  const v = val as Record<string, unknown>;
  return (
    v["workspaceID"] === workspaceID &&
    typeof v["state"] === "string" &&
    "attemptID" in v &&
    (v["attemptID"] === null ||
      (typeof v["attemptID"] === "string" && UUID.test(v["attemptID"]))) &&
    "failure" in v &&
    (v["failure"] === null || typeof v["failure"] === "string") &&
    (v["writerState"] === undefined ||
      (typeof v["writerState"] === "string" && WRITER_STATES.has(v["writerState"]))) &&
    (v["canWrite"] === undefined || typeof v["canWrite"] === "boolean")
  );
}

export class KabiroRuntimeContext {
  readonly #listeners = new Set<(state: KabiroRuntimeState | undefined) => void>();
  readonly #prepareTimer: ReturnType<typeof createReconnectTimer>;
  #value: KabiroRuntimeState | undefined;
  #selection = 0;
  #cancel: AbortController | undefined;
  #observing = false;
  #pausing = false;
  #writable = false;
  #lastActivity = -Infinity;
  #preparationFailure: string | undefined;

  constructor(
    private readonly href: () => string = () => window.location.href,
    private readonly fetcher: (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => Promise<Response> = (...a) => fetch(...a),
    prepareTimerOptions: { baseMs: number; maxMs: number; maxAttempts?: number } = {
      baseMs: 1_000,
      maxMs: 5_000,
      maxAttempts: 40,
    },
  ) {
    this.#prepareTimer = createReconnectTimer(prepareTimerOptions);
  }

  dispose() {
    this.#prepareTimer.reset();
    this.#cancel?.abort();
    this.#cancel = undefined;
    this.#listeners.clear();
  }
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
    const signal = this.#resetCancel();
    const selection = ++this.#selection;
    this.#writable = false;
    this.#lastActivity = -Infinity;
    this.#preparationFailure = undefined;
    if (!same || !this.#value || this.#value.state === "loading")
      this.#set({ workspaceID, attemptID: null, state: "loading", failure: null });
    void this.#fetch(workspaceID, selection, signal);
  }
  refresh(rt: KabiroRuntimeReference) {
    if (this.#value?.workspaceID === rt.workspaceID && this.#value.attemptID === rt.attemptID)
      void this.observe();
  }
  allowsWrite(workspaceID: string) {
    return this.#value?.workspaceID === workspaceID && this.#writable;
  }
  agentActiveFor(workspaceID: string) {
    return this.#value?.workspaceID === workspaceID && this.#value.writerState === "agent";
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
        { method: "POST", credentials: "same-origin", signal: this.#cancel?.signal ?? null },
      );
      if (res.status === 409 && this.#value?.workspaceID === cur.workspaceID) await this.observe();
    } catch {}
  }
  async observe() {
    const cur = this.#value;
    const signal = this.#cancel?.signal;
    if (!cur || !signal || signal.aborted || this.#observing) return;
    this.#observing = true;
    try {
      await this.#fetch(cur.workspaceID, this.#selection, signal);
    } finally {
      this.#observing = false;
    }
  }
  async prepare() {
    const cur = this.#value;
    if (
      !cur ||
      this.#pausing ||
      PREPARING.has(cur.state) ||
      cur.state === "ready" ||
      cur.state === "unavailable"
    )
      return;
    const selection = this.#selection;
    const signal = this.#resetCancel();
    this.#preparationFailure = undefined;
    this.#set({ ...cur, state: "starting", failure: null });
    await this.#fetch(cur.workspaceID, selection, signal, true);
  }
  async pause() {
    const cur = this.#value;
    if (
      !cur?.attemptID ||
      !this.#writable ||
      this.#pausing ||
      (cur.state !== "ready" && cur.state !== "failed")
    )
      return;
    const selection = this.#selection;
    const signal = this.#resetCancel();
    this.#preparationFailure = undefined;
    this.#pausing = true;
    try {
      const res = await this.fetcher(
        `${kabiroWorkspaceRuntimePath(cur.workspaceID, this.href())}/pause`,
        { method: "POST", credentials: "same-origin", signal },
      );
      const r = (await res.json().catch(() => null)) as { state?: unknown } | null;
      if (!res.ok || !r || typeof r !== "object" || typeof r.state !== "string")
        throw new Error(PAUSE_UNCONFIRMED);
      if (!signal.aborted && selection === this.#selection)
        await this.#fetch(cur.workspaceID, selection, signal);
    } catch {
      if (!signal.aborted && selection === this.#selection)
        this.#set({ ...cur, state: "failed", failure: PAUSE_UNCONFIRMED });
    } finally {
      if (selection === this.#selection) this.#pausing = false;
    }
  }
  #resetCancel() {
    this.#pausing = false;
    this.#prepareTimer.reset();
    this.#cancel?.abort();
    this.#cancel = new AbortController();
    return this.#cancel.signal;
  }
  #syncStandaloneRefresh(state: KabiroRuntimeState, selection: number, signal: AbortSignal) {
    if (
      typeof window !== "undefined" &&
      window.parent === window &&
      PREPARING.has(state.state) &&
      !state.failure
    )
      this.#prepareTimer.schedule(() => {
        if (!signal.aborted && selection === this.#selection) void this.observe();
      });
    else this.#prepareTimer.reset();
  }
  async #fetch(workspaceID: string, selection: number, signal: AbortSignal, prepare = false) {
    try {
      const res = await this.fetcher(
        `${kabiroWorkspaceRuntimePath(workspaceID, this.href())}${prepare ? "/ensure" : ""}`,
        {
          method: prepare ? "POST" : "GET",
          credentials: "same-origin",
          cache: "no-store",
          signal,
        },
      );
      const val: unknown = await res.json().catch(() => null);
      if (!res.ok) {
        const err = (val as { error?: unknown } | null)?.error;
        throw new Error(typeof err === "string" ? err : "Workspace compute is unavailable");
      }
      if (!isValidRuntimeState(val, workspaceID))
        throw new Error("Workspace compute context is invalid");
      if (signal.aborted || selection !== this.#selection) return;
      const keepFailure =
        Boolean(this.#preparationFailure) &&
        !val.failure &&
        ["stopped", "paused", "starting"].includes(val.state);
      if (!keepFailure) this.#preparationFailure = undefined;
      const next =
        keepFailure && this.#preparationFailure
          ? { ...val, state: "failed", failure: this.#preparationFailure }
          : val;
      this.#set(next);
      this.#syncStandaloneRefresh(next, selection, signal);
    } catch (cause) {
      if (signal.aborted || selection !== this.#selection) return;
      if (prepare)
        this.#preparationFailure =
          cause instanceof Error ? cause.message : "Workspace preparation is unconfirmed";
      this.#prepareTimer.reset();
      this.#set({
        workspaceID,
        attemptID: null,
        state: "failed",
        failure: cause instanceof Error ? cause.message : "Workspace compute is unavailable",
        writerState: "unavailable",
        canWrite: false,
      });
    }
  }
  #set(value: KabiroRuntimeState) {
    if (value.workspaceID !== this.#value?.workspaceID) this.#writable = false;
    if (typeof value.canWrite === "boolean") this.#writable = value.canWrite;
    if (
      this.#value?.workspaceID === value.workspaceID &&
      this.#value.attemptID === value.attemptID &&
      this.#value.state === value.state &&
      this.#value.failure === value.failure &&
      this.#value.writerState === value.writerState &&
      this.#value.canWrite === value.canWrite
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
  starting: "Starting workspace…",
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
  const pending = state.state === "starting" && !state.failure;
  const checking = state.state === "starting" && Boolean(state.failure);
  const label = checking
    ? "Check compute status"
    : (LIFECYCLE_LABELS[state.state] ?? "Start workspace");
  return {
    checking,
    pending,
    label,
    icon: checking ? "sync" : "play",
    disabled: pending || (label !== "Check compute status" && !canWrite),
    run: () => void (checking ? kabiroRuntimeContext.observe() : kabiroRuntimeContext.prepare()),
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
