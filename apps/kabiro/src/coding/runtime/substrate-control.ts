import { z } from "zod";
import { createPendingRpcMap } from "./frame-transport";

// Concrete process boundary to the official generated gRPC client. Vendor
// protobuf types stay here, never in the Workspace/Attempt domain.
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

type SubstrateCallOptions = {
  signal?: AbortSignal | undefined;
  timeoutMs?: number | undefined;
};

export type SubstrateCall = (
  method: string,
  request: unknown,
  options?: SubstrateCallOptions,
) => Promise<unknown>;

const DEFAULT_RPC_TIMEOUT_MS = 180_000;
const LIFECYCLE_RPC_TIMEOUT_MS = 10 * 60_000;
const MIN_RPC_TIMEOUT_MS = 1_000;
const BRIDGE_TIMEOUT_HEADROOM_MS = 5_000;

function substrateMethodTimeoutMs(method: string): number {
  return method === "SuspendActor" || method === "ResumeActor" || method === "CreateTag"
    ? LIFECYCLE_RPC_TIMEOUT_MS
    : DEFAULT_RPC_TIMEOUT_MS;
}

function clampTimeoutMs(method: string, requested?: number): number {
  if (requested === undefined || !Number.isFinite(requested) || requested <= 0)
    return substrateMethodTimeoutMs(method);
  return Math.max(MIN_RPC_TIMEOUT_MS, Math.min(Math.round(requested), LIFECYCLE_RPC_TIMEOUT_MS));
}

function abortError(signal: AbortSignal, method: string): Error {
  const reason = signal.reason;
  if (reason instanceof Error) return reason;
  return new Error(
    typeof reason === "string" && reason ? reason : `Native control RPC ${method} was aborted`,
  );
}

