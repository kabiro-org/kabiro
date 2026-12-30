import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Concrete process boundary to the official generated gRPC client.
export const SUBSTRATE_CONTROL_DEFAULTS = {
  bridge: "/usr/local/bin/kabiro-substrate-control",
  endpoint: "api.ate-system.svc:443",
  caFile: "/run/kabiro/substrate-control/ca.pem",
  tokenFile: "/run/kabiro/substrate-control/token",
  provisionerTokenFile: "/run/kabiro/substrate-provisioner/token",
  routerURL: "wss://atenet-router.ate-system.svc",
  routerCredentialFile: "/run/kabiro/substrate-control/credential-bundle.pem",
} as const;

export type SubstrateConnection = {
  bridge: string;
  endpoint: string;
  caFile: string;
  tokenFile: string;
};

export type NativeRuntime = {
  sandboxClass: "gvisor" | "microvm";
  version: {
    schemaVersion: "v1";
    attributes: Array<{ key: string; value: string }>;
  };
};

export class SubstrateRPCError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const isSubstrateRPCError = (error: unknown, code?: string): error is SubstrateRPCError =>
  error instanceof SubstrateRPCError && (code === undefined || error.code === code);

type SubstrateCallOptions = {
  signal?: AbortSignal | undefined;
  timeoutMs?: number | undefined;
};

export const PASSIVE_RPC_TIMEOUT_MS = 5_000;

export type SubstrateCall = (
  method: string,
  request: unknown,
  options?: SubstrateCallOptions,
) => Promise<unknown>;

const [DEFAULT_RPC_TIMEOUT_MS, LIFECYCLE_RPC_TIMEOUT_MS, BRIDGE_TIMEOUT_HEADROOM_MS] = [
  180_000,
  10 * 60_000,
  5_000,
];

function clampTimeoutMs(method: string, requested?: number): number {
  const def =
    method === "SuspendActor" || method === "ResumeActor"
      ? LIFECYCLE_RPC_TIMEOUT_MS
      : DEFAULT_RPC_TIMEOUT_MS;
  return requested && Number.isFinite(requested) && requested > 0
    ? Math.max(1_000, Math.min(Math.round(requested), LIFECYCLE_RPC_TIMEOUT_MS))
    : def;
}

class PersistentSubstrateBridge {
  readonly #bridge: string;
  #sockDir: string | null = null;
  #sock = "";
  readonly #onClose: () => void;
  #child: ReturnType<typeof Bun.spawn> | null = null;
  #ready: Promise<void> | null = null;
  #stderr = "";
  #closed = false;
  #closing: Promise<void> | undefined;

  constructor(bridge: string, onClose: () => void) {
    this.#bridge = bridge;
    this.#onClose = onClose;
  }

