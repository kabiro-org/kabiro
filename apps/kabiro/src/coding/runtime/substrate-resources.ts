import { z } from "zod";
import { type SubstrateCall, SubstrateRPCError } from "#runtime-kubernetes/substrate-control";

const isNotFoundRPC = (e: unknown) => e instanceof SubstrateRPCError && e.code === "NotFound";

export async function absentBoundNativeResource(
  call: SubstrateCall,
  method: string,
  request: unknown,
) {
  try {
    return await call(method, request);
  } catch (error) {
    if (isNotFoundRPC(error)) return null;
    throw error;
  }
}

export async function createOrGetNativeResource(
  call: SubstrateCall,
  kind: "Actor" | "ActorTemplate",
  ref: { atespace: string; name: string },
  createReq: unknown,
) {
  try {
    return await call(`Create${kind}`, createReq);
  } catch (error) {
    if (error instanceof SubstrateRPCError && error.code === "AlreadyExists") {
      const existing = await absentBoundNativeResource(
        call,
        `Get${kind}`,
        kind === "Actor" ? { actor: ref } : { actorTemplate: ref },
      );
      if (existing) return existing;
    }
    throw error;
  }
}

export async function deleteNativeResource(
  call: SubstrateCall,
  kind: "actor" | "template",
  ref: { atespace: string; name: string },
  expectedUid?: string,
  expectedVersion?: string,
): Promise<boolean> {
  const isActor = kind === "actor";
  const req = isActor ? { actor: ref } : { actorTemplate: ref };
  const delMethod = isActor ? "DeleteActor" : "DeleteActorTemplate";
  const getMethod = isActor ? "GetActor" : "GetActorTemplate";
  const tryDelete = (uid: string, version: string) =>
    call(delMethod, { ...req, options: { uid, version } });
  try {
    if (expectedUid && expectedVersion) {
      try {
        await tryDelete(expectedUid, expectedVersion);
        return true;
      } catch (cause) {
        if (isNotFoundRPC(cause)) return true;
        if (!(cause instanceof SubstrateRPCError && cause.code === "FailedPrecondition"))
          return false;
      }
    }
    const existing = await absentBoundNativeResource(call, getMethod, req);
    if (!existing) return true;
    const meta = (existing as { metadata?: { uid?: unknown; version?: unknown } }).metadata;
    if (typeof meta?.uid !== "string" || typeof meta?.version !== "string") return false;
    if (expectedUid && meta.uid !== expectedUid) return true;
    await tryDelete(meta.uid, meta.version);
    return true;
  } catch (cause) {
    return isNotFoundRPC(cause);
  }
}

export type NativeActorDeleteTarget = {
  atespace: string;
  actorName: string;
  templateName?: string | undefined;
  actorUid?: string | undefined;
  templateUid?: string | undefined;
  actorDone?: boolean | undefined;
  templateDone?: boolean | undefined;
};

export async function ensureNativeResourceUid(
  call: SubstrateCall,
  options: {
    kind: "Actor" | "ActorTemplate";
    ref: { atespace: string; name: string };
    existing?: string | null | undefined;
    createReq: unknown;
    label: string;
    signal?: AbortSignal | undefined;
    onCreated?: ((uid: string) => Promise<void>) | undefined;
  },
): Promise<string> {
  if (options.existing) return options.existing;
  options.signal?.throwIfAborted();
  const res = (await createOrGetNativeResource(
    call,
    options.kind,
    options.ref,
    options.createReq,
  )) as { metadata?: { uid?: string } };
  const uid = res.metadata?.uid ?? "";
  if (!uid) throw new Error(`${options.label} ${options.kind} UID is missing`);
  await options.onCreated?.(uid);
  return uid;
}

export async function deleteNativeActorAndTemplate(
  call: SubstrateCall,
  opts: NativeActorDeleteTarget,
) {
  const { atespace, actorName, actorDone = false, templateDone = false } = opts;
  const tpl = opts.templateName ?? actorName;
  const actorGone =
    actorDone ||
    !atespace ||
    !actorName ||
    (await deleteNativeResource(call, "actor", { atespace, name: actorName }, opts.actorUid));
  const templateGone =
    templateDone ||
    !atespace ||
    !tpl ||
    (actorGone &&
      (await deleteNativeResource(call, "template", { atespace, name: tpl }, opts.templateUid)));
  const now = new Date().toISOString();
  return {
    patch: {
      ...(actorGone && !actorDone ? { actorDeletedAt: now } : {}),
      ...(templateGone && !templateDone ? { templateDeletedAt: now } : {}),
    } as Record<string, string>,
    completed: actorGone && templateGone,
    now,
  };
}

// Installation-selected, finite Actor limits. Old provisioning facts without
// this field retain the exact limits rendered by their original template.
export const substrateResources = z.strictObject({
  cpuMilli: z.number().int().positive().max(1_000_000),
  memoryMiB: z.number().int().positive().max(10_000_000),
});

export function substrateResourceReservation(config: {
  resources?: z.infer<typeof substrateResources> | undefined;
}) {
  return config.resources
    ? substrateResources.parse(config.resources)
    : { cpuMilli: 1500, memoryMiB: 1024 };
}

export type ComputeSize = { cpuMilli: number; memoryMiB: number };

export const readComputeSize = (v: unknown): ComputeSize | null => {
  if (!v || typeof v !== "object") return null;
  const { cpuMilli, memoryMiB } = v as Record<string, unknown>;
  return typeof cpuMilli === "number" &&
    cpuMilli > 0 &&
    typeof memoryMiB === "number" &&
    memoryMiB > 0
    ? { cpuMilli, memoryMiB }
    : null;
};

export const maxComputeSize = (sizes: readonly (ComputeSize | null)[]): ComputeSize | null =>
  sizes.reduce<ComputeSize | null>(
    (m, s) => (s && (!m || s.memoryMiB > m.memoryMiB) ? s : m),
    null,
  );

export const lastOomSizeOf = (record: Record<string, unknown> | null): ComputeSize | null =>
  record
    ? maxComputeSize([
        readComputeSize(record["lastOomSize"]),
        record["oomCrashed"] === true ? readComputeSize(record) : null,
      ])
    : null;