async function readTextStream(stream: unknown, onChunk: (chunk: string) => boolean) {
  if (!stream || typeof stream === "number") return;
  const reader = (stream as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!onChunk(decoder.decode(value, { stream: true }))) return;
    }
  } catch {
    // Ignore stream teardown errors during bridge shutdown.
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
      // Do not hand Forgejo, model or human credentials to the bridge.
      env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin" },
    });
    this.#child = child;
    void readTextStream(child.stderr, (chunk) => {
      if (this.#stderr.length < 4096) this.#stderr += chunk;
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
    const tail = buffer.trim();
    if (tail) this.#handleLine(tail);
  }

  #handleLine(line: string) {
    let frame: { id?: unknown; result?: unknown; error?: { code?: unknown; message?: unknown } };
    try {
      frame = JSON.parse(line) as typeof frame;
    } catch {
      this.#pending.failAll(new Error("Native control bridge emitted an invalid frame"));
      this.close();
      return;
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
      this.close();
      return;
    }
    if (typeof frame.id !== "string" || !frame.id) {
      // An ID-less error frame (e.g. a decode error) must not kill unrelated in-flight RPCs.
      if (frame.error) return;
      this.#pending.failAll(new Error("Native control bridge emitted an unexpected frame"));
      this.close();
      return;
    }
    const entry = this.#pending.take(frame.id);
    if (!entry) return;
    if (frame.error) {
      entry.reject(
        new SubstrateRPCError(frame.error.code as string, frame.error.message as string),
      );
      return;
    }
    entry.resolve(frame.result);
  }

  #sendCancel(id: string) {
    const stdin = this.#child?.stdin;
    if (this.#closed || !stdin || typeof stdin === "number") return;
    try {
      stdin.write(`${JSON.stringify({ id, cancel: true })}\n`);
      void stdin.flush();
    } catch {
      // Ignore cancel write failures when bridge is already tearing down.
    }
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
    const child = this.#ensureStarted();
    const stdin = child.stdin;
    if (!stdin || typeof stdin === "number")
      return Promise.reject(new Error("Native control bridge stdin is unavailable"));
    const id = crypto.randomUUID();
    const timeoutMs = clampTimeoutMs(method, options?.timeoutMs);
    const entry = this.#pending.add(
      id,
      undefined,
      timeoutMs + BRIDGE_TIMEOUT_HEADROOM_MS,
      `Native control RPC ${method} timed out`,
    );
    const onAbort = signal
      ? () => {
          this.#sendCancel(id);
          this.#pending.cancel(id, abortError(signal, method), entry);
        }
      : undefined;
    if (signal && onAbort) {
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
        // Ignore already-closed stdin.
      }
      if (child.exitCode === null) {
        child.kill("SIGTERM");
        const killTimer = setTimeout(() => {
          if (child.exitCode === null) child.kill("SIGKILL");
        }, 5_000);
        killTimer.unref();
        void child.exited.finally(() => clearTimeout(killTimer));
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

function persistentBridgeFor(path: string) {
  let instance = persistentBridges.get(path);
  if (!instance) {
    if (!exitHookRegistered) {
      exitHookRegistered = true;
      process.once("exit", () => closePersistentSubstrateBridges());
    }
    instance = new PersistentSubstrateBridge(path, () => {
      if (persistentBridges.get(path) === instance) persistentBridges.delete(path);
    });
    persistentBridges.set(path, instance);
  }
  return instance;
}

/**
 * Multiplexes Substrate control-plane RPCs over a single persistent
 * `kabiro-substrate-control` process with pooled HTTP/2 gRPC channels.
 */
export function createPersistentSubstrateControl(
  configuration: SubstrateConnection,
): SubstrateCall {
  const { bridge, ...connection } = substrateConnection.parse(configuration);
  return (method, request, options) =>
    persistentBridgeFor(bridge).call(connection, method, request, options);
}

export const nativeRuntime = z.object({
  sandboxClass: z.enum(["gvisor", "microvm"]),
  version: z.object({
    schemaVersion: z.literal("v1"),
    attributes: z.array(z.object({ key: z.string(), value: z.string() })).min(1),
  }),
});

type NativeResourceRef = {
  atespace: string;
  name: string;
};

type NativeMetadata = {
  name: string;
  atespace?: string | undefined;
  uid: string;
  version: string;
  createTime: string;
};

type NativeActorTemplate = {
  metadata: NativeMetadata;
  [key: string]: unknown;
};

type NativeSnapshot = {
  uuid: string;
  generation: number;
  owner?: string | undefined;
  fidelity?: string | undefined;
  actorTemplateUid?: string | undefined;
  locality?: string | undefined;
  durableSnapshot?:
    | {
        state: string;
        object?: { snapshotUri: string } | undefined;
      }
    | undefined;
  sandboxRuntime?: NativeRuntime | undefined;
};

type NativeTagScope = "TAG_SCOPE_ATESPACE" | "TAG_SCOPE_PUBLISHED";

export type NativeTag = {
  metadata: NativeMetadata;
  scope: NativeTagScope;
  sourceActor: NativeResourceRef;
  status?:
    | {
        snapshot?: NativeSnapshot | undefined;
        actorTemplateUid?: string | undefined;
      }
    | undefined;
};

export type NativeActor = {
  metadata: NativeMetadata;
  actorTemplate: NativeResourceRef;
  workerSelector?: { matchLabels: Record<string, string> } | undefined;
  sourceTag?: NativeResourceRef | undefined;
  status: {
    state: string;
    // A suspended Actor can release its worker assignment while its checkpoint
    // remains attached to this node. Absence of the assignment is not detach.
    assignedNode?: string | undefined;
    crash?: { message: string; crashTime?: string | undefined } | undefined;
    lastAssignedGeneration?: number | undefined;
    snapshots?: NativeSnapshot[] | undefined;
    workerAssignment?: { sandboxRuntime: NativeRuntime; [key: string]: unknown } | undefined;
  };
};

type NativeEgressRule = {
  tlsPassthrough: {
    hostnames: string[];
    ports: { numbers: number[] };
  };
};

type NativeSuspendMode = "DURABILITY_MODE_ASYNCHRONOUS" | "DURABILITY_MODE_SYNCHRONOUS";

type CreateActorInput = {
  metadata: NativeResourceRef;
  actorTemplate: NativeResourceRef;
  workerSelector?: { matchLabels: Record<string, string> } | undefined;
  sourceTag?: NativeResourceRef | undefined;
};

type CreateTagInput = {
  metadata: NativeResourceRef;
  scope: NativeTagScope;
  sourceActor: NativeResourceRef;
};

type DeleteResourceOptions = SubstrateCallOptions & {
  uid?: string | undefined;
  version?: string | undefined;
  throwOnError?: boolean | undefined;
};

type DeleteActorOptions = DeleteResourceOptions & {
  onObserved?: ((actor: NativeActor) => Promise<void>) | undefined;
};

export const isNativeActor = (value: unknown): value is NativeActor =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as NativeActor).metadata?.uid === "string" &&
  typeof (value as NativeActor).status?.state === "string";

export const isReadyNativeTag = (
  tag: NativeTag | null | undefined,
  expectedTemplateUID?: string,
): boolean =>
  Boolean(
    tag &&
      typeof tag.metadata?.uid === "string" &&
      tag.status?.snapshot?.durableSnapshot?.state === "SNAPSHOT_STORAGE_STATE_COMPLETED" &&
      typeof tag.status.snapshot.durableSnapshot.object?.snapshotUri === "string" &&
      tag.status.snapshot.durableSnapshot.object.snapshotUri.length > 0 &&
      (expectedTemplateUID === undefined || tag.status.actorTemplateUid === expectedTemplateUID),
  );

function unwrapNativeActor(response: unknown): NativeActor | null {
  const raw =
    response && typeof response === "object" && "actor" in response
      ? (response as { actor?: unknown }).actor
      : response;
  return isNativeActor(raw) ? raw : null;
}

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
  ensureActorTemplate(
    ref: NativeResourceRef,
    actorTemplate: Record<string, unknown>,
    options?: SubstrateCallOptions,
  ): Promise<NativeActorTemplate>;
  deleteActorTemplate(ref: NativeResourceRef, options?: DeleteResourceOptions): Promise<boolean>;
  getActor(ref: NativeResourceRef, options?: SubstrateCallOptions): Promise<NativeActor | null>;
  ensureActor(
    ref: NativeResourceRef,
    actor: CreateActorInput,
    options?: SubstrateCallOptions,
  ): Promise<NativeActor>;
  forkActor(
    ref: NativeResourceRef,
    actor: CreateActorInput & { sourceTag: NativeResourceRef },
    options?: SubstrateCallOptions,
  ): Promise<NativeActor>;
  getTag(ref: NativeResourceRef, options?: SubstrateCallOptions): Promise<NativeTag | null>;
  ensureTag(tag: CreateTagInput, options?: SubstrateCallOptions): Promise<NativeTag>;
  deleteTag(ref: NativeResourceRef, options?: DeleteResourceOptions): Promise<boolean>;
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
    if (isSubstrateRPCError(error, "AlreadyExists")) return;
    throw error;
  }
}

