import { existsSync } from "node:fs";
import type { ServerWebSocket } from "bun";
import { RuntimeParentOperationError } from "#domain/runtime";
import { reportFailure } from "../../platform/server/failure-log";
import { createManagedEventStream, waitAbortable } from "../../shared/event-stream";
import {
  appRuntimeHeaders,
  appRuntimeSocketContext,
  assertSafeChannelAndPath,
  filterRuntimeHeaders,
  isAppProcessName,
  postActorOperation,
  requestActorHTTP,
  resolveRouterEndpoint,
  scopeAppCookies,
  validateLocalListenURL,
} from "./app-headers";
import { SUBSTRATE_CONTROL_DEFAULTS } from "./substrate-control";

export { appRuntimeSocketContext, RuntimeParentOperationError, scopeAppCookies };

export type RuntimeSessionOwner = {
  readonly userID: string;
  readonly projectID: string;
  readonly sessionID?: string;
  readonly expiresAtMs?: number;
};

export type RuntimeSocketData = {
  attemptID: string;
  channel: string;
  path: string;
  headers?: Record<string, string>;
  protocol?: string;
  accessToken?: string;
  owner?: RuntimeSessionOwner;
};
type RuntimeProcessSnapshot = {
  name: string;
  label?: string;
  state: string;
  startedAt?: string;
  exitCode?: number;
  output: string;
};
export type RuntimeProcessEvent =
  | { type: "snapshot"; processes: RuntimeProcessSnapshot[] }
  | {
      type: "process-state";
      process: string;
      label?: string;
      state: string;
      startedAt?: string;
      exitCode?: number;
    }
  | { type: "process-output"; process: string; chunk: string };
export type ParentOperationResult = { commitSHA?: string; remoteSHA?: string; data?: string };
export type ActorRouteConfig = { routerURL: string; caFile: string; credentialFile: string };

type ConnectorMessage = {
  availableLanguages?: string[];
  languageServerExtensions?: Record<string, string[]>;
  type?: string;
  phase?: string;
  process?: string;
  processLabel?: string;
  processState?: string;
  startedAt?: string;
  exitCode?: number;
  terminalCount?: number;
  channels?: Array<{ name?: string; kind?: string; target?: string }>;
  data?: string;
  error?: string;
};
type WorkspaceRuntimeRecord = {
  availableLanguages?: string[] | undefined;
  languageServerExtensions?: Record<string, string[]>;
  connected: boolean;
  sourceReady: boolean;
  channelsReady: boolean;
  authority?: {
    token: string;
    actorUID: string;
    atespace?: string;
    actorName?: string;
  };
  listenURL?: string;
  sseAbort?: AbortController;
  sseWake?: (() => void) | undefined;
  processes: Map<string, RuntimeProcessSnapshot>;
  appChannels: Set<string>;
  adHocPorts: readonly number[];
  activity?: {
    lastUse: number;
    lastTimerReset?: number;
    terminalsIdle: boolean;
    terminalObservedAt: number;
  };
  idleTimer?: Timer;
  awakeHTTP: number;
  updateWaiters: Set<() => void>;
};
type WS = ServerWebSocket<RuntimeSocketData>;
type SocketEntry = {
  upstream: WebSocket | null;
  closed: boolean;
  workspaceID: string;
  accessToken?: string | undefined;
  owner?: RuntimeSessionOwner | undefined;
  cancelExpiry?: (() => void) | undefined;
  pending: Array<string | Uint8Array<ArrayBuffer>>;
  pendingBytes: number;
};
type RuntimeConnectivityEvent = "connected" | "ready" | "source-ready" | "disconnected";

const VALID_STATES = new Set(["starting", "running", "stopping", "stopped", "failed"]);
const [MAX_PENDING_WS_FRAMES, MAX_PENDING_WS_BYTES, MAX_SSE_BUFFER_BYTES] = [64, 1 << 20, 2 << 20];
const MAX_TIMER_DELAY_MS = 2_147_483_647;
function scheduleDeadline(
  expiresAtMs: number | undefined,
  now: () => number,
  onExpire: () => void,
): () => void {
  if (expiresAtMs === undefined || !Number.isFinite(expiresAtMs)) return () => {};
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cancelled = false;
  const arm = () => {
    if (cancelled) return;
    const remaining = expiresAtMs - now();
    if (remaining <= 0) {
      onExpire();
      return;
    }
    timer = setTimeout(arm, Math.min(remaining, MAX_TIMER_DELAY_MS));
    timer.unref?.();
  };
  arm();
  return () => {
    cancelled = true;
    clearTimeout(timer);
  };
}
const isBoundedInt = (v: unknown, max: number): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v <= max;
const isInteractiveChannel = (ch: string) => ch === "terminal" || ch === "ssh";
const closeSocket = (socket: WS, code: number, reason?: string) => {
  try {
    socket.close(code, reason || undefined);
  } catch {}
};
const safeCloseCode = (c: number) =>
  c === 1000 || (c >= 3000 && c <= 4999) || (c >= 1001 && c <= 1003) || (c >= 1007 && c <= 1011)
    ? c
    : 1011;
