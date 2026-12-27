import { existsSync } from "node:fs";
import type { ServerWebSocket } from "bun";
import { RuntimeParentOperationError } from "#domain/runtime";
import { timingSafeEqualString } from "../../agents/active-runs";
import {
  appRuntimeHeaders,
  appRuntimeSocketContext,
  assertSafeChannelAndPath,
  filterRuntimeHeaders,
  isAppProcessName,
  loadRouterTLS,
  routerHttpURL,
  scopeAppCookies,
  sleepAbortable,
  validateLocalListenURL,
} from "./app-headers";
import { SUBSTRATE_CONTROL_DEFAULTS } from "./substrate-control";

export { appRuntimeHeaders, appRuntimeSocketContext, RuntimeParentOperationError, scopeAppCookies };

export type RuntimeSessionOwner = { readonly userID: string; readonly projectID: string };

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
  type?: string;
  phase?: string;
  process?: string;
  processLabel?: string;
  processState?: string;
  startedAt?: string;
  exitCode?: number;
  terminalCount?: number;
  terminalBusy?: number;
  channels?: Array<{ name?: string; kind?: string }>;
  data?: string;
  error?: string;
  commitSha?: string;
  remoteSha?: string;
};
type WorkspaceRuntimeRecord = {
  connected: boolean;
  sourceReady: boolean;
  channelsReady: boolean;
  authority?: {
    tokenHash: string;
    token: string;
    actorUID: string;
    atespace?: string;
    actorName?: string;
  };
  listenURL?: string;
  sseAbort?: AbortController;
  processes: Map<string, RuntimeProcessSnapshot>;
  appChannels: Set<string>;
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
  pending: Array<string | Uint8Array<ArrayBuffer>>;
  pendingBytes: number;
};
type RuntimeConnectivityEvent = "connected" | "ready" | "source-ready" | "disconnected";

const VALID_STATES = new Set(["starting", "running", "stopping", "stopped", "failed"]);
const [MAX_PENDING_WS_FRAMES, MAX_PENDING_WS_BYTES, MAX_SSE_BUFFER_BYTES] = [64, 1 << 20, 2 << 20];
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
  const e = process.env;
  const routerURL = e["KABIRO_SUBSTRATE_ROUTER_URL"] ?? SUBSTRATE_CONTROL_DEFAULTS.routerURL;
  const caFile = e["KABIRO_SUBSTRATE_ROUTER_CA_FILE"] ?? SUBSTRATE_CONTROL_DEFAULTS.caFile;
  const credentialFile =
    e["KABIRO_SUBSTRATE_ROUTER_CREDENTIAL_FILE"] ?? SUBSTRATE_CONTROL_DEFAULTS.routerCredentialFile;
  return routerURL && caFile && credentialFile ? { routerURL, caFile, credentialFile } : undefined;
};

export class RuntimeHub {
  readonly #runtimes = new Map<string, WorkspaceRuntimeRecord>();
  readonly #processListeners = new Map<
    string,
    Set<{ send: (ev: RuntimeProcessEvent) => void; close: () => void; owner: RuntimeSessionOwner }>
  >();
  readonly #connListeners = new Set<(id: string, ev: RuntimeConnectivityEvent) => void>();
  readonly #sockets = new Map<WS, SocketEntry>();
  readonly #onStatus: (id: string, phase: string, error?: string) => Promise<void>;
  readonly #now: () => number;
  #routerConfig: ActorRouteConfig | undefined;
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

  #runtime(id: string): WorkspaceRuntimeRecord {
    let r = this.#runtimes.get(id);
    if (!r) {
      r = {
        connected: false,
        sourceReady: false,
        channelsReady: false,
        processes: new Map(),
        appChannels: new Set(),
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
      !process.env["KABIRO_SUBSTRATE_ROUTER_URL"] &&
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
      headers["ate-target-actor"] = `${auth.atespace}/${auth.actorName}`;
      return {
        baseURL: routerHttpURL(cfg.routerURL),
        headers,
        tls: await loadRouterTLS(cfg.caFile, cfg.credentialFile, this.#now),
      };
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
      void w
        .onIdle(id)
        .then((suspended) => {
          if (!suspended && this.connected(id)) this.#scheduleIdleCheck(id);
        })
        .catch(() => {
          if (this.connected(id)) this.#scheduleIdleCheck(id);
        });
    }, delay);
    r.idleTimer.unref?.();
  }

  allow(
    id: string,
    tokenHash: string,
    actorUID: string,
    route?: { token?: string; atespace?: string; actorName?: string; listenURL?: string },
  ) {
    const r = this.#runtime(id);
    const atespace = route?.atespace ?? r.authority?.atespace;
    const actorName = route?.actorName ?? r.authority?.actorName;
    r.authority = {
      tokenHash,
      token: route?.token ?? r.authority?.token ?? "",
      actorUID,
      ...(atespace ? { atespace } : {}),
      ...(actorName ? { actorName } : {}),
    };
    if (!atespace && route?.listenURL) {
      const valid = validateLocalListenURL(route.listenURL);
      if (valid) r.listenURL = valid;
    }
  }