async function createOrGet<T>(
  call: SubstrateCall,
  createMethod: string,
  createRequest: unknown,
  getMethod: string,
  getRequest: unknown,
  options?: SubstrateCallOptions,
): Promise<T> {
  options?.signal?.throwIfAborted();
  try {
    return (await call(createMethod, createRequest, options)) as T;
  } catch (error) {
    if (isSubstrateRPCError(error, "AlreadyExists")) {
      const existing = await optionalRPC<T>(call, getMethod, getRequest, options);
      if (existing) return existing;
    }
    throw error;
  }
}

async function optimisticDelete<T extends { metadata?: { uid?: unknown; version?: unknown } }>(
  call: SubstrateCall,
  getMethod: string,
  deleteMethod: string,
  req: Record<string, unknown>,
  options?: DeleteResourceOptions & { onObserved?: ((existing: T) => Promise<void>) | undefined },
): Promise<boolean> {
  const rpcOpts =
    options?.signal || options?.timeoutMs !== undefined
      ? { signal: options.signal, timeoutMs: options.timeoutMs }
      : undefined;
  const del = (uid: string, version: string) =>
    call(deleteMethod, { ...req, options: { uid, version } }, rpcOpts);
  try {
    if (options?.uid && options.version) {
      try {
        await del(options.uid, options.version);
        return true;
      } catch (cause) {
        if (isSubstrateRPCError(cause, "NotFound")) return true;
        if (!isSubstrateRPCError(cause, "FailedPrecondition")) throw cause;
      }
    }
    const existing = await optionalRPC<T>(call, getMethod, req, rpcOpts);
    if (!existing) return true;
    await options?.onObserved?.(existing);
    const meta = existing.metadata;
    if (typeof meta?.uid !== "string" || typeof meta?.version !== "string") return false;
    if (options?.uid && !options.onObserved && meta.uid !== options.uid) return true;
    await del(meta.uid, meta.version);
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
    ensureActorTemplate: (ref, actorTemplate, options) =>
      createOrGet<NativeActorTemplate>(
        call,
        "CreateActorTemplate",
        { actorTemplate },
        "GetActorTemplate",
        { actorTemplate: ref },
        options,
      ),
    deleteActorTemplate: (ref, options) =>
      optimisticDelete<NativeActorTemplate>(
        call,
        "GetActorTemplate",
        "DeleteActorTemplate",
        { actorTemplate: ref },
        options,
      ),
    getActor: (ref, options) => optionalRPC<NativeActor>(call, "GetActor", { actor: ref }, options),
    ensureActor: (ref, actor, options) =>
      createOrGet<NativeActor>(call, "CreateActor", { actor }, "GetActor", { actor: ref }, options),
    forkActor: (ref, actor, options) =>
      createOrGet<NativeActor>(call, "CreateActor", { actor }, "GetActor", { actor: ref }, options),
    getTag: (ref, options) => optionalRPC<NativeTag>(call, "GetTag", { tag: ref }, options),
    ensureTag: (tag, options) =>
      createOrGet<NativeTag>(call, "CreateTag", { tag }, "GetTag", { tag: tag.metadata }, options),
    deleteTag: (ref, options) =>
      optimisticDelete<NativeTag>(call, "GetTag", "DeleteTag", { tag: ref }, options),
    resumeActor: async (ref, options) =>
      unwrapNativeActor(await call("ResumeActor", { actor: ref }, options)),
    suspendActor: async (ref, mode = "DURABILITY_MODE_ASYNCHRONOUS", options) =>
      unwrapNativeActor(await call("SuspendActor", { actor: ref, options: { mode } }, options)),
    deleteActor: (ref, options) =>
      optimisticDelete<NativeActor>(call, "GetActor", "DeleteActor", { actor: ref }, options),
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

const nativeArchitecture = z.enum(["amd64", "arm64"]);
export type NativeArchitecture = z.infer<typeof nativeArchitecture>;

/** Select from the observed immutable runtime, never the control-plane host. */
export function nativeRuntimeArchitecture(runtime: {
  version: { attributes: readonly { key: string; value: string }[] };
}): NativeArchitecture {
  const attributes = runtime.version.attributes.filter((item) => item.key === "architecture");
  if (attributes.length !== 1)
    throw Error("Native runtime requires exactly one supported architecture attribute");
  return nativeArchitecture.parse(attributes[0]?.value);
}