const trimProcessOutput = (text: string) => {
  const buf = Buffer.from(text, "utf8");
  return buf.byteLength <= 32 << 10
    ? text
    : buf.subarray(buf.byteLength - (32 << 10)).toString("utf8");
};
const defaultRouterConfig = (): ActorRouteConfig | undefined => {
  const { routerURL, caFile, routerCredentialFile: credentialFile } = SUBSTRATE_CONTROL_DEFAULTS;
  return routerURL && caFile && credentialFile ? { routerURL, caFile, credentialFile } : undefined;
};

export class RuntimeHub {
  readonly #runtimes = new Map<string, WorkspaceRuntimeRecord>();
  readonly #processListeners = new Map<
    string,
    Set<{ send: (ev: RuntimeProcessEvent) => void; close: () => void; owner: RuntimeSessionOwner }>
  >();
  readonly #connListeners = new Set<(id: string, ev: RuntimeConnectivityEvent) => void>();
  readonly #channelListeners = new Set<(id: string) => void>();
  readonly #sockets = new Map<WS, SocketEntry>();
  readonly #running = new Set<Promise<void>>();
  #closed = false;
  #closing: Promise<void> | undefined;
  readonly #onStatus: (id: string, phase: string, error?: string) => Promise<void>;
  readonly #now: () => number;
  #routerConfig: ActorRouteConfig | undefined;
  #assigner:
    | ((workspaceID: string, signal?: AbortSignal) => Promise<Record<string, unknown> | null>)
    | undefined;
  #idleWatcher:
    | { idleMS: number; quietMS: number; onIdle: (id: string) => Promise<boolean> }
    | undefined;

  constructor(
    onStatus: (id: string, phase: string, error?: string) => Promise<void>,
    now = Date.now,
    routerConfig?: ActorRouteConfig,
  ) {
    this.#onStatus = onStatus;
    this.#now = now;
    this.#routerConfig = routerConfig ?? defaultRouterConfig();
  }

  configureRouter(config: ActorRouteConfig) {
    this.#routerConfig = config;
  }

  configureAssigner(
    assigner: (
      workspaceID: string,
      signal?: AbortSignal,
    ) => Promise<Record<string, unknown> | null>,
  ) {
    this.#assigner = assigner;
  }