  #removeSockDir() {
    if (!this.#sockDir) return;
    rmSync(this.#sockDir, { recursive: true, force: true });
    this.#sockDir = null;
    this.#sock = "";
  }

  #ensureReady() {
    if (this.#ready) return this.#ready;
    if (!this.#sockDir) {
      const dir = mkdtempSync(join(tmpdir(), "ksc-"));
      chmodSync(dir, 0o700);
      this.#sockDir = dir;
      this.#sock = join(dir, "rpc.sock");
    }
    const child = Bun.spawn([this.#bridge, this.#sock], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin" },
    });
    this.#child = child;
    void (async () => {
      const reader = child.stderr.getReader();
      const decoder = new TextDecoder();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          this.#stderr = (this.#stderr + decoder.decode(value, { stream: true })).slice(-4096);
        }
      } finally {
        reader.releaseLock();
      }
    })().catch(() => {});
    const exited = child.exited.then((code) => {
      if (this.#child === child) {
        this.#child = null;
        this.#ready = null;
      }
      this.#removeSockDir();
      this.#onClose();
      return code;
    });
    const reader = child.stdout.getReader();
    const waitReady = (async () => {
      let buf = "";
      const dec = new TextDecoder();
      while (!buf.includes("\n")) {
        const { done, value } = await reader.read();
        if (done) throw new Error(`Native control bridge exited: ${this.#stderr.slice(0, 300)}`);
        buf += dec.decode(value, { stream: true });
      }
      await reader.cancel().catch(() => {});
    })();
    let startTimer: ReturnType<typeof setTimeout> | undefined;
    const startTimeout = new Promise<never>((_, reject) => {
      startTimer = setTimeout(
        () => reject(new Error("Native control bridge timed out starting")),
        10_000,
      );
      startTimer.unref?.();
    });
    this.#ready = Promise.race([
      waitReady,
      exited.then((code) => {
        throw new Error(`Native control bridge exited (${code}): ${this.#stderr.slice(0, 300)}`);
      }),
      startTimeout,
    ])
      .finally(() => clearTimeout(startTimer))
      .catch((err) => {
        void this.close();
        throw err;
      });
    return this.#ready;
  }

  async call(
    connection: Omit<SubstrateConnection, "bridge">,
    method: string,
    request: unknown,
    options?: SubstrateCallOptions,
  ): Promise<unknown> {
    if (this.#closed) throw new Error("Native control bridge is closed");
    options?.signal?.throwIfAborted();
    const ready = this.#ensureReady();
    if (options?.signal) {
      const sig = options.signal;
      await Promise.race([
        ready,
        new Promise<never>((_, reject) => {
          const onAbort = () =>
            reject(sig.reason instanceof Error ? sig.reason : new Error(`RPC ${method} aborted`));
          if (sig.aborted) return onAbort();
          sig.addEventListener("abort", onAbort, { once: true });
          void ready.finally(() => sig.removeEventListener("abort", onAbort));
        }),
      ]);
    } else await ready;
    const timeoutMs = clampTimeoutMs(method, options?.timeoutMs);
    const timeout = AbortSignal.timeout(timeoutMs + BRIDGE_TIMEOUT_HEADROOM_MS);
    const signal = options?.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    const res = await fetch("http://localhost/rpc", {
      unix: this.#sock,
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ timeoutMs, ...connection, method, request }),
      signal,
    } as RequestInit & { unix: string });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`Native control bridge HTTP ${res.status}`);
    }
    const frame = (await res.json()) as {
      result?: unknown;
      error?: { code: string; message: string };
    };
    if (frame.error) throw new SubstrateRPCError(frame.error.code, frame.error.message);
    return frame.result;
  }

  close() {
    if (this.#closing) return this.#closing;
    this.#closed = true;
    const child = this.#child;
    this.#child = null;
    this.#ready = null;
    if (child) {
      try {
        if (child.stdin && typeof child.stdin !== "number") child.stdin.end();
      } catch {}
      if (child.exitCode === null) {
        child.kill("SIGTERM");
      }
    }
    this.#closing = (async () => {
      if (child) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            child.exited,
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, 2_000);
            }),
          ]);
          if (child.exitCode === null) child.kill("SIGKILL");
          await child.exited;
        } finally {
          clearTimeout(timer);
        }
      }
      this.#removeSockDir();
      this.#onClose();
    })();
    return this.#closing;
  }
}

const persistentBridges = new Map<string, PersistentSubstrateBridge>();
let exitHookRegistered = false;

export async function closePersistentSubstrateBridges(): Promise<void> {
  await Promise.all([...persistentBridges.values()].map((bridge) => bridge.close()));
}

function persistentBridgeFor(path: string) {
  let instance = persistentBridges.get(path);
  if (!instance) {
    if (!exitHookRegistered) {
      exitHookRegistered = true;
      process.once("exit", closePersistentSubstrateBridges);
    }
    instance = new PersistentSubstrateBridge(path, () => {
      if (persistentBridges.get(path) === instance) persistentBridges.delete(path);
    });
    persistentBridges.set(path, instance);
  }
  return instance;
}

