import { z } from "zod";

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
export class SubstrateRPCError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}
export type SubstrateCall = (method: string, request: unknown) => Promise<unknown>;

const serveFrameSchema = z.object({
  id: z.string().min(1),
  result: z.unknown().optional(),
  error: z.object({ code: z.string(), message: z.string() }).optional(),
});

type PendingRPC = {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
};

class PersistentSubstrateBridge {
  readonly #bridge: string;
  readonly #pending = new Map<string, PendingRPC>();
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
    void this.#drainStderr(child.stderr);
    void this.#readStdout(child.stdout);
    void child.exited.then((exit) => {
      if (this.#child === child) this.#child = null;
      this.#failAll(
        new Error(
          `Native persistent control bridge exited (${exit}): ${this.#stderr.slice(0, 300)}`,
        ),
      );
      this.#onClose();
    });
    return child;
  }

  async #drainStderr(stream: unknown) {
    if (!stream || typeof stream === "number") return;
    try {
      const reader = (stream as ReadableStream<Uint8Array>).getReader();
      const decoder = new TextDecoder();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (this.#stderr.length < 4096) {
          this.#stderr += decoder.decode(value, { stream: true });
        }
      }
    } catch {
      // Ignore stream teardown errors during bridge shutdown.
    }
  }

  async #readStdout(stream: unknown) {
    if (!stream || typeof stream === "number") return;
    const reader = (stream as ReadableStream<Uint8Array>).getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        if (buffer.length > 4 << 20) {
          this.close();
          return;
        }
        let newline = buffer.indexOf("\n");
        while (newline !== -1) {
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          if (line) this.#handleLine(line);
          newline = buffer.indexOf("\n");
        }
      }
      const tail = buffer.trim();
      if (tail) this.#handleLine(tail);
    } catch {
      // Process exit handler fails any remaining pending RPCs.
    }
  }

  #handleLine(line: string) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      this.#failAll(new Error("Native control bridge emitted an invalid frame"));
      this.close();
      return;
    }
    const frame = serveFrameSchema.safeParse(parsed);
    if (!frame.success) {
      this.#failAll(new Error("Native control bridge emitted an unexpected frame"));
      this.close();
      return;
    }
    const entry = this.#pending.get(frame.data.id);
    if (!entry) return;
    this.#pending.delete(frame.data.id);
    if (entry.timer) clearTimeout(entry.timer);
    if (frame.data.error) {
      entry.reject(new SubstrateRPCError(frame.data.error.code, frame.data.error.message));
      return;
    }
    entry.resolve(frame.data.result);
  }

  #failAll(error: Error) {
    for (const [id, entry] of this.#pending) {
      this.#pending.delete(id);
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(error);
    }
  }

  call(
    connection: Omit<SubstrateConnection, "bridge">,
    method: string,
    request: unknown,
  ): Promise<unknown> {
    if (this.#closed) return Promise.reject(new Error("Native control bridge is closed"));
    const child = this.#ensureStarted();
    const stdin = child.stdin;
    if (!stdin || typeof stdin === "number") {
      return Promise.reject(new Error("Native control bridge stdin is unavailable"));
    }
    const id = crypto.randomUUID();
    const payload = `${JSON.stringify({ id, ...connection, method, request })}\n`;
    return new Promise((resolve, reject) => {
      const entry: PendingRPC = { resolve, reject };
      // Native lifecycle budgets include snapshot transfer and wakeup, but still
      // enforce a finite upper bound so a wedged bridge cannot hang callers forever.
      const timeoutMs =
        method === "SuspendActor" ||
        method === "ResumeActor" ||
        method === "CreateTag" ||
        method === "RevertActor"
          ? 20 * 60_000
          : 185_000;
      entry.timer = setTimeout(() => {
        if (!this.#pending.delete(id)) return;
        reject(new Error(`Native control RPC ${method} timed out`));
      }, timeoutMs);
      this.#pending.set(id, entry);
      try {
        stdin.write(payload);
        void stdin.flush();
      } catch (cause) {
        this.#pending.delete(id);
        if (entry.timer) clearTimeout(entry.timer);
        reject(cause instanceof Error ? cause : new Error(String(cause)));
      }
    });
  }

  close() {
    if (this.#closed) return;
    this.#closed = true;
    const child = this.#child;
    this.#child = null;
    if (child) {
      try {
        const stdin = child.stdin;
        if (stdin && typeof stdin !== "number") stdin.end();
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
    this.#failAll(new Error("Native control bridge closed"));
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

export const nativeMetadata = z.object({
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
            durableSnapshot: z
              .object({
                state: z.string().optional(),
              })
              .loose()
              .optional(),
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

type DeleteTagRequest = {
  tag: NativeTagRef;
  options: { uid: string; version: string | number };
};

type RevertActorRequest = {
  actor: NativeTagRef;
  snapshotUuid?: string;
  generation?: number;
  sourceTag?: NativeTagRef;
};

export type SubstrateControl = {
  call: SubstrateCall;
  createTag(request: CreateTagRequest): Promise<NativeTag>;
  getTag(tag: NativeTagRef): Promise<NativeTag>;
  listTags(atespace: string): Promise<NativeTag[]>;
  deleteTag(request: DeleteTagRequest): Promise<void>;
  revertActor(request: RevertActorRequest): Promise<unknown>;
};

export function createSubstrateControl(call: SubstrateCall): SubstrateControl {
  return {
    call,
    async createTag(request) {
      return nativeTag.parse(await call("CreateTag", request));
    },
    async getTag(tag) {
      return nativeTag.parse(await call("GetTag", { tag }));
    },
    async listTags(atespace) {
      const result = z
        .object({ tags: z.array(nativeTag).optional() })
        .loose()
        .parse(await call("ListTags", { atespace }));
      return result.tags ?? [];
    },
    async deleteTag(request) {
      await call("DeleteTag", request);
    },
    async revertActor(request) {
      return call("RevertActor", request);
    },
  };
}
