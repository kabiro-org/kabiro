import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import type { ServerWebSocket } from "bun";
import { timingSafeEqualString } from "../../agents/active-runs";
import { kabiroRequestURL } from "../../platform/server/http";
import {
  appRuntimeHeaders,
  appRuntimeSocketContext,
  assertSafeChannelAndPath,
  filterRuntimeHeaders,
  isAppProcessName,
  scopeAppCookies,
  validateLocalListenURL,
} from "./app-headers";
import { SUBSTRATE_CONTROL_DEFAULTS } from "./substrate-control";

export { appRuntimeHeaders, appRuntimeSocketContext, scopeAppCookies };

export class RuntimeParentOperationError extends Error {
  constructor(
    readonly action: string,
    message: string,
  ) {
    super(message);
  }
}

export type RuntimeSocketData = {
  kind: "browser";
  attemptID: string;
  channel: string;
  path: string;
  headers?: Record<string, string>;
  protocol?: string;
  accessToken?: string;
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

export type ParentOperationResult = {
  commitSHA?: string;
  remoteSHA?: string;
  data?: string;
};

export type ActorRouteConfig = {
  routerURL: string;
  caFile: string;
  credentialFile: string;
};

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
  commandCount?: number;
  channels?: Array<{ name?: string; kind?: string }>;
  data?: string;
  error?: string;
  commitSha?: string;
  remoteSha?: string;
};

type AttemptAuthority = {
  tokenHash: string;
  token: string;
  actorUID: string;
  atespace?: string;
  actorName?: string;
};

type AttemptRecord = {
  phase: "connecting" | "source-ready" | "ready";
  connected: boolean;
  sourceReady: boolean;
  channelsReady: boolean;
  authority?: AttemptAuthority;
  listenURL?: string;
  sseAbort?: AbortController;
  commandCount?: number;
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
  attemptID: string;
  accessToken?: string | undefined;
  pending: Array<string | Uint8Array<ArrayBuffer>>;
  pendingBytes: number;
};
type RuntimeConnectivityEvent = "connected" | "ready" | "source-ready" | "disconnected";
type UpstreamTLS = {
  ca: Buffer;
  cert: Buffer;
  key: Buffer;
  rejectUnauthorized: boolean;
  serverName: string;
};

const VALID_STATES = new Set(["starting", "running", "stopping", "stopped", "failed"]);
const MAX_PENDING_WS_FRAMES = 64;
const MAX_PENDING_WS_BYTES = 1 << 20;
const MAX_SSE_BUFFER_BYTES = 2 << 20;
const TLS_CACHE_TTL_MS = 60_000;

const isBoundedInt = (v: unknown, max: number): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v <= max;
const trimProcessOutput = (text: string) => {
  const buf = Buffer.from(text, "utf8");
  return buf.byteLength <= 32 << 10
    ? text
    : buf.subarray(buf.byteLength - (32 << 10)).toString("utf8");
};

function defaultRouterConfig(): ActorRouteConfig | undefined {
  const e = process.env;
  const routerURL = e["KABIRO_SUBSTRATE_ROUTER_URL"] ?? SUBSTRATE_CONTROL_DEFAULTS.routerURL;
  const caFile = e["KABIRO_SUBSTRATE_ROUTER_CA_FILE"] ?? SUBSTRATE_CONTROL_DEFAULTS.caFile;
  const credentialFile =
    e["KABIRO_SUBSTRATE_ROUTER_CREDENTIAL_FILE"] ?? SUBSTRATE_CONTROL_DEFAULTS.routerCredentialFile;
  return routerURL && caFile && credentialFile ? { routerURL, caFile, credentialFile } : undefined;
}