type NativeResourceRef = { atespace: string; name: string };
type NativeMetadata = {
  name: string;
  atespace?: string | undefined;
  uid: string;
  version: string;
  createTime: string;
};
type NativeActorTemplate = { metadata: NativeMetadata; [key: string]: unknown };

export type NativeActor = {
  metadata: NativeMetadata;
  actorTemplate: NativeResourceRef;
  workerSelector?: { matchLabels: Record<string, string> } | undefined;
  status: {
    state: string;
    assignedNode?: string | undefined;
    crash?: { message: string; crashTime?: string | undefined } | undefined;
    lastAssignedGeneration?: number | undefined;
    snapshots?: unknown[] | undefined;
    workerAssignment?: { sandboxRuntime: NativeRuntime; [key: string]: unknown } | undefined;
  };
};

type NativeEgressRule = {
  tlsPassthrough: { hostnames: string[]; ports: { numbers: number[] } };
};
type NativeSuspendMode = "DURABILITY_MODE_ASYNCHRONOUS" | "DURABILITY_MODE_SYNCHRONOUS";
type CreateActorInput = {
  metadata: NativeResourceRef;
  actorTemplate: NativeResourceRef;
  workerSelector?: { matchLabels: Record<string, string> } | undefined;
};
type DeleteResourceOptions = SubstrateCallOptions & {
  uid?: string | undefined;
  throwOnError?: boolean | undefined;
};

export const isNativeActor = (value: unknown): value is NativeActor =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as NativeActor).metadata?.uid === "string" &&
  typeof (value as NativeActor).status?.state === "string";

const unwrapNativeActor = (response: unknown): NativeActor | null => {
  const raw =
    response && typeof response === "object" && "actor" in response
      ? (response as { actor?: unknown }).actor
      : response;
  return isNativeActor(raw) ? raw : null;
};

async function optionalRPC<T>(
  call: SubstrateCall,
  method: string,
  request: unknown,
  options?: SubstrateCallOptions,
): Promise<T | null> {
  try {
    return (await call(method, request, options)) as T;
  } catch (error) {
    if (isSubstrateRPCError(error, "NotFound")) return null;
    throw error;
  }
}

async function idempotentCreate(
  call: SubstrateCall,
  method: string,
  request: unknown,
  options?: SubstrateCallOptions,
): Promise<void> {
  try {
    await call(method, request, options);
  } catch (error) {
    if (!isSubstrateRPCError(error, "AlreadyExists")) throw error;
  }
}

async function deleteResource<T extends { metadata?: { uid?: unknown; version?: unknown } }>(
  call: SubstrateCall,
  getMethod: string,
  deleteMethod: string,
  req: Record<string, unknown>,
  options?: DeleteResourceOptions,
): Promise<boolean> {
  const rpcOpts =
    options?.signal || options?.timeoutMs !== undefined
      ? { signal: options.signal, timeoutMs: options.timeoutMs }
      : undefined;
  try {
    const existing = await optionalRPC<T>(call, getMethod, req, rpcOpts);
    if (!existing) return true;
    const meta = existing.metadata;
    if (typeof meta?.uid !== "string" || typeof meta?.version !== "string") return false;
    if (options?.uid && meta.uid !== options.uid) return true;
    await call(
      deleteMethod,
      { ...req, options: { uid: meta.uid, version: meta.version } },
      rpcOpts,
    );
    return true;
  } catch (cause) {
    if (isSubstrateRPCError(cause, "NotFound")) return true;
    if (options?.throwOnError) throw cause;
    return false;
  }
}

