import { z } from "zod";
import { createPendingRpcMap } from "./frame-transport";

export const SUBSTRATE_CONTROL_DEFAULTS = {
  bridge: "/usr/local/bin/kabiro-substrate-control",
  endpoint: "api.ate-system.svc:443",
  caFile: "/run/kabiro/substrate-control/ca.pem",
  tokenFile: "/run/kabiro/substrate-control/token",
  provisionerTokenFile: "/run/kabiro/substrate-provisioner/token",
  routerURL: "wss://atenet-router.ate-system.svc",
  routerCredentialFile: "/run/kabiro/substrate-control/credential-bundle.pem",
} as const;

export const routerURLSchema = z.url().refine((v) => {
  const u = new URL(v);
  return (
    u.protocol === "wss:" && u.pathname === "/" && !(u.username || u.password || u.search || u.hash)
  );
});

export const substrateConnection = z.strictObject({
  bridge: z.string().startsWith("/"),
  endpoint: z.string().min(1),
  caFile: z.string().startsWith("/"),
  tokenFile: z.string().startsWith("/"),
});
export type SubstrateConnection = z.infer<typeof substrateConnection>;
export type NativeRuntime = z.infer<typeof nativeRuntime>;

export class SubstrateRPCError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}
export const isSubstrateRPCError = (error: unknown, code?: string): error is SubstrateRPCError =>
  error instanceof SubstrateRPCError && (code === undefined || error.code === code);

type SubstrateCallOptions = { signal?: AbortSignal | undefined; timeoutMs?: number | undefined };
export type SubstrateCall = (
  method: string,
  request: unknown,
  options?: SubstrateCallOptions,
) => Promise<unknown>;

const DEFAULT_RPC_TIMEOUT_MS = 180_000;
const LIFECYCLE_RPC_TIMEOUT_MS = 10 * 60_000;

function clampTimeoutMs(method: string, requested?: number): number {
  const fallback =
    method === "SuspendActor" || method === "ResumeActor"
      ? LIFECYCLE_RPC_TIMEOUT_MS
      : DEFAULT_RPC_TIMEOUT_MS;
  if (requested === undefined || !Number.isFinite(requested) || requested <= 0) return fallback;
  return Math.max(1_000, Math.min(Math.round(requested), LIFECYCLE_RPC_TIMEOUT_MS));
}

function abortError(signal: AbortSignal, method: string): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new Error(
        typeof signal.reason === "string" && signal.reason
          ? signal.reason
          : `Native control RPC ${method} was aborted`,
      );
}

async function readTextStream(stream: unknown, onChunk: (chunk: string) => boolean) {
  if (!stream || typeof stream === "number") return;
  const reader = (stream as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done || !onChunk(decoder.decode(value, { stream: true }))) return;
    }
  } catch {
    /* Ignore stream teardown errors during bridge shutdown. */
  }
}

class PersistentSubstrateBridge {
  readonly #bridge: string;
  readonly #pending = createPendingRpcMap<unknown>();
  readonly #onClose: () => void;
  #child: ReturnType<typeof Bun.spawn> | null = null;
  #stderr = "";
  #closed = false;

  constructor(bridge: string, onClose: () => void) {
    this.#bridge = bridge;
    this.#onClose = onClose;
  }