export class RuntimeHub {
  readonly #attempts = new Map<string, AttemptRecord>();
  readonly #processListeners = new Map<
    string,
    Set<{ send: (ev: RuntimeProcessEvent) => void; close: () => void; accessToken: string }>
  >();
  readonly #cmdListeners = new Set<(id: string, data: string) => void>();
  readonly #connListeners = new Set<(id: string, ev: RuntimeConnectivityEvent) => void>();
  readonly #sockets = new Map<WS, SocketEntry>();
  readonly #onStatus: (id: string, phase: string, error?: string) => Promise<void>;
  readonly #now: () => number;
  #routerConfig: ActorRouteConfig | undefined;
  #tlsCache: { value: UpstreamTLS; loadedAt: number } | undefined;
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
    this.#tlsCache = undefined;
  }

  async #loadTLS(): Promise<UpstreamTLS | undefined> {
    const cfg = this.#routerConfig;
    if (!cfg) return undefined;
    if (this.#tlsCache && this.#now() - this.#tlsCache.loadedAt < TLS_CACHE_TTL_MS)
      return this.#tlsCache.value;
    const [ca, cred] = await Promise.all([readFile(cfg.caFile), readFile(cfg.credentialFile)]);
    const value: UpstreamTLS = {
      ca,
      cert: cred,
      key: cred,
      rejectUnauthorized: true,
      serverName: "atenet-router.ate-system.svc",
    };
    this.#tlsCache = { value, loadedAt: this.#now() };
    return value;
  }

  #attempt(id: string): AttemptRecord {
    let r = this.#attempts.get(id);
    if (!r) {
      r = {
        phase: "connecting",
        connected: false,
        sourceReady: false,
        channelsReady: false,
        processes: new Map(),
        appChannels: new Set(),
        awakeHTTP: 0,
        updateWaiters: new Set(),
      };
      this.#attempts.set(id, r);
    }
    return r;
  }

  #gcAttempt(id: string) {
    const r = this.#attempts.get(id);
    if (
      r &&
      !r.authority &&
      !r.connected &&
      !r.sseAbort &&
      !r.idleTimer &&
      r.updateWaiters.size === 0 &&
      (this.#processListeners.get(id)?.size ?? 0) === 0
    )
      this.#attempts.delete(id);
  }

  #localLoopbackAllowed() {
    return Boolean(
      !process.env["KABIRO_SUBSTRATE_ROUTER_URL"] &&
        !existsSync(SUBSTRATE_CONTROL_DEFAULTS.routerCredentialFile) &&
        (process.env["KABIRO_ALLOW_LOOPBACK_ACTORS"] === "1" || process.env["NODE_ENV"] === "test"),
    );
  }

  async #endpoint(id: string) {
    const r = this.#attempts.get(id);
    const auth = r?.authority;
    if (!r || !auth) throw new Error("Runtime is not connected");
    const headers: Record<string, string> = {
      Authorization: `Bearer ${auth.token}`,
      "X-Kabiro-Attempt-ID": id,
    };
    if (r.listenURL && (!auth.atespace || this.#localLoopbackAllowed()))
      return { baseURL: r.listenURL, headers, tls: undefined };
    // In-cluster Substrate actors ALWAYS route through mTLS atenet-router.
    if (auth.atespace && auth.actorName) {
      if (!this.#routerConfig) throw new Error("Runtime Actor router is unavailable");
      headers["ate-target-actor"] = `${auth.atespace}/${auth.actorName}`;
      const baseURL = this.#routerConfig.routerURL
        .replace(/^ws(s?):/, "http$1:")
        .replace(/\/$/, "");
      return { baseURL, headers, tls: await this.#loadTLS() };
    }
    throw new Error("Runtime Actor route is unavailable");
  }

  #notifyUpdate(id: string) {
    const waiters = this.#attempts.get(id)?.updateWaiters;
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

  #touch(id: string) {
    const r = this.#attempts.get(id);
    if (!r) return;
    const now = this.#now();
    r.activity ??= { lastUse: now, terminalsIdle: false, terminalObservedAt: 0 };
    r.activity.lastUse = now;
    r.activity.lastTimerReset = now;
    this.#scheduleIdleCheck(id);
  }

  #touchThrottled(id: string) {
    const r = this.#attempts.get(id);
    if (!r) return;
    const now = this.#now();
    r.activity ??= { lastUse: now, terminalsIdle: false, terminalObservedAt: 0 };
    r.activity.lastUse = now;
    if (!r.idleTimer || now - (r.activity.lastTimerReset ?? 0) >= 5_000) {
      r.activity.lastTimerReset = now;
      this.#scheduleIdleCheck(id);
    }
  }

  #scheduleIdleCheck(id: string) {
    const r = this.#attempts.get(id);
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
      if (this.isIdle(id, w.idleMS, w.quietMS)) {
        void w
          .onIdle(id)
          .then((suspended) => {
            if (!suspended && this.connected(id)) this.#scheduleIdleCheck(id);
          })
          .catch(() => {
            if (this.connected(id)) this.#scheduleIdleCheck(id);
          });
      } else this.#scheduleIdleCheck(id);
    }, delay);
    r.idleTimer.unref?.();
  }

  allow(
    id: string,
    tokenHash: string,
    actorUID: string,
    route?: { token?: string; atespace?: string; actorName?: string; listenURL?: string },
  ) {
    const r = this.#attempt(id);
    const inCluster = Boolean(route?.atespace ?? r.authority?.atespace);
    r.authority = {
      tokenHash,
      token: route?.token ?? r.authority?.token ?? "",
      actorUID,
      ...(route?.atespace
        ? { atespace: route.atespace }
        : r.authority?.atespace
          ? { atespace: r.authority.atespace }
          : {}),
      ...(route?.actorName
        ? { actorName: route.actorName }
        : r.authority?.actorName
          ? { actorName: r.authority.actorName }
          : {}),
    };
    if (!inCluster && route?.listenURL) {
      const valid = validateLocalListenURL(route.listenURL);
      if (valid) r.listenURL = valid;
    }
  }

  /** Actively initiate/reconnect SSE to an authorized in-cluster Actor (e.g. after Resume/Recover). */
  connect(id: string) {
    const r = this.#attempts.get(id);
    if (!r?.authority?.token) return;
    if (!r.authority.atespace && !r.listenURL) return;
    if (r.sseAbort) return;
    r.activity ??= { lastUse: this.#now(), terminalsIdle: true, terminalObservedAt: this.#now() };
    this.#startEventStream(id, r);
  }

  async registerReady(
    input: { attemptID: string; token: string; actorUID?: string; listenURL?: string },
    hashToken: (raw: string) => string,
  ): Promise<boolean> {
    const r = this.#attempts.get(input.attemptID);
    const auth = r?.authority;
    if (!r || !auth || !timingSafeEqualString(hashToken(input.token), auth.tokenHash)) return false;
    if (auth.actorUID && (!input.actorUID || input.actorUID !== auth.actorUID)) return false;
    auth.token = input.token;
    const prevURL = r.listenURL;
    if (input.listenURL) {
      const valid = validateLocalListenURL(input.listenURL);
      if (!valid) return false;
      // Only honor 127.0.0.1:<port> in explicit host-local/test mode; in-cluster always uses atenet-router.
      if (!auth.atespace || this.#localLoopbackAllowed()) r.listenURL = valid;
    }
    const alreadyStreaming = Boolean(r.sseAbort && r.connected && prevURL === r.listenURL);
    r.activity ??= { lastUse: this.#now(), terminalsIdle: true, terminalObservedAt: this.#now() };
    if (!alreadyStreaming) this.#startEventStream(input.attemptID, r);
    return true;
  }

  #dispatchSSEBlock(id: string, r: AttemptRecord, block: string) {
    for (const line of block.split("\n")) {
      if (!line.startsWith("data: ")) continue;
      try {
        this.#handleEvent(id, r, JSON.parse(line.slice(6)) as ConnectorMessage);
      } catch {}
    }
  }

  async #pumpSSE(id: string, r: AttemptRecord, body: ReadableStream<Uint8Array>) {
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
          this.#dispatchSSEBlock(id, r, buf.slice(0, idx));
          buf = buf.slice(idx + 2);
        }
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
  }

  #markDisconnected(id: string, r: AttemptRecord) {
    if (!r.connected) return;
    r.connected = false;
    r.sourceReady = false;
    r.channelsReady = false;
    this.#notifyUpdate(id);
    this.#emitConnectivity(id, "disconnected");
  }

  #sleepAbortable(ms: number, signal: AbortSignal) {
    return new Promise<void>((resolve) => {
      const t = setTimeout(resolve, ms);
      t.unref?.();
      signal.addEventListener(
        "abort",
        () => {
          clearTimeout(t);
          resolve();
        },
        { once: true },
      );
    });
  }

  #startEventStream(id: string, r: AttemptRecord) {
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
          await this.#sleepAbortable(backoffMS, abort.signal);
          backoffMS = Math.min(backoffMS * 2, 5_000);
        }
      } finally {
        if (r.sseAbort === abort) {
          delete r.sseAbort;
          this.#markDisconnected(id, r);
          this.#gcAttempt(id);
        }
      }
    })();
  }

  #handleStatusEvent(id: string, r: AttemptRecord, msg: ConnectorMessage) {
    if (msg.phase === "source-ready") {
      r.sourceReady = true;
      r.phase = r.channelsReady ? "ready" : "source-ready";
      this.#emitConnectivity(id, "source-ready");
      void this.#onStatus(id, "source-ready").catch(() => {});
    } else if (msg.phase === "ready") {
      r.sourceReady = true;
      r.channelsReady = true;
      r.phase = "ready";
      this.#emitConnectivity(id, "ready");
      void this.#onStatus(id, "ready").catch(() => {});
    } else if (msg.phase === "failed") {
      void this.#onStatus(id, "failed", msg.error).catch(() => {});
    }
    this.#notifyUpdate(id);
  }

  #handleProcessStateEvent(id: string, msg: ConnectorMessage) {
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

  #handleEvent(id: string, r: AttemptRecord, msg: ConnectorMessage) {
    switch (msg.type) {
      case "hello": {
        const reconnecting = r.processes.size > 0;
        for (const proc of r.processes.values()) proc.output = "";
        r.connected = true;
        r.appChannels = new Set(
          (msg.channels ?? [])
            .filter((c) => c.kind === "app" && isAppProcessName(c.name))
            .map((c) => c.name as string),
        );
        if (reconnecting)
          this.#emitProcess(id, { type: "snapshot", processes: this.processes(id) });
        this.#touch(id);
        this.#emitConnectivity(id, "connected");
        this.#notifyUpdate(id);
        return;
      }
      case "status":
        return this.#handleStatusEvent(id, r, msg);
      case "process-state":
        return this.#handleProcessStateEvent(id, msg);
      case "process-output": {
        if (!msg.process || typeof msg.data !== "string") return;
        const proc = this.#process(id, msg.process);
        if (!proc) return;
        const chunk = Buffer.from(msg.data, "base64").toString("utf8");
        proc.output = trimProcessOutput(proc.output + chunk);
        this.#emitProcess(id, { type: "process-output", process: proc.name, chunk });
        return;
      }
      case "terminal-state": {
        const a = r.activity;
        if (!a) return;
        const { terminalCount: count, terminalBusy: busy } = msg;
        const idle =
          isBoundedInt(count, 128) && isBoundedInt(busy, count) && count === 0 && busy === 0;
        const now = this.#now();
        if (!idle || !a.terminalsIdle) a.lastUse = now;
        a.terminalsIdle = idle;
        a.terminalObservedAt = now;
        this.#scheduleIdleCheck(id);
        return;
      }
      case "command-state": {
        if (isBoundedInt(msg.commandCount, 64)) r.commandCount = msg.commandCount;
        if (typeof msg.data === "string") for (const l of this.#cmdListeners) l(id, msg.data);
      }
    }
  }

  #process(id: string, name: string) {
    const procs = this.#attempt(id).processes;
    let proc = procs.get(name);
    if (!proc) {
      if (procs.size >= 15) return;
      proc = { name, state: "starting", output: "" };
      procs.set(name, proc);
    }
    return proc;
  }

  connected = (id: string) => Boolean(this.#attempts.get(id)?.connected);
  sourceConnected = (id: string) => Boolean(this.#attempts.get(id)?.sourceReady);
  ready = (id: string) => Boolean(this.#attempts.get(id)?.channelsReady);
  hasConnectedAttempts = () => [...this.#attempts.values()].some((r) => r.connected);
  attended = (id: string) =>
    [...this.#sockets.values()].some((s) => s.attemptID === id) ||
    (this.#processListeners.get(id)?.size ?? 0) > 0;
  appChannels = (id: string) => [...(this.#attempts.get(id)?.appChannels ?? [])];
  hasAppChannel = (id: string, name: string) =>
    Boolean(this.#attempts.get(id)?.appChannels.has(name));
  processes = (id: string) => [...(this.#attempts.get(id)?.processes.values() ?? [])];

  use(id: string) {
    if (!this.connected(id)) return false;
    this.#touch(id);
    return true;
  }

  isIdle(id: string, idleMS: number, quietMS = idleMS) {
    const r = this.#attempts.get(id);
    const a = r?.activity;
    return !(
      !r?.connected ||
      !a?.terminalsIdle ||
      (r.commandCount ?? 0) !== 0 ||
      this.#now() - a.terminalObservedAt > 20_000 ||
      this.#now() - a.lastUse < (this.attended(id) ? idleMS : Math.min(quietMS, idleMS)) ||
      r.awakeHTTP > 0
    );
  }

  watchIdle(idleMS: number, quietMS: number, onIdle: (id: string) => Promise<boolean>) {
    this.#idleWatcher = { idleMS, quietMS, onIdle };
    for (const [id, r] of this.#attempts) if (r.connected) this.#scheduleIdleCheck(id);
    return () => {
      this.#idleWatcher = undefined;
      for (const r of this.#attempts.values()) {
        clearTimeout(r.idleTimer);
        delete r.idleTimer;
      }
    };
  }

  readonly processEvents = {
    subscribe: (id: string, accessToken: string, signal?: AbortSignal): Response => {
      if (signal?.aborted) return new Response(null, { status: 499 });
      const enc = new TextEncoder();
      let entry: {
        send: (ev: RuntimeProcessEvent) => void;
        close: () => void;
        accessToken: string;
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
        this.#gcAttempt(id);
      };
      const stream = new ReadableStream<Uint8Array>({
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
            accessToken,
            send: (ev) => enqueue(`data: ${JSON.stringify(ev)}\n\n`),
            close: () => {
              cleanup();
              try {
                controller.close();
              } catch {}
            },
          };
          let set = this.#processListeners.get(id);
          if (!set) {
            set = new Set();
            this.#processListeners.set(id, set);
          }
          set.add(entry);
          entry.send({ type: "snapshot", processes: this.processes(id) });
          const schedulePing = () => {
            if (closed) return;
            heartbeat = setTimeout(() => {
              enqueue(": ping\n\n");
              schedulePing();
            }, 20_000);
            heartbeat.unref?.();
          };
          schedulePing();
          signal?.addEventListener("abort", entry.close, { once: true });
        },
        cancel: cleanup,
      });
      return new Response(stream, {
        headers: {
          "content-type": "text/event-stream",
          "cache-control": "no-store",
        },
      });
    },
  };

  onCommandState(listener: (id: string, data: string) => void) {
    this.#cmdListeners.add(listener);
    return () => void this.#cmdListeners.delete(listener);
  }

  onConnectivityChange(listener: (id: string, ev: RuntimeConnectivityEvent) => void) {
    this.#connListeners.add(listener);
    return () => void this.#connListeners.delete(listener);
  }

  waitForUpdate(id: string, timeoutMS: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.resolve();
    const waiters = this.#attempt(id).updateWaiters;
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", done);
        waiters.delete(done);
        this.#gcAttempt(id);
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
    accessOrOpts?:
      | string
      | {
          headers?: Record<string, string>;
          originScoped?: boolean;
          appAuthorization?: string;
        },
    originScopedArg?: boolean,
  ): Promise<Response> {
    const path = assertSafeChannelAndPath(channel, rawPath);
    const opts:
      | {
          headers?: Record<string, string>;
          originScoped?: boolean;
          appAuthorization?: string;
        }
      | undefined =
      typeof accessOrOpts === "string"
        ? originScopedArg !== undefined
          ? { originScoped: originScopedArg }
          : undefined
        : accessOrOpts;
    const r = this.#attempts.get(id);
    if (!r?.connected) throw new Error("Runtime is not connected");
    const ep = await this.#endpoint(id);
    const prefix = channel === "source" ? "/source" : `/channel/${channel}`;
    const url = `${ep.baseURL}${prefix}${path}`;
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
    const headers: Record<string, string> = {
      ...fwdHeaders,
      ...ep.headers,
      ...(opts?.appAuthorization ? { "X-Kabiro-App-Authorization": opts.appAuthorization } : {}),
    };
    const isAwake = channel === "agent" || isApp;
    if (isAwake) {
      r.awakeHTTP++;
      this.#touch(id);
    }
    try {
      const hasBody = req.method !== "GET" && req.method !== "HEAD";
      const res = await fetch(url, {
        method: req.method,
        headers,
        ...(hasBody ? { body: req.body, duplex: "half" } : {}),
        ...(ep.tls ? { tls: ep.tls } : {}),
        redirect: "manual",
        signal: req.signal,
      });
      if (isApp && typeof accessOrOpts === "string") {
        const reqUrl = kabiroRequestURL(req, process.env["KABIRO_BASE_URL"]);
        const cookiePath = reqUrl.pathname.startsWith(`/runtime/${id}/preview/`)
          ? `/runtime/${id}/preview/${channel}`
          : `/runtime/${id}/${channel}`;
        return scopeAppCookies(res, cookiePath, Boolean(opts?.originScoped));
      }
      return res;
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
    if (!isAppProcessName(ch) || !this.#attempts.get(id)?.appChannels.has(ch))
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
    if (!this.#attempts.get(id)?.connected) throw new Error("Runtime is not connected");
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

  childRequest = (id: string, op: Record<string, string>, timeoutMS = 20_000) =>
    this.parentOperation(
      id,
      { operationId: crypto.randomUUID(), action: op["action"] ?? "", ...op },
      timeoutMS,
    ).then((r) => r.data);

  childOperation = (id: string, op: Record<string, string>) =>
    this.childRequest(id, op).then(() => {});

  #wsPath(channel: string, rawPath: string) {
    const clean = assertSafeChannelAndPath(channel, rawPath);
    if (channel === "terminal") return `/ws/terminal${clean}`;
    if (channel === "language") return `/ws/language${clean}`;
    if (channel === "ssh") return `/ws/ssh${clean}`;
    return `/channel/${channel}${clean}`;
  }

  #bindUpstreamWS(socket: WS, entry: SocketEntry, upstream: WebSocket) {
    entry.upstream = upstream;
    upstream.addEventListener("open", () => {
      if (entry.closed) return void upstream.close();
      for (const frame of entry.pending) upstream.send(frame);
      entry.pending.length = 0;
      entry.pendingBytes = 0;
    });
    upstream.addEventListener("message", (ev) => {
      if (entry.closed) return;
      if (socket.data.channel === "terminal" || socket.data.channel === "ssh")
        this.#touchThrottled(entry.attemptID);
      try {
        if (typeof ev.data === "string") socket.sendText(ev.data);
        else if (ev.data instanceof ArrayBuffer) socket.sendBinary(new Uint8Array(ev.data));
      } catch {
        upstream.close();
      }
    });
    const safeCloseCode = (code: number) =>
      code === 1000 ||
      (code >= 3000 && code <= 4999) ||
      (code >= 1001 && code <= 1003) ||
      (code >= 1007 && code <= 1011)
        ? code
        : 1011;
    const finish = (code: number, reason?: string) => {
      if (entry.closed) return;
      entry.closed = true;
      this.#sockets.delete(socket);
      try {
        socket.close(code, reason || undefined);
      } catch {}
    };
    upstream.addEventListener("close", (ev) => finish(safeCloseCode(ev.code), ev.reason));
    upstream.addEventListener("error", () => {
      try {
        upstream.close();
      } catch {}
      finish(1011, "Runtime WebSocket error");
    });
  }

  open(socket: WS) {
    const { attemptID, channel, path, headers, protocol, accessToken } = socket.data;
    if (!this.#attempts.get(attemptID)?.connected) {
      try {
        socket.close(1011, "Runtime is not connected");
      } catch {}
      return;
    }
    const entry: SocketEntry = {
      upstream: null,
      closed: false,
      attemptID,
      accessToken,
      pending: [],
      pendingBytes: 0,
    };
    this.#sockets.set(socket, entry);
    void (async () => {
      try {
        const wsPath = this.#wsPath(channel, path);
        const ep = await this.#endpoint(attemptID);
        if (entry.closed) return;
        const wsBase = ep.baseURL.replace(/^http(s?):/, "ws$1:");
        const upstream = new WebSocket(`${wsBase}${wsPath}`, {
          headers: {
            ...(headers ?? {}),
            ...ep.headers,
            ...(protocol ? { "sec-websocket-protocol": protocol } : {}),
          },
          ...(ep.tls ? { tls: ep.tls } : {}),
        } as unknown as string[]);
        upstream.binaryType = "arraybuffer";
        this.#bindUpstreamWS(socket, entry, upstream);
        if (channel === "terminal" || channel === "ssh") this.#touch(attemptID);
      } catch {
        entry.closed = true;
        this.#sockets.delete(socket);
        try {
          socket.close(1011, "Runtime WebSocket unavailable");
        } catch {}
      }
    })();
  }

  message(socket: WS, data: string | Buffer) {
    const entry = this.#sockets.get(socket);
    if (!entry || entry.closed) return;
    if (socket.data.channel === "terminal" || socket.data.channel === "ssh")
      this.#touchThrottled(entry.attemptID);
    const frame = typeof data === "string" ? data : new Uint8Array(data);
    if (entry.upstream?.readyState === WebSocket.OPEN) {
      entry.upstream.send(frame);
      return;
    }
    const size = typeof frame === "string" ? Buffer.byteLength(frame) : frame.byteLength;
    if (
      entry.pending.length >= MAX_PENDING_WS_FRAMES ||
      entry.pendingBytes + size > MAX_PENDING_WS_BYTES
    ) {
      this.close(socket);
      try {
        socket.close(1009, "Pending WebSocket buffer limit exceeded");
      } catch {}
      return;
    }
    entry.pending.push(frame);
    entry.pendingBytes += size;
  }

  close(socket: WS) {
    const entry = this.#sockets.get(socket);
    if (!entry) return;
    entry.closed = true;
    entry.pending.length = 0;
    entry.pendingBytes = 0;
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
        try {
          sock.close(1008, "Access revoked");
        } catch {}
      }
    }
    for (const set of [...this.#processListeners.values()]) {
      for (const entry of [...set]) if (match(entry.accessToken)) entry.close();
    }
  }

  revoke(id: string) {
    const r = this.#attempts.get(id);
    if (r) delete r.authority;
    this.suspend(id);
    this.#gcAttempt(id);
  }

  suspend(id: string) {
    const r = this.#attempts.get(id);
    if (!r) return;
    clearTimeout(r.idleTimer);
    delete r.idleTimer;
    r.sseAbort?.abort();
    delete r.sseAbort;
    r.connected = false;
    r.sourceReady = false;
    r.channelsReady = false;
    for (const [sock, entry] of [...this.#sockets]) {
      if (entry.attemptID === id) {
        this.close(sock);
        try {
          sock.close(1012, "Runtime suspended");
        } catch {}
      }
    }
    this.#notifyUpdate(id);
    this.#emitConnectivity(id, "disconnected");
    this.#gcAttempt(id);
  }

  stop(id: string) {
    this.revoke(id);
  }

  closeAll() {
    for (const id of [...this.#attempts.keys()]) this.stop(id);
  }
}