  #runtime(id: string): WorkspaceRuntimeRecord {
    let r = this.#runtimes.get(id);
    if (!r) {
      r = {
        connected: false,
        sourceReady: false,
        channelsReady: false,
        processes: new Map(),
        appChannels: new Set(),
        adHocPorts: [],
        awakeHTTP: 0,
        updateWaiters: new Set(),
      };
      this.#runtimes.set(id, r);
    }
    return r;
  }

  #gcRuntime(id: string) {
    const r = this.#runtimes.get(id);
    if (
      r &&
      !r.authority &&
      !r.connected &&
      !r.sseAbort &&
      !r.idleTimer &&
      r.updateWaiters.size === 0 &&
      (this.#processListeners.get(id)?.size ?? 0) === 0
    )
      this.#runtimes.delete(id);
  }

  #localLoopbackAllowed() {
    return Boolean(
      !existsSync(SUBSTRATE_CONTROL_DEFAULTS.routerCredentialFile) &&
        (process.env["KABIRO_ALLOW_LOOPBACK_ACTORS"] === "1" || process.env["NODE_ENV"] === "test"),
    );
  }

  async #endpoint(id: string) {
    const r = this.#runtimes.get(id);
    const auth = r?.authority;
    if (!r || !auth) throw new Error("Runtime is not connected");
    const headers: Record<string, string> = {
      Authorization: `Bearer ${auth.token}`,
      "X-Kabiro-Attempt-ID": id,
    };
    if (r.listenURL && (!auth.atespace || this.#localLoopbackAllowed()))
      return { baseURL: r.listenURL, headers, tls: undefined };
    if (auth.atespace && auth.actorName) {
      const cfg = this.#routerConfig;
      if (!cfg) throw new Error("Runtime Actor router is unavailable");
      const { baseURL, tls, targetActor } = await resolveRouterEndpoint(cfg, {
        atespace: auth.atespace,
        actorName: auth.actorName,
      });
      headers["ate-target-actor"] = targetActor;
      return { baseURL, headers, tls };
    }
    throw new Error("Runtime Actor route is unavailable");
  }

  #notifyUpdate(id: string) {
    const waiters = this.#runtimes.get(id)?.updateWaiters;
    if (!waiters?.size) return;
    for (const wake of waiters) wake();
    waiters.clear();
  }

  #emitConnectivity(id: string, ev: RuntimeConnectivityEvent) {
    for (const l of this.#connListeners) l(id, ev);
  }

  #emitProcess(id: string, ev: RuntimeProcessEvent) {
    for (const l of this.#processListeners.get(id) ?? []) l.send(ev);
  }

  #touch(id: string, throttleMS = 0) {
    const r = this.#runtimes.get(id);
    if (!r) return;
    const now = this.#now();
    r.activity ??= { lastUse: now, terminalsIdle: false, terminalObservedAt: 0 };
    r.activity.lastUse = now;
    if (throttleMS === 0 || !r.idleTimer || now - (r.activity.lastTimerReset ?? 0) >= throttleMS) {
      r.activity.lastTimerReset = now;
      this.#scheduleIdleCheck(id);
    }
  }

  #scheduleIdleCheck(id: string) {
    const r = this.#runtimes.get(id);
    if (!r) return;
    clearTimeout(r.idleTimer);
    delete r.idleTimer;
    const w = this.#idleWatcher;
    if (!w || !r.connected) return;
    const windowMS = this.attended(id) ? w.idleMS : Math.min(w.quietMS, w.idleMS);
    const delay = Math.max(5_000, windowMS - (this.#now() - (r.activity?.lastUse ?? this.#now())));
    r.idleTimer = setTimeout(() => {
      delete r.idleTimer;
      if (!this.connected(id)) return;
      if (!this.isIdle(id, w.idleMS, w.quietMS)) return this.#scheduleIdleCheck(id);
      const work = w
        .onIdle(id)
        .then((suspended) => {
          if (!suspended && this.connected(id)) this.#scheduleIdleCheck(id);
        })
        .catch((cause) => {
          reportFailure("Runtime idle suspension", { workspaceId: id })(cause);
          if (this.connected(id)) this.#scheduleIdleCheck(id);
        })
        .finally(() => this.#running.delete(work));
      this.#running.add(work);
    }, delay);
    r.idleTimer.unref?.();
  }

  allow(
    id: string,
    actorUID: string,
    route?: { token?: string; atespace?: string; actorName?: string; listenURL?: string },
  ) {
    if (this.#closed) return;
    const r = this.#runtime(id);
    const atespace = route?.atespace ?? r.authority?.atespace;
    const actorName = route?.actorName ?? r.authority?.actorName;
    r.authority = {
      token: route?.token ?? r.authority?.token ?? "",
      actorUID,
      ...(atespace ? { atespace } : {}),
      ...(actorName ? { actorName } : {}),
    };
    if ((!atespace || this.#localLoopbackAllowed()) && route?.listenURL) {
      const valid = validateLocalListenURL(route.listenURL);
      if (valid && valid !== r.listenURL) {
        r.listenURL = valid;
        if (r.sseAbort) {
          r.sseAbort.abort();
          delete r.sseAbort;
        }
      }
    }
  }

  connect(id: string) {
    if (this.#closed) return;
    const r = this.#runtimes.get(id);
    if (!r?.authority?.token || (!r.authority.atespace && !r.listenURL)) return;
    if (r.sseAbort) {
      r.sseWake?.();
      return;
    }
    r.activity ??= { lastUse: this.#now(), terminalsIdle: true, terminalObservedAt: this.#now() };
    this.#startEventStream(id, r);
  }

  #markDisconnected(id: string, r: WorkspaceRuntimeRecord) {
    if (!r.connected) return;
    r.connected = r.sourceReady = r.channelsReady = false;
    this.#updateChannels(id, r, { channels: [] });
    this.#notifyUpdate(id);
    this.#emitConnectivity(id, "disconnected");
  }

  async #pumpSSE(id: string, r: WorkspaceRuntimeRecord, body: ReadableStream<Uint8Array>) {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        if (buf.length > MAX_SSE_BUFFER_BYTES) throw new Error("SSE buffer limit exceeded");
        for (let idx = buf.indexOf("\n\n"); idx !== -1; idx = buf.indexOf("\n\n")) {
          for (const line of buf.slice(0, idx).split("\n")) {
            if (!line.startsWith("data: ")) continue;
            try {
              if (!this.#closed)
                this.#handleEvent(id, r, JSON.parse(line.slice(6)) as ConnectorMessage);
            } catch {}
          }
          buf = buf.slice(idx + 2);
        }
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
  }

  async #sleepReconnect(r: WorkspaceRuntimeRecord, abort: AbortController, backoffMS: number) {
    const sleepCtrl = new AbortController();
    r.sseWake = () => sleepCtrl.abort();
    try {
      await waitAbortable(AbortSignal.any([abort.signal, sleepCtrl.signal]), backoffMS);
    } finally {
      r.sseWake = undefined;
    }
    return sleepCtrl.signal.aborted;
  }

  async #assignActor(id: string, ep: Parameters<typeof requestActorHTTP>[0], signal: AbortSignal) {
    if (!this.#assigner) throw new Error("Runtime assigner is not configured");
    const payload = await this.#assigner(id, signal);
    if (!payload) throw new Error("Runtime assignment unavailable");
    const assignRes = await requestActorHTTP(ep, "/assign", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal,
    });
    await assignRes.body?.cancel().catch(() => {});
    if (!assignRes.ok && assignRes.status !== 409)
      throw new Error(`Runtime assign failed (${assignRes.status})`);
  }

  #startEventStream(id: string, r: WorkspaceRuntimeRecord) {
    if (this.#closed) return;
    r.sseAbort?.abort();
    const abort = new AbortController();
    r.sseAbort = abort;
    const isActive = () =>
      !this.#closed && !abort.signal.aborted && Boolean(r.authority) && r.sseAbort === abort;
    const work = (async () => {
      let backoffMS = 25;
      try {
        while (isActive()) {
          try {
            const ep = await this.#endpoint(id);
            let res = await requestActorHTTP(ep, "/events", { signal: abort.signal });
            if (res.status === 428) {
              await res.body?.cancel().catch(() => {});
              await this.#assignActor(id, ep, abort.signal);
              res = await requestActorHTTP(ep, "/events", { signal: abort.signal });
            }
            if (!res.ok || !res.body) throw new Error(`SSE failed (${res.status})`);
            backoffMS = 25;
            await this.#pumpSSE(id, r, res.body);
          } catch {
            if (!isActive()) break;
          }
          if (!isActive()) break;
          this.#markDisconnected(id, r);
          const woken = await this.#sleepReconnect(r, abort, backoffMS);
          backoffMS = woken ? 25 : Math.min(backoffMS * 2, 5_000);
        }
      } finally {
        if (r.sseAbort === abort) {
          delete r.sseAbort;
          delete r.sseWake;
          this.#markDisconnected(id, r);
          this.#gcRuntime(id);
        }
      }
    })()
      .catch(reportFailure("Runtime event stream", { workspaceId: id }))
      .finally(() => this.#running.delete(work));
    this.#running.add(work);
  }

  #handleProcessState(id: string, msg: ConnectorMessage) {
    if (!msg.process || !VALID_STATES.has(msg.processState ?? "")) return;
    const proc = this.#process(id, msg.process);
    if (!proc) return;
    proc.state = msg.processState as string;
    if (msg.processLabel) proc.label = msg.processLabel;
    if (msg.startedAt) proc.startedAt = msg.startedAt;
    if (typeof msg.exitCode === "number") proc.exitCode = msg.exitCode;
    this.#emitProcess(id, {
      type: "process-state",
      process: proc.name,
      ...(proc.label ? { label: proc.label } : {}),
      state: proc.state,
      ...(proc.startedAt ? { startedAt: proc.startedAt } : {}),
      ...(proc.exitCode !== undefined ? { exitCode: proc.exitCode } : {}),
    });
    this.#notifyUpdate(id);
  }

  #handleTerminalState(id: string, r: WorkspaceRuntimeRecord, msg: ConnectorMessage) {
    if (!r.activity) return;
    const { terminalCount: count } = msg;
    const idle = isBoundedInt(count, 128) && count === 0;
    const now = this.#now();
    if (!idle || !r.activity.terminalsIdle) r.activity.lastUse = now;
    r.activity.terminalsIdle = idle;
    r.activity.terminalObservedAt = now;
    this.#scheduleIdleCheck(id);
  }

  #updateChannels(id: string, r: WorkspaceRuntimeRecord, msg: ConnectorMessage) {
    r.adHocPorts = (msg.channels ?? [])
      .flatMap((ch) => {
        const match = /^app-port-([1-9][0-9]{3,4})$/.exec(ch.name ?? "");
        const port = Number(match?.[1]);
        if (
          ch.kind !== "app" ||
          port < 1024 ||
          port > 65535 ||
          !Number.isInteger(port) ||
          [4096, 18081, 18082, 18083].includes(port)
        )
          return [];
        // A declared app may use the same name; its target identifies that case.
        if (ch.target && ch.target !== `http://127.0.0.1:${port}`) return [];
        return [port];
      })
      .sort((a, b) => a - b);
    const channels = new Set(
      (msg.channels ?? [])
        .filter((c) => c.kind === "app" && isAppProcessName(c.name))
        .map((c) => c.name as string),
    );
    if (
      channels.size !== r.appChannels.size ||
      [...channels].some((ch) => !r.appChannels.has(ch))
    ) {
      r.appChannels = channels;
      for (const listener of this.#channelListeners) listener(id);
      this.#notifyUpdate(id);
    }
  }

  #handleEvent(id: string, r: WorkspaceRuntimeRecord, msg: ConnectorMessage) {
    if (msg.type === "hello" || msg.type === "channels") this.#updateChannels(id, r, msg);
    if (msg.availableLanguages)
      r.availableLanguages = msg.availableLanguages.filter((lang) =>
        /^[a-z][a-z0-9-]{0,31}$/.test(lang),
      );
    if (msg.type === "hello") {
      r.languageServerExtensions = msg.languageServerExtensions ?? {};
      const reconnecting = r.processes.size > 0;
      for (const proc of r.processes.values()) proc.output = "";
      r.connected = true;
      if (reconnecting) this.#emitProcess(id, { type: "snapshot", processes: this.processes(id) });
      this.#touch(id);
      this.#emitConnectivity(id, "connected");
      this.#notifyUpdate(id);
    } else if (msg.type === "status") {
      if (msg.phase === "source-ready" || msg.phase === "ready") {
        r.sourceReady = true;
        if (msg.phase === "ready") r.channelsReady = true;
        this.#emitConnectivity(id, msg.phase);
      }
      if (msg.phase === "ready" || msg.phase === "failed") {
        const work = this.#onStatus(id, msg.phase, msg.error)
          .catch(reportFailure("Runtime status update", { workspaceId: id }))
          .finally(() => this.#running.delete(work));
        this.#running.add(work);
      }
      this.#notifyUpdate(id);
    } else if (msg.type === "process-state") {
      this.#handleProcessState(id, msg);
    } else if (msg.type === "process-output" && msg.process && typeof msg.data === "string") {
      const proc = this.#process(id, msg.process);
      if (!proc) return;
      const chunk = Buffer.from(msg.data, "base64").toString("utf8");
      proc.output = trimProcessOutput(proc.output + chunk);
      this.#emitProcess(id, { type: "process-output", process: proc.name, chunk });
    } else if (msg.type === "terminal-state") {
      this.#handleTerminalState(id, r, msg);
    }
  }

  #process(id: string, name: string) {
    const procs = this.#runtime(id).processes;
    let proc = procs.get(name);
    if (!proc && procs.size < 15) {
      proc = { name, state: "starting", output: "" };
      procs.set(name, proc);
    }
    return proc;
  }

  connected = (id: string) => Boolean(this.#runtimes.get(id)?.connected);
  availableLanguages = (id: string) => this.#runtimes.get(id)?.availableLanguages;
  languageServerExtensions = (id: string) => this.#runtimes.get(id)?.languageServerExtensions ?? {};
  sourceConnected = (id: string) => Boolean(this.#runtimes.get(id)?.sourceReady);
  ready = (id: string) => Boolean(this.#runtimes.get(id)?.channelsReady);
  attended = (id: string) =>
    [...this.#sockets.values()].some((s) => s.workspaceID === id) ||
    (this.#processListeners.get(id)?.size ?? 0) > 0;
  appChannels = (id: string) => [...(this.#runtimes.get(id)?.appChannels ?? [])];
  adHocPorts = (id: string): readonly number[] => this.#runtimes.get(id)?.adHocPorts ?? [];
  hasAppChannel = (id: string, name: string) =>
    Boolean(this.#runtimes.get(id)?.appChannels.has(name));
  processes = (id: string) => [...(this.#runtimes.get(id)?.processes.values() ?? [])];

  use(id: string) {
    if (!this.connected(id)) return false;
    this.#touch(id);
    return true;
  }

  isIdle(id: string, idleMS: number, quietMS = idleMS) {
    const r = this.#runtimes.get(id);
    const a = r?.activity;
    return !(
      !r?.connected ||
      !a?.terminalsIdle ||
      this.#now() - a.terminalObservedAt > 20_000 ||
      this.#now() - a.lastUse < (this.attended(id) ? idleMS : Math.min(quietMS, idleMS)) ||
      r.awakeHTTP > 0
    );
  }

  watchIdle(idleMS: number, quietMS: number, onIdle: (id: string) => Promise<boolean>) {
    this.#idleWatcher = { idleMS, quietMS, onIdle };
    for (const [id, r] of this.#runtimes) if (r.connected) this.#scheduleIdleCheck(id);
    return () => {
      this.#idleWatcher = undefined;
      for (const r of this.#runtimes.values()) {
        clearTimeout(r.idleTimer);
        delete r.idleTimer;
      }
    };
  }

  hasAuthority(id: string): boolean {
    return Boolean(this.#runtimes.get(id)?.authority);
  }

  readonly processEvents = {
    subscribe: (id: string, owner: RuntimeSessionOwner, signal?: AbortSignal): Response => {
      if (this.#closed) return new Response(null, { status: 503 });
      if (signal?.aborted) return new Response(null, { status: 499 });
      if (owner.expiresAtMs !== undefined && owner.expiresAtMs <= this.#now())
        return new Response(null, { status: 401 });
      const enc = new TextEncoder();
      const ctrl = new AbortController();
      const streamSignal = signal ? AbortSignal.any([signal, ctrl.signal]) : ctrl.signal;
      return new Response(
        createManagedEventStream<Uint8Array>(streamSignal, (stream) => {
          let heartbeat: ReturnType<typeof setTimeout> | undefined;
          const cancelExpiry = scheduleDeadline(owner.expiresAtMs, this.#now, () => ctrl.abort());
          const sendText = (text: string) => {
            try {
              stream.enqueue(enc.encode(text));
            } catch {
              stream.close();
            }
          };
          const entry = {
            owner,
            send: (ev: RuntimeProcessEvent) => sendText(`data: ${JSON.stringify(ev)}\n\n`),
            close: () => ctrl.abort(),
          };
          const set = this.#processListeners.get(id) ?? new Set();
          this.#processListeners.set(id, set);
          set.add(entry);
          stream.onClose(() => {
            clearTimeout(heartbeat);
            cancelExpiry();
            set.delete(entry);
            if (set.size === 0) this.#processListeners.delete(id);
            this.#gcRuntime(id);
          });
          entry.send({ type: "snapshot", processes: this.processes(id) });
          const ping = () => {
            if (stream.isClosed()) return;
            heartbeat = setTimeout(() => {
              sendText(": ping\n\n");
              ping();
            }, 20_000);
            heartbeat.unref?.();
          };
          ping();
        }),
        { headers: { "content-type": "text/event-stream", "cache-control": "no-store" } },
      );
    },
  };

  onConnectivityChange(listener: (id: string, ev: RuntimeConnectivityEvent) => void) {
    this.#connListeners.add(listener);
    return () => void this.#connListeners.delete(listener);
  }

  onChannelsChange(listener: (id: string) => void) {
    this.#channelListeners.add(listener);
    return () => void this.#channelListeners.delete(listener);
  }

  waitForUpdate(id: string, timeoutMS: number, signal?: AbortSignal): Promise<void> {
    if (this.#closed || signal?.aborted) return Promise.resolve();
    const waiters = this.#runtime(id).updateWaiters;
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", done);
        waiters.delete(done);
        this.#gcRuntime(id);
        resolve();
      };
      const timer = setTimeout(done, timeoutMS);
      timer.unref?.();
      waiters.add(done);
      signal?.addEventListener("abort", done, { once: true });
    });
  }

  async request(
    id: string,
    channel: string,
    req: Request,
    rawPath: string,
    opts?: { headers?: Record<string, string>; originScoped?: boolean; appAuthorization?: string },
  ): Promise<Response> {
    const path = assertSafeChannelAndPath(channel, rawPath);
    const r = this.#runtimes.get(id);
    if (!r?.connected) throw new Error("Runtime is not connected");
    const ep = await this.#endpoint(id);
    const isApp = isAppProcessName(channel);
    const fwdHeaders =
      opts?.headers ??
      (isApp
        ? appRuntimeHeaders(req, path, opts?.originScoped)
        : channel === "source"
          ? Object.fromEntries(
              [...req.headers.entries()]
                .filter(([k]) => {
                  const lk = k.toLowerCase();
                  return (
                    !/^(?:host|content-length|connection|authorization|ate-)/.test(lk) &&
                    (!lk.startsWith("x-kabiro-") || lk.startsWith("x-kabiro-source-"))
                  );
                })
                .map(([k, v]) => [k.toLowerCase(), v]),
            )
          : filterRuntimeHeaders(req.headers, "runtime").headers);
    const isAwake = channel === "agent" || isApp;
    if (isAwake) {
      r.awakeHTTP++;
      this.#touch(id);
    }
    try {
      const hasBody = req.method !== "GET" && req.method !== "HEAD";
      return await requestActorHTTP(
        ep,
        `${channel === "source" ? "/source" : `/channel/${channel}`}${path}`,
        {
          method: req.method,
          headers: {
            ...fwdHeaders,
            ...(opts?.appAuthorization
              ? { "X-Kabiro-App-Authorization": opts.appAuthorization }
              : {}),
          },
          ...(hasBody ? { body: req.body, duplex: "half" } : {}),
          redirect: "manual",
          signal: req.signal,
        },
      );
    } catch {
      return new Response("Runtime channel unavailable", {
        status: 502,
        headers: { "x-kabiro-runtime-unavailable": "1" },
      });
    } finally {
      if (isAwake) r.awakeHTTP = Math.max(0, r.awakeHTTP - 1);
    }
  }

  async requestBrowserApp(id: string, ch: string, req: Request, path: string) {
    if (!isAppProcessName(ch) || !this.#runtimes.get(id)?.appChannels.has(ch))
      throw new Error("Browser App channel is not declared");
    const { headers, appAuthorization } = filterRuntimeHeaders(req.headers, "browser-app");
    return this.request(id, ch, req, path, {
      headers,
      ...(appAuthorization ? { appAuthorization } : {}),
    });
  }

  async parentOperation(
    id: string,
    op: { operationId: string; action: string } & Record<string, unknown>,
    timeoutMS = 60_000,
  ): Promise<ParentOperationResult> {
    if (!this.#runtimes.get(id)?.connected) throw new Error("Runtime is not connected");
    return postActorOperation(await this.#endpoint(id), op, AbortSignal.timeout(timeoutMS));
  }

  open(socket: WS) {
    if (this.#closed) return closeSocket(socket, 1012, "Runtime is shutting down");
    const {
      attemptID: workspaceID,
      channel,
      path,
      headers,
      protocol,
      accessToken,
      owner,
    } = socket.data;
    if (!this.#runtimes.get(workspaceID)?.connected)
      return closeSocket(socket, 1011, "Runtime is not connected");
    if (owner?.expiresAtMs !== undefined && owner.expiresAtMs <= this.#now())
      return closeSocket(socket, 1008, "Session expired");
    const entry: SocketEntry = {
      upstream: null,
      closed: false,
      workspaceID,
      accessToken,
      owner,
      pending: [],
      pendingBytes: 0,
    };
    this.#sockets.set(socket, entry);
    entry.cancelExpiry = scheduleDeadline(owner?.expiresAtMs, this.#now, () => {
      this.close(socket);
      closeSocket(socket, 1008, "Session expired");
    });
    void (async () => {
      try {
        const clean = assertSafeChannelAndPath(channel, path);
        const wsPath =
          channel === "terminal" || channel === "language" || channel === "ssh"
            ? `/ws/${channel}${clean}`
            : `/channel/${channel}${clean}`;
        const ep = await this.#endpoint(workspaceID);
        if (entry.closed) return;
        const upstream = new WebSocket(`${ep.baseURL.replace(/^http(s?):/, "ws$1:")}${wsPath}`, {
          headers: {
            ...(headers ?? {}),
            ...ep.headers,
            ...(protocol ? { "sec-websocket-protocol": protocol } : {}),
          },
          ...(ep.tls ? { tls: ep.tls } : {}),
        } as unknown as string[]);
        upstream.binaryType = "arraybuffer";
        entry.upstream = upstream;
        upstream.addEventListener("open", () => {
          if (entry.closed) return void upstream.close();
          for (const frame of entry.pending) upstream.send(frame);
          entry.pending.length = entry.pendingBytes = 0;
        });
        upstream.addEventListener("message", (ev) => {
          if (entry.closed) return;
          if (isInteractiveChannel(channel)) this.#touch(entry.workspaceID, 5_000);
          try {
            if (typeof ev.data === "string") socket.sendText(ev.data);
            else if (ev.data instanceof ArrayBuffer) socket.sendBinary(new Uint8Array(ev.data));
          } catch {
            upstream.close();
          }
        });
        const finish = (code: number, reason?: string) => {
          if (entry.closed) return;
          entry.closed = true;
          entry.cancelExpiry?.();
          this.#sockets.delete(socket);
          closeSocket(socket, code, reason);
        };
        upstream.addEventListener("close", (ev) => finish(safeCloseCode(ev.code), ev.reason));
        upstream.addEventListener("error", () => {
          try {
            upstream.close();
          } catch {}
          finish(1011, "Runtime WebSocket error");
        });
        if (isInteractiveChannel(channel)) this.#touch(workspaceID);
      } catch {
        entry.closed = true;
        entry.cancelExpiry?.();
        this.#sockets.delete(socket);
        closeSocket(socket, 1011, "Runtime WebSocket unavailable");
      }
    })();
  }

  message(socket: WS, data: string | Buffer) {
    const entry = this.#sockets.get(socket);
    if (!entry || entry.closed) return;
    if (entry.owner?.expiresAtMs !== undefined && entry.owner.expiresAtMs <= this.#now()) {
      this.close(socket);
      return closeSocket(socket, 1008, "Session expired");
    }
    if (isInteractiveChannel(socket.data.channel)) this.#touch(entry.workspaceID, 5_000);
    const frame = typeof data === "string" ? data : new Uint8Array(data);
    if (entry.upstream?.readyState === WebSocket.OPEN) return void entry.upstream.send(frame);
    const size = typeof frame === "string" ? Buffer.byteLength(frame) : frame.byteLength;
    if (
      entry.pending.length >= MAX_PENDING_WS_FRAMES ||
      entry.pendingBytes + size > MAX_PENDING_WS_BYTES
    ) {
      this.close(socket);
      return closeSocket(socket, 1009, "Pending WebSocket buffer limit exceeded");
    }
    entry.pending.push(frame);
    entry.pendingBytes += size;
  }

  close(socket: WS) {
    const entry = this.#sockets.get(socket);
    if (!entry) return;
    entry.closed = true;
    entry.cancelExpiry?.();
    entry.pending.length = entry.pendingBytes = 0;
    this.#sockets.delete(socket);
    try {
      entry.upstream?.close();
    } catch {}
  }

  #closeSockets(pred: (entry: SocketEntry) => boolean, code: number, reason: string) {
    for (const [sock, entry] of [...this.#sockets]) {
      if (!pred(entry)) continue;
      this.close(sock);
      closeSocket(sock, code, reason);
    }
  }

  revokeAccess(matcher: string | ((token: string) => boolean)) {
    const match = typeof matcher === "string" ? (t: string) => t === matcher : matcher;
    this.#closeSockets(
      (e) => Boolean(e.accessToken && match(e.accessToken)),
      1008,
      "Access revoked",
    );
  }

  revokeSession(filter?: {
    readonly userID?: string;
    readonly projectID?: string;
    readonly sessionID?: string;
  }) {
    const match = (o: RuntimeSessionOwner | undefined) =>
      Boolean(
        o &&
          (!filter?.userID || o.userID === filter.userID) &&
          (!filter?.projectID || o.projectID === filter.projectID) &&
          (!filter?.sessionID || o.sessionID === filter.sessionID),
      );
    this.#closeSockets((e) => match(e.owner), 1008, "Access revoked");
    for (const set of [...this.#processListeners.values()])
      for (const entry of [...set]) if (match(entry.owner)) entry.close();
  }

  revokeWorkspaceSockets(workspaceID: string, excludeUserID?: string) {
    for (const [socket, entry] of [...this.#sockets]) {
      if (
        entry.workspaceID !== workspaceID ||
        (excludeUserID !== undefined && entry.owner?.userID === excludeUserID) ||
        !["terminal", "language"].includes(socket.data.channel)
      )
        continue;
      this.close(socket);
      closeSocket(socket, 1008, "Workspace control changed");
    }
  }

  revoke(id: string) {
    const r = this.#runtimes.get(id);
    if (r) delete r.authority;
    this.suspend(id);
    this.#gcRuntime(id);
  }

  suspend(id: string) {
    for (const entry of [...(this.#processListeners.get(id) ?? [])]) entry.close();
    this.#closeSockets((e) => e.workspaceID === id, 1012, "Runtime suspended");
    const r = this.#runtimes.get(id);
    if (!r) return;
    clearTimeout(r.idleTimer);
    delete r.idleTimer;
    r.sseAbort?.abort();
    delete r.sseAbort;
    r.connected = r.sourceReady = r.channelsReady = false;
    this.#updateChannels(id, r, { channels: [] });
    this.#notifyUpdate(id);
    this.#emitConnectivity(id, "disconnected");
    this.#gcRuntime(id);
  }

  stop = (id: string) => this.revoke(id);
  closeAll = () => {
    if (this.#closing) return this.#closing;
    this.#closed = true;
    this.#idleWatcher = undefined;
    for (const set of [...this.#processListeners.values()])
      for (const entry of [...set]) entry.close();
    this.#closeSockets(() => true, 1012, "Runtime is shutting down");
    for (const id of [...this.#runtimes.keys()]) this.stop(id);
    this.#closing = (async () => {
      while (this.#running.size) await Promise.all([...this.#running]);
    })();
    return this.#closing;
  };
}