  #ensureStarted() {
    if (this.#child) return this.#child;
    const child = Bun.spawn([this.#bridge], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin" },
    });
    this.#child = child;
    void readTextStream(child.stderr, (c) => {
      if (this.#stderr.length < 4096) this.#stderr += c;
      return true;
    });
    void this.#readStdout(child.stdout);
    void child.exited.then((exit) => {
      if (this.#child === child) this.#child = null;
      this.#pending.failAll(
        new Error(
          `Native persistent control bridge exited (${exit}): ${this.#stderr.slice(0, 300)}`,
        ),
      );
      this.#onClose();
    });
    return child;
  }

  async #readStdout(stream: unknown) {
    let buffer = "";
    await readTextStream(stream, (chunk) => {
      buffer += chunk;
      if (buffer.length > 4 << 20) {
        this.close();
        return false;
      }
      for (let nl = buffer.indexOf("\n"); nl !== -1; nl = buffer.indexOf("\n")) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (line) this.#handleLine(line);
      }
      return true;
    });
    if (buffer.trim()) this.#handleLine(buffer.trim());
  }

  #handleLine(line: string) {
    let frame: { id?: unknown; result?: unknown; error?: { code?: unknown; message?: unknown } };
    try {
      frame = JSON.parse(line) as typeof frame;
    } catch {
      this.#pending.failAll(new Error("Native control bridge emitted an invalid frame"));
      return this.close();
    }
    if (
      !frame ||
      typeof frame !== "object" ||
      (frame.error !== undefined &&
        (!frame.error ||
          typeof frame.error.code !== "string" ||
          typeof frame.error.message !== "string"))
    ) {
      this.#pending.failAll(new Error("Native control bridge emitted an unexpected frame"));
      return this.close();
    }
    if (typeof frame.id !== "string" || !frame.id) {
      if (frame.error) return;
      this.#pending.failAll(new Error("Native control bridge emitted an unexpected frame"));
      return this.close();
    }
    const entry = this.#pending.take(frame.id);
    if (!entry) return;
    if (frame.error)
      entry.reject(
        new SubstrateRPCError(frame.error.code as string, frame.error.message as string),
      );
    else entry.resolve(frame.result);
  }

  call(
    connection: Omit<SubstrateConnection, "bridge">,
    method: string,
    request: unknown,
    options?: SubstrateCallOptions,
  ): Promise<unknown> {
    if (this.#closed) return Promise.reject(new Error("Native control bridge is closed"));
    const signal = options?.signal;
    if (signal?.aborted) return Promise.reject(abortError(signal, method));
    const stdin = this.#ensureStarted().stdin;
    if (!stdin || typeof stdin === "number")
      return Promise.reject(new Error("Native control bridge stdin is unavailable"));
    const id = crypto.randomUUID();
    const timeoutMs = clampTimeoutMs(method, options?.timeoutMs);
    const entry = this.#pending.add(
      id,
      undefined,
      timeoutMs + 5_000,
      `Native control RPC ${method} timed out`,
    );
    if (signal) {
      const onAbort = () => {
        if (!this.#closed)
          try {
            stdin.write(`${JSON.stringify({ id, cancel: true })}\n`);
            void stdin.flush();
          } catch {
            /* tearing down */
          }
        this.#pending.cancel(id, abortError(signal, method), entry);
      };
      signal.addEventListener("abort", onAbort, { once: true });
      void entry.promise.then(
        () => signal.removeEventListener("abort", onAbort),
        () => signal.removeEventListener("abort", onAbort),
      );
    }
    try {
      stdin.write(`${JSON.stringify({ id, timeoutMs, ...connection, method, request })}\n`);
      void stdin.flush();
    } catch (cause) {
      this.#pending.cancel(id, cause instanceof Error ? cause : new Error(String(cause)), entry);
    }
    return entry.promise;
  }

  close() {
    if (this.#closed) return;
    this.#closed = true;
    const child = this.#child;
    this.#child = null;
    if (child) {
      try {
        if (child.stdin && typeof child.stdin !== "number") child.stdin.end();
      } catch {
        /* closed */
      }
      if (child.exitCode === null) {
        child.kill("SIGTERM");
        const t = setTimeout(() => {
          if (child.exitCode === null) child.kill("SIGKILL");
        }, 5_000);
        t.unref();
        void child.exited.finally(() => clearTimeout(t));
      }
    }
    this.#pending.failAll(new Error("Native control bridge closed"));
  }
}

const persistentBridges = new Map<string, PersistentSubstrateBridge>();
let exitHookRegistered = false;

export function closePersistentSubstrateBridges() {
  for (const [key, bridge] of persistentBridges) {
    persistentBridges.delete(key);
    bridge.close();
  }
}

export function createPersistentSubstrateControl(
  configuration: SubstrateConnection,
): SubstrateCall {
  const { bridge, ...connection } = substrateConnection.parse(configuration);
  return (method, request, options) => {
    let instance = persistentBridges.get(bridge);
    if (!instance) {
      if (!exitHookRegistered) {
        exitHookRegistered = true;
        process.once("exit", () => closePersistentSubstrateBridges());
      }
      instance = new PersistentSubstrateBridge(bridge, () => {
        if (persistentBridges.get(bridge) === instance) persistentBridges.delete(bridge);
      });
      persistentBridges.set(bridge, instance);
    }
    return instance.call(connection, method, request, options);
  };
}

export const nativeRuntime = z.object({
  sandboxClass: z.enum(["gvisor", "microvm"]),
  version: z.object({
    schemaVersion: z.literal("v1"),
    attributes: z.array(z.object({ key: z.string(), value: z.string() })).min(1),
  }),
});

type NativeResourceRef = { atespace: string; name: string };
type NativeMetadata = {
  name: string;
  atespace?: string | undefined;
  uid: string;
  version: string;
  createTime: string;
};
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
type NativeEgressRule = { tlsPassthrough: { hostnames: string[]; ports: { numbers: number[] } } };
type NativeSuspendMode = "DURABILITY_MODE_ASYNCHRONOUS" | "DURABILITY_MODE_SYNCHRONOUS";
type CreateActorInput = {
  metadata: NativeResourceRef;
  actorTemplate: NativeResourceRef;
  workerSelector?: { matchLabels: Record<string, string> } | undefined;
};
type DeleteResourceOptions = SubstrateCallOptions & {
  uid?: string | undefined;
  version?: string | undefined;
  throwOnError?: boolean | undefined;
};
type DeleteActorOptions = DeleteResourceOptions & {
  onObserved?: ((actor: NativeActor) => Promise<void>) | undefined;
};

export const isNativeActor = (v: unknown): v is NativeActor =>
  typeof v === "object" &&
  v !== null &&
  typeof (v as NativeActor).metadata?.uid === "string" &&
  typeof (v as NativeActor).status?.state === "string";

const unwrapNativeActor = (res: unknown): NativeActor | null => {
  const raw =
    res && typeof res === "object" && "actor" in res ? (res as { actor?: unknown }).actor : res;
  return isNativeActor(raw) ? raw : null;
};

export type SubstrateControl = {
  readonly call: SubstrateCall;
  ensureAtespace(
    name: string,
    editorPrincipal: string,
    options?: SubstrateCallOptions,
  ): Promise<void>;
  ensureActorTemplateExists(
    actorTemplate: Record<string, unknown>,
    options?: SubstrateCallOptions,
  ): Promise<void>;
  deleteActorTemplate(ref: NativeResourceRef, options?: DeleteResourceOptions): Promise<boolean>;
  getActor(ref: NativeResourceRef, options?: SubstrateCallOptions): Promise<NativeActor | null>;
  ensureActor(
    ref: NativeResourceRef,
    actor: CreateActorInput,
    options?: SubstrateCallOptions,
  ): Promise<NativeActor>;
  resumeActor(ref: NativeResourceRef, options?: SubstrateCallOptions): Promise<NativeActor | null>;
  suspendActor(
    ref: NativeResourceRef,
    mode?: NativeSuspendMode,
    options?: SubstrateCallOptions,
  ): Promise<NativeActor | null>;
  deleteActor(ref: NativeResourceRef, options?: DeleteActorOptions): Promise<boolean>;
  ensureActorEgressPolicy(
    ref: NativeResourceRef,
    rules: NativeEgressRule[],
    options?: SubstrateCallOptions,
  ): Promise<void>;
};

async function optionalRPC<T>(
  call: SubstrateCall,
  method: string,
  request: unknown,
  options?: SubstrateCallOptions,
): Promise<T | null> {
  try {
    return (await call(method, request, options)) as T;
  } catch (e) {
    if (isSubstrateRPCError(e, "NotFound")) return null;
    throw e;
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
  } catch (e) {
    if (!isSubstrateRPCError(e, "AlreadyExists")) throw e;
  }
}

async function directDelete(
  call: SubstrateCall,
  deleteMethod: string,
  req: Record<string, unknown>,
  options?: DeleteResourceOptions,
): Promise<boolean> {
  const rpcOpts =
    options?.signal || options?.timeoutMs !== undefined
      ? { signal: options.signal, timeoutMs: options.timeoutMs }
      : undefined;
  const payload =
    options?.uid && options.version
      ? { ...req, options: { uid: options.uid, version: options.version } }
      : req;
  try {
    await call(deleteMethod, payload, rpcOpts);
    return true;
  } catch (cause) {
    if (isSubstrateRPCError(cause, "NotFound")) return true;
    if (options?.throwOnError) throw cause;
    return false;
  }
}

export function createSubstrateControl(call: SubstrateCall): SubstrateControl {
  return {
    call,
    async ensureAtespace(name, editorPrincipal, options) {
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
    ensureActorTemplateExists: (actorTemplate, options) =>
      idempotentCreate(call, "CreateActorTemplate", { actorTemplate }, options),
    deleteActorTemplate: (ref, options) =>
      directDelete(call, "DeleteActorTemplate", { actorTemplate: ref }, options),
    getActor: (ref, options) => optionalRPC<NativeActor>(call, "GetActor", { actor: ref }, options),
    async ensureActor(ref, actor, options) {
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
    resumeActor: async (ref, options) =>
      unwrapNativeActor(await call("ResumeActor", { actor: ref }, options)),
    suspendActor: async (ref, mode = "DURABILITY_MODE_ASYNCHRONOUS", options) =>
      unwrapNativeActor(await call("SuspendActor", { actor: ref, options: { mode } }, options)),
    deleteActor: (ref, options) => directDelete(call, "DeleteActor", { actor: ref }, options),
    ensureActorEgressPolicy: (ref, rules, options) =>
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
