import {
  type NativeActor,
  type NativeRuntime,
  type SubstrateCall,
  SubstrateRPCError,
} from "../../apps/kabiro/src/coding/runtime/substrate-control";

export const fixtureRuntime: NativeRuntime = {
  sandboxClass: "gvisor",
  version: {
    schemaVersion: "v1",
    attributes: [
      { key: "architecture", value: "amd64" },
      { key: "sandbox_bundle_hash", value: `sha256:${"a".repeat(64)}` },
    ],
  },
};

export const mkMeta = (
  name: string,
  id: string,
  atespace?: string,
  createTime = new Date().toISOString(),
) => ({ name, uid: id, version: "1", createTime, ...(atespace && { atespace }) });

const rpcErr = (code: string, msg: string): never => {
  throw new SubstrateRPCError(code, msg);
};

type Rec = Record<string, unknown>;
type RpcReq = Record<string, Rec>;

const SPEC_KEYS: Record<string, string> = {
  AtespaceAccessPolicy: "accessPolicy",
  ActorEgressPolicy: "egressPolicy",
};

function parseRpcTarget(method: string, req: RpcReq) {
  const kind = method.replace(/^(Get|Create|Delete|Resume|Suspend)/, "");
  const specKey = SPEC_KEYS[kind] ?? `${kind[0]?.toLowerCase()}${kind.slice(1)}`;
  const ref = req["atespace"] ?? req["actorTemplate"] ?? req["actor"] ?? {};
  const meta = (req[specKey]?.["metadata"] ?? ref["metadata"]) as
    | { name?: string; atespace?: string }
    | undefined;
  const rawScope =
    (kind === "Atespace" ? (ref["name"] ?? meta?.name) : undefined) ??
    (typeof req["atespace"] === "string" ? req["atespace"] : req["atespace"]?.["name"]) ??
    meta?.atespace ??
    ref["atespace"];
  const space = typeof rawScope === "string" ? rawScope : "default";
  const objectName = ["ActorTemplate", "Actor", "ActorEgressPolicy"].includes(kind)
    ? String(ref["name"] ?? meta?.name ?? "")
    : "";
  return {
    kind,
    specKey,
    space,
    rawScope,
    objectName,
    key: objectName ? `${kind}:${objectName}` : kind,
  };
}

export type MockStoreOptions = {
  before?: (method: string, input: Rec, rawScope: unknown) => Promise<void> | void;
  shouldLose?: (method: string, kind: string) => string | undefined;
  now?: () => Promise<string> | string;
  allowOverwrite?: boolean;
  allowMissingDelete?: boolean;
  onCreateActor?: (incoming: Rec) => Promise<Rec | undefined> | Rec | undefined;
  onSet?: (kind: string, name: string, value: Rec, space: string) => void;
  onDelete?: (kind: string, name: string, space: string) => void;
  onResume?: (
    actor: NativeActor,
    save: (actor: NativeActor) => void,
  ) => Promise<NativeActor | undefined> | NativeActor | undefined;
};

