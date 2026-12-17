import { z } from "zod";
import { createPendingRpcMap } from "./frame-transport";

// Concrete process boundary to the official generated gRPC client. Vendor
// protobuf types stay here, never in the Workspace/Attempt domain.
export const substrateConnection = z.strictObject({
  bridge: z.string().startsWith("/"),
  endpoint: z.string().min(1),
  serverName: z.literal("api.ate-system.svc"),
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
export type SubstrateCall = (method: string, request: unknown) => Promise<unknown>;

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
    const child = Bun.spawn([this.#bridge, "--serve"], {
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
      typeof frame.id !== "string" ||
      !frame.id ||
      (frame.error !== undefined &&
        (!frame.error ||
          typeof frame.error.code !== "string" ||
          typeof frame.error.message !== "string"))
    ) {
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

  call(
    connection: Omit<SubstrateConnection, "bridge">,
    method: string,
    request: unknown,
  ): Promise<unknown> {
    if (this.#closed) return Promise.reject(new Error("Native control bridge is closed"));
    const child = this.#ensureStarted();
    const stdin = child.stdin;
    if (!stdin || typeof stdin === "number")
      return Promise.reject(new Error("Native control bridge stdin is unavailable"));
    const id = crypto.randomUUID();
    const timeoutMs =
      method === "SuspendActor" || method === "ResumeActor" || method === "CreateTag"
        ? 20 * 60_000
        : 185_000;
    const entry = this.#pending.add(
      id,
      undefined,
      timeoutMs,
      `Native control RPC ${method} timed out`,
    );
    try {
      stdin.write(`${JSON.stringify({ id, ...connection, method, request })}\n`);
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
 * `kabiro-substrate-control --serve` process with pooled HTTP/2 gRPC channels.
 */
export function createPersistentSubstrateControl(
  configuration: SubstrateConnection,
): SubstrateCall {
  const { bridge, ...connection } = substrateConnection.parse(configuration);
  return (method, request) => persistentBridgeFor(bridge).call(connection, method, request);
}

const nativeMetadata = z.object({
  name: z.string(),
  atespace: z.string().optional(),
  uid: z.uuid(),
  version: z.string().regex(/^[1-9][0-9]*$/),
  createTime: z.iso.datetime(),
});
export const nativeRuntime = z.object({
  sandboxClass: z.enum(["gvisor", "microvm"]),
  version: z.object({
    schemaVersion: z.literal("v1"),
    attributes: z.array(z.object({ key: z.string(), value: z.string() })).min(1),
  }),
});
export const nativeSnapshot = z.object({
  uuid: z.uuid(),
  generation: z.number().int().positive(),
  owner: z.literal("SNAPSHOT_OWNER_ACTOR"),
  fidelity: z.enum(["SNAPSHOT_FIDELITY_ROOTFS", "SNAPSHOT_FIDELITY_MEMORY"]),
  actorTemplateUid: z.uuid(),
  sandboxRuntime: nativeRuntime,
  durableSnapshot: z.object({
    state: z.literal("SNAPSHOT_STORAGE_STATE_COMPLETED"),
    object: z.object({ snapshotUri: z.string().min(1) }),
  }),
});
export const nativeActor = z.object({
  metadata: nativeMetadata,
  actorTemplate: z.object({ atespace: z.string(), name: z.string() }),
  workerSelector: z.object({ matchLabels: z.record(z.string(), z.string()) }).optional(),
  sourceTag: z.unknown().optional(),
  status: z.object({
    state: z.string(),
    // A suspended Actor can release its worker assignment while its checkpoint
    // remains attached to this node. Absence of the assignment is not detach.
    assignedNode: z.string().min(1).optional(),
    crash: z
      .object({ message: z.string().max(4096), crashTime: z.iso.datetime().optional() })
      .optional(),
    lastAssignedGeneration: z.number().int().nonnegative().optional(),
    snapshots: z.array(z.unknown()).optional(),
    workerAssignment: z.object({ sandboxRuntime: nativeRuntime }).loose().optional(),
  }),
});
export type NativeActor = z.infer<typeof nativeActor>;

const nativeTagRef = z.strictObject({
  atespace: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
  name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
});
export type NativeTagRef = z.infer<typeof nativeTagRef>;

export const nativeTag = z
  .object({
    metadata: nativeMetadata,
    scope: z.enum(["TAG_SCOPE_ATESPACE", "TAG_SCOPE_PUBLISHED"]).optional(),
    sourceActor: nativeTagRef.optional(),
    status: z
      .object({
        actorTemplateUid: z.string().optional(),
        snapshot: z
          .object({
            durableSnapshot: z.object({ state: z.string().optional() }).loose().optional(),
          })
          .loose()
          .optional(),
      })
      .loose()
      .optional(),
  })
  .loose();
type NativeTag = z.infer<typeof nativeTag>;

type CreateTagRequest = {
  tag: {
    metadata: NativeTagRef;
    scope: "TAG_SCOPE_ATESPACE" | "TAG_SCOPE_PUBLISHED";
    sourceActor: NativeTagRef;
  };
};

export type SubstrateControl = {
  call: SubstrateCall;
  createTag(request: CreateTagRequest): Promise<NativeTag>;
  getTag(tag: NativeTagRef): Promise<NativeTag>;
};

export function createSubstrateControl(call: SubstrateCall): SubstrateControl {
  return {
    call,
    createTag: (request) => call("CreateTag", request) as Promise<NativeTag>,
    getTag: (tag) => call("GetTag", { tag }) as Promise<NativeTag>,
  };
}