export function createSubstrateControl(input: SubstrateCall | SubstrateConnection) {
  const call: SubstrateCall =
    typeof input === "function"
      ? input
      : (() => {
          const { bridge, ...connection } = input;
          if (!bridge.startsWith("/") || !connection.endpoint)
            throw new Error("Invalid Substrate control connection");
          return (method, request, options) =>
            persistentBridgeFor(bridge).call(connection, method, request, options);
        })();
  return {
    call,
    async ensureAtespace(name: string, editorPrincipal: string, options?: SubstrateCallOptions) {
      await idempotentCreate(call, "CreateAtespace", { atespace: { metadata: { name } } }, options);
      await idempotentCreate(
        call,
        "CreateAtespaceAccessPolicy",
        {
          atespace: { name },
          accessPolicy: {
            metadata: { name: "default" },
            bindings: [{ role: "editor", members: [editorPrincipal] }],
          },
        },
        options,
      );
    },
    ensureActorTemplateExists: (
      actorTemplate: Record<string, unknown>,
      options?: SubstrateCallOptions,
    ) => idempotentCreate(call, "CreateActorTemplate", { actorTemplate }, options),
    deleteActorTemplate: (ref: NativeResourceRef, options?: DeleteResourceOptions) =>
      deleteResource<NativeActorTemplate>(
        call,
        "GetActorTemplate",
        "DeleteActorTemplate",
        { actorTemplate: ref },
        options,
      ),
    getActor: (ref: NativeResourceRef, options?: SubstrateCallOptions) =>
      optionalRPC<NativeActor>(
        call,
        "GetActor",
        { actor: ref },
        { timeoutMs: PASSIVE_RPC_TIMEOUT_MS, ...options },
      ),
    async listActors(atespace: string, options?: SubstrateCallOptions) {
      const actors: NativeActor[] = [];
      let pageToken = "";
      do {
        options?.signal?.throwIfAborted();
        const page = (await call(
          "ListActors",
          { atespace, options: { pageSize: 1_000, pageToken } },
          { timeoutMs: PASSIVE_RPC_TIMEOUT_MS, ...options },
        )) as { actors?: NativeActor[]; nextPageToken?: string };
        actors.push(...(page.actors ?? []));
        pageToken = page.nextPageToken ?? "";
      } while (pageToken);
      return actors;
    },
    ensureActor: async (
      ref: NativeResourceRef,
      actor: CreateActorInput,
      options?: SubstrateCallOptions,
    ) => {
      options?.signal?.throwIfAborted();
      try {
        return (await call("CreateActor", { actor }, options)) as NativeActor;
      } catch (error) {
        if (isSubstrateRPCError(error, "AlreadyExists")) {
          const existing = await optionalRPC<NativeActor>(
            call,
            "GetActor",
            { actor: ref },
            options,
          );
          if (existing) return existing;
        }
        throw error;
      }
    },
    resumeActor: async (ref: NativeResourceRef, options?: SubstrateCallOptions) =>
      unwrapNativeActor(await call("ResumeActor", { actor: ref }, options)),
    suspendActor: async (
      ref: NativeResourceRef,
      mode: NativeSuspendMode = "DURABILITY_MODE_ASYNCHRONOUS",
      options?: SubstrateCallOptions,
    ) => unwrapNativeActor(await call("SuspendActor", { actor: ref, options: { mode } }, options)),
    deleteActor: (ref: NativeResourceRef, options?: DeleteResourceOptions) =>
      deleteResource<NativeActor>(call, "GetActor", "DeleteActor", { actor: ref }, options),
    ensureActorEgressPolicy: (
      ref: NativeResourceRef,
      rules: NativeEgressRule[],
      options?: SubstrateCallOptions,
    ) =>
      idempotentCreate(
        call,
        "CreateActorEgressPolicy",
        {
          actor: ref,
          egressPolicy: { metadata: { atespace: ref.atespace, name: "default" }, rules },
        },
        options,
      ),
  };
}

export type SubstrateControl = ReturnType<typeof createSubstrateControl>;

export type NativeArchitecture = "amd64" | "arm64";

export function nativeRuntimeArchitecture(runtime: {
  version: { attributes: readonly { key: string; value: string }[] };
}): NativeArchitecture {
  const attributes = runtime.version.attributes.filter((item) => item.key === "architecture");
  const value = attributes.length === 1 ? attributes[0]?.value : undefined;
  if (value !== "amd64" && value !== "arm64")
    throw Error("Native runtime requires exactly one supported architecture attribute");
  return value;
}