export function createMockSubstrateStore(
  runtime: NativeRuntime = fixtureRuntime,
  opts: MockStoreOptions = {},
) {
  const [spaces, creates] = [new Map<string, Map<string, Rec>>(), new Map<string, number>()];
  const [methods, calls]: [string[], Array<{ method: string; input: Rec; scope: string }>] = [
    [],
    [],
  ];
  const now = async () => (opts.now ? await opts.now() : new Date().toISOString());
  const bucket = (space: string) => {
    let map = spaces.get(space);
    if (!map) {
      map = new Map();
      spaces.set(space, map);
    }
    return map;
  };
  const call: SubstrateCall = async (method, rawInput) => {
    const req = (rawInput ?? {}) as RpcReq;
    const { kind, specKey, space, rawScope, objectName, key } = parseRpcTarget(method, req);
    await opts.before?.(method, req, rawScope);
    methods.push(method);
    calls.push({
      method,
      input: structuredClone(req),
      scope: typeof rawScope === "string" ? rawScope : space,
    });
    const objects = bucket(space);
    const put = (k: string, val: Rec) => {
      objects.set(key, val);
      if (objectName) opts.onSet?.(k, objectName, val, space);
    };
    if (method === "ListActors")
      return {
        actors: [...objects.entries()]
          .filter(([entryKey]) => entryKey.startsWith("Actor:"))
          .map(([, val]) => structuredClone(val)),
      };
    if (method.startsWith("Get"))
      return structuredClone(objects.get(key) ?? rpcErr("NotFound", "absent"));
    if (method.startsWith("Create")) {
      if (!opts.allowOverwrite && objects.has(key))
        rpcErr("AlreadyExists", `${kind} already exists`);
      creates.set(kind, (creates.get(kind) ?? 0) + 1);
      const spec =
        req[specKey] ?? (opts.allowOverwrite && kind.endsWith("Policy") ? {} : undefined);
      if (!spec) throw new Error(`Missing ${kind}`);
      const value = (kind === "Actor" ? await opts.onCreateActor?.(spec) : undefined) ?? {
        ...spec,
        metadata: {
          ...(spec["metadata"] as object),
          uid: crypto.randomUUID(),
          version: "1",
          createTime: await now(),
        },
        ...(kind === "Actor" && { status: { state: "ACTOR_STATE_SUSPENDED" } }),
      };
      put(kind, value);
      const lost = opts.shouldLose?.(method, kind);
      if (lost) rpcErr("Unavailable", lost);
      return structuredClone(value);
    }
    if (method === "ResumeActor" || method === "SuspendActor") {
      const raw = objects.get(key);
      if (!raw) rpcErr("NotFound", `actor ${objectName} absent`);
      const actor = structuredClone(raw) as NativeActor;
      if (method === "ResumeActor" && opts.onResume) {
        const handled = await opts.onResume(actor, (next) => put("Actor", next));
        if (handled) return { actor: structuredClone(handled) };
      }
      actor.metadata.version = String(Number(actor.metadata.version) + 1);
      if (method === "ResumeActor") {
        actor.status = {
          ...actor.status,
          state: "ACTOR_STATE_RUNNING",
          workerAssignment: { sandboxRuntime: runtime },
        };
      } else {
        const generation = (actor.status.lastAssignedGeneration ?? 0) + 1;
        const snapUID = crypto.randomUUID();
        const tplUid = (
          bucket(actor.actorTemplate?.atespace ?? "").get(
            `ActorTemplate:${actor.actorTemplate?.name ?? ""}`,
          ) as { metadata?: { uid?: string } } | undefined
        )?.metadata?.uid;
        actor.status = {
          state: "ACTOR_STATE_SUSPENDED",
          lastAssignedGeneration: generation,
          snapshots: [
            ...(actor.status.snapshots ?? []),
            {
              uuid: snapUID,
              generation,
              owner: "SNAPSHOT_OWNER_ACTOR",
              fidelity: "SNAPSHOT_FIDELITY_ROOTFS",
              actorTemplateUid: tplUid ?? crypto.randomUUID(),
              sandboxRuntime: runtime,
              durableSnapshot: {
                state: "SNAPSHOT_STORAGE_STATE_COMPLETED",
                object: {
                  snapshotUri: `s3://owned/atespaces/${space}/actors/${actor.metadata.uid}/snapshots/${snapUID}`,
                },
              },
            },
          ],
        };
      }
      put("Actor", actor);
      return { actor: structuredClone(actor) };
    }
    if (method === "DeleteActor" || method === "DeleteActorTemplate") {
      const raw = objects.get(key);
      if (!raw && method === "DeleteActor" && !opts.allowMissingDelete)
        rpcErr("NotFound", `${objectName} absent`);
      if (raw && method === "DeleteActor") {
        const meta = (raw["metadata"] ?? {}) as { uid?: string; version?: string };
        const o = req["options"] as { uid?: string; version?: string | number } | undefined;
        if (
          (o?.uid && o.uid !== meta.uid) ||
          (o?.version !== undefined && String(o.version) !== meta.version)
        )
          rpcErr("FailedPrecondition", `Strict ${method} preconditions failed`);
      }
      objects.delete(key);
      if (objectName) opts.onDelete?.(kind, objectName, space);
      return {};
    }
    rpcErr("Unimplemented", `Unexpected ${method}`);
  };
  return { bucket, creates, methods, calls, call, spaces };
}
