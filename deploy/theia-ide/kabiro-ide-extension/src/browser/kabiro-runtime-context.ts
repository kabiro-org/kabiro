import { postParentMessage } from "./kabiro-parent-context";

export type KabiroWriterState = "human" | "agent" | "unavailable";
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
export type RuntimeProcess = {
  readonly name: string;
  readonly label?: string;
  readonly state: "starting" | "running" | "stopping" | "stopped" | "failed";
  readonly output: string;
  readonly startedAt?: string;
  readonly exitCode?: number;
};
export type RuntimeProcessPatch = {
  readonly name: string;
  readonly label?: string | null;
  readonly state?: RuntimeProcess["state"];
  readonly output?: string;
  readonly outputAppend?: string;
  readonly startedAt?: string | null;
  readonly exitCode?: number | null;
};
export type RuntimeProcessDelta = {
  readonly removed?: readonly string[];
  readonly updated?: readonly RuntimeProcessPatch[];
};

const MAX_PROCESS_OUTPUT_CHARS = 32 << 10;

export function applyProcessDelta(
  current: readonly RuntimeProcess[],
  delta: RuntimeProcessDelta,
): RuntimeProcess[] {
  const removed = new Set(delta.removed ?? []);
  const byName = new Map<string, RuntimeProcess>();
  const order: string[] = [];
  for (const proc of current) {
    if (removed.has(proc.name)) continue;
    byName.set(proc.name, { ...proc });
    order.push(proc.name);
  }
  for (const patch of delta.updated ?? []) {
    const existing = byName.get(patch.name);
    if (!existing) order.push(patch.name);
    const label = patch.label === null ? undefined : (patch.label ?? existing?.label);
    const startedAt =
      patch.startedAt === null ? undefined : (patch.startedAt ?? existing?.startedAt);
    const exitCode = patch.exitCode === null ? undefined : (patch.exitCode ?? existing?.exitCode);
    let output = existing?.output ?? "";
    if (patch.output !== undefined) {
      output = patch.output;
    } else if (patch.outputAppend) {
      const combined = `${output}${patch.outputAppend}`;
      if (combined.length > MAX_PROCESS_OUTPUT_CHARS) {
        const tail = combined.slice(-MAX_PROCESS_OUTPUT_CHARS);
        output = patch.name === "setup" ? tail.replace(/^[^\n]*\n?/, "") : tail;
      } else {
        output = combined;
      }
    }
    byName.set(patch.name, {
      name: patch.name,
      state: patch.state ?? existing?.state ?? "starting",
      output,
      ...(label !== undefined ? { label } : {}),
      ...(startedAt !== undefined ? { startedAt } : {}),
      ...(exitCode !== undefined ? { exitCode } : {}),
    });
  }
  return order
    .flatMap((name) => {
      const proc = byName.get(name);
      return proc ? [proc] : [];
    })
    .slice(0, 16);
}

const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const PREPARING = new Set(["loading", "starting", "reconnecting"]);
export const UNAVAILABLE_RUNTIME_STATES = new Set(["failed", "stopped", "paused"]);
const PAUSE_UNCONFIRMED = "Pause status could not be confirmed. Click Refresh or Retry Pause.";

export const kabiroWriterLabel = (v: {
  readonly state: KabiroWriterState;
  readonly canWrite: boolean;
}) =>
  v.state === "unavailable"
    ? "Workspace unavailable"
    : v.state === "agent"
      ? "Agent working · Observation mode"
      : v.canWrite
        ? "You are editing"
        : "Read-only · Observation mode";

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

export function runtimePreparationCopy(v: KabiroRuntimeState | undefined) {
  if (!v) return "Select a Workspace to use its environment.";
  if (v.failure) {
    const text = v.failure.replace(/\s+/g, " ").trim();
    if (text.length <= 240) return text;
    const cut = text.slice(0, 240);
    return `${cut.slice(0, Math.max(cut.lastIndexOf(" "), 200))}…`;
  }
  if (PREPARING.has(v.state)) return "Starting environment… Your open files stay intact.";
  return v.state === "paused"
    ? "Environment paused. Resume to use terminals or previews — you can still browse files."
    : "Environment stopped. Start it when you need a terminal or preview.";
}

export function createReconnectTimer(opts: {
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
    reset() {
      cancel();
      attempts = 0;
    },
    schedule(cb: () => void) {
      if (opts.maxAttempts !== undefined && attempts >= opts.maxAttempts) return null;
      cancel();
      const delay = Math.min(opts.baseMs * 2 ** Math.min(attempts++, 10), opts.maxMs);
      timer = setTimeout(() => {
        timer = undefined;
        cb();
      }, delay);
      return delay;
    },
  };
}

export class KabiroRuntimeContext {
  readonly #listeners = new Set<(state: KabiroRuntimeState | undefined) => void>();
  #value: KabiroRuntimeState | undefined;
  #selection = 0;
  #cancel: AbortController | undefined;
  #observing = false;
  #pausing = false;
  #lastActivity = -Infinity;
  #preparationFailure: string | undefined;