  connect(id: string) {
    const r = this.#runtimes.get(id);
    if (!r?.authority?.token || (!r.authority.atespace && !r.listenURL) || r.sseAbort) return;
    r.activity ??= { lastUse: this.#now(), terminalsIdle: true, terminalObservedAt: this.#now() };
    this.#startEventStream(id, r);
  }

  async registerReady(
    input: { attemptID: string; token: string; actorUID?: string; listenURL?: string },
    hashToken: (raw: string) => string,
  ): Promise<boolean> {
    const r = this.#runtimes.get(input.attemptID);
    const auth = r?.authority;
    if (!r || !auth || !timingSafeEqualString(hashToken(input.token), auth.tokenHash)) return false;
    if (auth.actorUID && (!input.actorUID || input.actorUID !== auth.actorUID)) return false;
    auth.token = input.token;
    const prevURL = r.listenURL;
    if (input.listenURL) {
      const valid = validateLocalListenURL(input.listenURL);
      if (!valid) return false;
      if (!auth.atespace || this.#localLoopbackAllowed()) r.listenURL = valid;
    }
    r.activity ??= { lastUse: this.#now(), terminalsIdle: true, terminalObservedAt: this.#now() };
    if (!(r.sseAbort && r.connected && prevURL === r.listenURL))
      this.#startEventStream(input.attemptID, r);
    return true;
  }

  #markDisconnected(id: string, r: WorkspaceRuntimeRecord) {
    if (!r.connected) return;
    r.connected = r.sourceReady = r.channelsReady = false;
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

  #startEventStream(id: string, r: WorkspaceRuntimeRecord) {
    r.sseAbort?.abort();
    const abort = new AbortController();
    r.sseAbort = abort;
    void (async () => {
      let backoffMS = 250;
      try {
        while (!abort.signal.aborted && r.authority) {
          try {
            const ep = await this.#endpoint(id);
            const res = await fetch(`${ep.baseURL}/events`, {
              headers: ep.headers,
              ...(ep.tls ? { tls: ep.tls } : {}),
              signal: abort.signal,
            });
            if (!res.ok || !res.body) throw new Error(`SSE failed (${res.status})`);
            backoffMS = 250;
            await this.#pumpSSE(id, r, res.body);
          } catch {
            if (abort.signal.aborted || !r.authority) break;
          }
          this.#markDisconnected(id, r);
          if (abort.signal.aborted || !r.authority) break;
          await sleepAbortable(backoffMS, abort.signal);
          backoffMS = Math.min(backoffMS * 2, 5_000);
        }
      } finally {
        if (r.sseAbort === abort) {
          delete r.sseAbort;
          this.#markDisconnected(id, r);
          this.#gcRuntime(id);
        }
      }
    })();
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
    const { terminalCount: count, terminalBusy: busy } = msg;
    const idle = isBoundedInt(count, 128) && isBoundedInt(busy, count) && count === 0 && busy === 0;
    const now = this.#now();
    if (!idle || !r.activity.terminalsIdle) r.activity.lastUse = now;
    r.activity.terminalsIdle = idle;
    r.activity.terminalObservedAt = now;
    this.#scheduleIdleCheck(id);
  }

  #handleEvent(id: string, r: WorkspaceRuntimeRecord, msg: ConnectorMessage) {
    if (msg.type === "hello") {
      const reconnecting = r.processes.size > 0;
      for (const proc of r.processes.values()) proc.output = "";
      r.connected = true;
      r.appChannels = new Set(
        (msg.channels ?? [])
          .filter((c) => c.kind === "app" && isAppProcessName(c.name))
          .map((c) => c.name as string),
      );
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
      if (msg.phase === "source-ready" || msg.phase === "ready" || msg.phase === "failed")
        void this.#onStatus(id, msg.phase, msg.error).catch(() => {});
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
  sourceConnected = (id: string) => Boolean(this.#runtimes.get(id)?.sourceReady);
  ready = (id: string) => Boolean(this.#runtimes.get(id)?.channelsReady);
  attended = (id: string) =>
    [...this.#sockets.values()].some((s) => s.workspaceID === id) ||
    (this.#processListeners.get(id)?.size ?? 0) > 0;
  appChannels = (id: string) => [...(this.#runtimes.get(id)?.appChannels ?? [])];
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

  readonly processEvents = {
    subscribe: (id: string, owner: RuntimeSessionOwner, signal?: AbortSignal): Response => {
      if (signal?.aborted) return new Response(null, { status: 499 });
      const enc = new TextEncoder();
      let entry: {
        send: (ev: RuntimeProcessEvent) => void;
        close: () => void;
        owner: RuntimeSessionOwner;
      };
      let heartbeat: ReturnType<typeof setTimeout> | undefined;
      let closed = false;
      const cleanup = () => {
        if (closed) return;
        closed = true;
        clearTimeout(heartbeat);
        signal?.removeEventListener("abort", entry.close);
        const set = this.#processListeners.get(id);
        set?.delete(entry);
        if (set?.size === 0) this.#processListeners.delete(id);
        this.#gcRuntime(id);
      };
      return new Response(
        new ReadableStream<Uint8Array>({
          start: (controller) => {
            const enqueue = (text: string) => {
              if (closed) return;
              try {
                controller.enqueue(enc.encode(text));
              } catch {
                cleanup();
              }
            };
            entry = {
              owner,
              send: (ev) => enqueue(`data: ${JSON.stringify(ev)}\n\n`),
              close: () => {
                cleanup();
                try {
                  controller.close();
                } catch {}
              },
            };
            const set = this.#processListeners.get(id) ?? new Set();
            this.#processListeners.set(id, set);
            set.add(entry);
            entry.send({ type: "snapshot", processes: this.processes(id) });
            const ping = () => {
              if (closed) return;
              heartbeat = setTimeout(() => {
                enqueue(": ping\n\n");
                ping();
              }, 20_000);
              heartbeat.unref?.();
            };
            ping();
            signal?.addEventListener("abort", entry.close, { once: true });
          },
          cancel: cleanup,
        }),
        { headers: { "content-type": "text/event-stream", "cache-control": "no-store" } },
      );
    },
  };

  onConnectivityChange(listener: (id: string, ev: RuntimeConnectivityEvent) => void) {
    this.#connListeners.add(listener);
    return () => void this.#connListeners.delete(listener);
  }

  waitForUpdate(id: string, timeoutMS: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.resolve();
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
      return await fetch(
        `${ep.baseURL}${channel === "source" ? "/source" : `/channel/${channel}`}${path}`,
        {
          method: req.method,
          headers: {
            ...fwdHeaders,
            ...ep.headers,
            ...(opts?.appAuthorization
              ? { "X-Kabiro-App-Authorization": opts.appAuthorization }
              : {}),
          },
          ...(hasBody ? { body: req.body, duplex: "half" } : {}),
          ...(ep.tls ? { tls: ep.tls } : {}),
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
    const ep = await this.#endpoint(id);
    const res = await fetch(`${ep.baseURL}/operation`, {
      method: "POST",
      headers: { ...ep.headers, "content-type": "application/json" },
      body: JSON.stringify({ type: "operation-request", ...op }),
      ...(ep.tls ? { tls: ep.tls } : {}),
      signal: AbortSignal.timeout(timeoutMS),
    });
    if (!res.ok) throw new Error(`Runtime operation failed (${res.status})`);
    const parsed = (await res.json()) as ConnectorMessage;
    if (parsed.error) throw new RuntimeParentOperationError(op.action, parsed.error);
    return {
      ...(parsed.commitSha !== undefined ? { commitSHA: parsed.commitSha } : {}),
      ...(parsed.remoteSha !== undefined ? { remoteSHA: parsed.remoteSha } : {}),
      ...(parsed.data !== undefined ? { data: parsed.data } : {}),
    };
  }

  open(socket: WS) {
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
        this.#sockets.delete(socket);
        closeSocket(socket, 1011, "Runtime WebSocket unavailable");
      }
    })();
  }

  message(socket: WS, data: string | Buffer) {
    const entry = this.#sockets.get(socket);
    if (!entry || entry.closed) return;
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
    entry.pending.length = entry.pendingBytes = 0;
    this.#sockets.delete(socket);
    try {
      entry.upstream?.close();
    } catch {}
  }

  revokeAccess(matcher: string | ((token: string) => boolean)) {
    const match = typeof matcher === "string" ? (t: string) => t === matcher : matcher;
    for (const [sock, entry] of [...this.#sockets]) {
      if (entry.accessToken && match(entry.accessToken)) {
        this.close(sock);
        closeSocket(sock, 1008, "Access revoked");
      }
    }
  }

  revokeSession(filter?: { readonly userID?: string; readonly projectID?: string }) {
    const match = (o: RuntimeSessionOwner | undefined) =>
      Boolean(
        o &&
          (!filter?.userID || o.userID === filter.userID) &&
          (!filter?.projectID || o.projectID === filter.projectID),
      );
    for (const [sock, entry] of [...this.#sockets]) {
      if (match(entry.owner)) {
        this.close(sock);
        closeSocket(sock, 1008, "Access revoked");
      }
    }
    for (const set of [...this.#processListeners.values()])
      for (const entry of [...set]) if (match(entry.owner)) entry.close();
  }

  revoke(id: string) {
    const r = this.#runtimes.get(id);
    if (r) delete r.authority;
    this.suspend(id);
    this.#gcRuntime(id);
  }

  suspend(id: string) {
    const r = this.#runtimes.get(id);
    if (!r) return;
    clearTimeout(r.idleTimer);
    delete r.idleTimer;
    r.sseAbort?.abort();
    delete r.sseAbort;
    r.connected = r.sourceReady = r.channelsReady = false;
    for (const [sock, entry] of [...this.#sockets]) {
      if (entry.workspaceID === id) {
        this.close(sock);
        closeSocket(sock, 1012, "Runtime suspended");
      }
    }
    this.#notifyUpdate(id);
    this.#emitConnectivity(id, "disconnected");
    this.#gcRuntime(id);
  }

  stop = (id: string) => this.revoke(id);
  closeAll = () => {
    for (const id of [...this.#runtimes.keys()]) this.stop(id);
  };
}