  constructor(
    private readonly href: () => string = () => window.location.href,
    private readonly fetcher: (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => Promise<Response> = (...a) => fetch(...a),
  ) {}

  dispose() {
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
  allowsWrite = (ws: string) => this.#value?.workspaceID === ws && this.#value.canWrite === true;
  agentActiveFor = (ws: string) =>
    this.#value?.workspaceID === ws && this.#value.writerState === "agent";

  async use() {
    const cur = this.#value;
    if (cur?.canWrite !== true || cur.state !== "ready" || Date.now() - this.#lastActivity < 15_000)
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
    const [cur, signal] = [this.#value, this.#cancel?.signal];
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
    const [selection, signal] = [this.#selection, this.#resetCancel()];
    this.#preparationFailure = undefined;
    this.#set({ ...cur, state: "starting", failure: null });
    await this.#fetch(cur.workspaceID, selection, signal, true);
  }
  async pause() {
    const cur = this.#value;
    if (
      !cur?.attemptID ||
      !cur.canWrite ||
      this.#pausing ||
      (cur.state !== "ready" && cur.state !== "failed")
    )
      return;
    const [selection, signal] = [this.#selection, this.#resetCancel()];
    this.#preparationFailure = undefined;
    this.#pausing = true;
    try {
      const res = await this.fetcher(
        `${kabiroWorkspaceRuntimePath(cur.workspaceID, this.href())}/pause`,
        {
          method: "POST",
          credentials: "same-origin",
          signal,
        },
      );
      if (!res.ok) throw new Error(PAUSE_UNCONFIRMED);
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
    this.#cancel?.abort();
    this.#cancel = new AbortController();
    return this.#cancel.signal;
  }
  async #fetch(workspaceID: string, selection: number, signal: AbortSignal, prepare = false) {
    try {
      const res = await this.fetcher(
        `${kabiroWorkspaceRuntimePath(workspaceID, this.href())}${prepare ? "/ensure" : ""}`,
        { method: prepare ? "POST" : "GET", credentials: "same-origin", cache: "no-store", signal },
      );
      const val = (await res.json().catch(() => null)) as
        | (KabiroRuntimeState & { error?: string })
        | null;
      if (!res.ok) throw new Error(val?.error ?? "Workspace compute is unavailable");
      if (!val || val.workspaceID !== workspaceID)
        throw new Error("Workspace compute context is invalid");
      if (signal.aborted || selection !== this.#selection) return;
      const keep =
        Boolean(this.#preparationFailure) &&
        !val.failure &&
        ["stopped", "paused", "starting"].includes(val.state);
      if (!keep) this.#preparationFailure = undefined;
      this.#set(
        keep && this.#preparationFailure
          ? { ...val, state: "failed", failure: this.#preparationFailure }
          : val,
      );
    } catch (cause) {
      if (signal.aborted || selection !== this.#selection) return;
      const failure = cause instanceof Error ? cause.message : "Workspace compute is unavailable";
      if (prepare) this.#preparationFailure = failure;
      this.#set({
        workspaceID,
        attemptID: null,
        state: "failed",
        failure,
        writerState: "unavailable",
        canWrite: false,
      });
    }
  }
  #set(value: KabiroRuntimeState) {
    const v = this.#value;
    if (
      v &&
      (["workspaceID", "attemptID", "state", "failure", "writerState", "canWrite"] as const).every(
        (k) => v[k] === value[k],
      )
    )
      return;
    this.#value = value;
    for (const l of this.#listeners) l(value);
  }
}
export const kabiroRuntimeContext = new KabiroRuntimeContext();

export const openKabiroPreview = (rt: KabiroRuntimeReference, process: string, label: string) =>
  postParentMessage({ type: "kabiro:open-development-preview", ...rt, process, label });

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

export const processLabel = (p: Pick<RuntimeProcess, "name" | "label">) =>
  p.label ??
  (p.name === "setup"
    ? "Project setup"
    : p.name === "app"
      ? "Primary app"
      : p.name.replace(/^app-/, "").replaceAll("-", " "));

export function processStateLabel(p: RuntimeProcess) {
  const label = (p.state[0]?.toUpperCase() ?? "") + p.state.slice(1);
  return (p.state === "failed" || p.state === "stopped") && p.exitCode !== undefined
    ? `${label} · exit ${p.exitCode}`
    : label;
}

export function computeLifecycleAction(state: KabiroRuntimeState, canWrite: boolean) {
  const pending = state.state === "starting" && !state.failure;
  const checking = state.state === "starting" && Boolean(state.failure);
  const label = checking
    ? "Check compute status"
    : state.state === "starting"
      ? "Starting workspace…"
      : state.state === "failed"
        ? "Retry workspace"
        : state.state === "paused"
          ? "Resume workspace"
          : "Start workspace";
  return {
    pending,
    label,
    disabled: pending || (!checking && !canWrite),
    run: () => void (checking ? kabiroRuntimeContext.observe() : kabiroRuntimeContext.prepare()),
  };
}
