import { z } from "zod";
import { type SubstrateCall, SubstrateRPCError } from "#runtime-kubernetes/substrate-control";

const inFlightOperations = new Set<Promise<unknown>>();

// Kabiro waits for admitted native work during shutdown. Substrate owns its
// lifecycle locks; there is no second worker scheduler or dispatch semaphore.
export function trackNativeOperation<T>(operation: Promise<T>) {
  inFlightOperations.add(operation);
  const done = () => void inFlightOperations.delete(operation);
  operation.then(done, done);
  return operation;
}

export async function drainNativeOperations(timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  while (inFlightOperations.size && Date.now() < deadline) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.allSettled([...inFlightOperations]),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, Math.max(1, deadline - Date.now()));
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  return inFlightOperations.size;
}

const isRPC = (e: unknown, code: string) => e instanceof SubstrateRPCError && e.code === code;

export async function absentBoundNativeResource(
  call: SubstrateCall,
  method: string,
  request: unknown,
) {
  try {
    return await call(method, request);
  } catch (error) {
    if (isRPC(error, "NotFound")) return null;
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
    if (isRPC(error, "AlreadyExists")) {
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
  options?: { onObserved?: (existing: unknown) => Promise<void>; throwOnError?: boolean },
): Promise<boolean> {
  const isActor = kind === "actor";
  const req = isActor ? { actor: ref } : { actorTemplate: ref };
  const suffix = isActor ? "Actor" : "ActorTemplate";
  const tryDelete = (uid: string, version: string) =>
    call(`Delete${suffix}`, { ...req, options: { uid, version } });
  const tryKnownDelete = async (): Promise<"deleted" | "retry" | "failed"> => {
    if (!expectedUid || !expectedVersion) return "retry";
    try {
      await tryDelete(expectedUid, expectedVersion);
      return "deleted";
    } catch (cause) {
      if (isRPC(cause, "NotFound")) return "deleted";
      if (isRPC(cause, "FailedPrecondition")) return "retry";
      if (options?.throwOnError) throw cause;
      return "failed";
    }
  };
  try {
    const known = await tryKnownDelete();
    if (known !== "retry") return known === "deleted";
    const existing = await absentBoundNativeResource(call, `Get${suffix}`, req);
    if (!existing) return true;
    await options?.onObserved?.(existing);
    const meta = (existing as { metadata?: { uid?: unknown; version?: unknown } }).metadata;
    if (typeof meta?.uid !== "string" || typeof meta?.version !== "string") return false;
    if (expectedUid && !options?.onObserved && meta.uid !== expectedUid) return true;
    await tryDelete(meta.uid, meta.version);
    return true;
  } catch (cause) {
    if (isRPC(cause, "NotFound")) return true;
    if (options?.throwOnError) throw cause;
    return false;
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
  )) as {
    metadata?: { uid?: string };
  };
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

export const substrateResources = z.strictObject({
  cpuMilli: z.number().int().positive().max(1_000_000),
  memoryMiB: z.number().int().positive().max(10_000_000),
});
export const substrateResourceReservation = (config: {
  resources?: z.infer<typeof substrateResources> | undefined;
}) =>
  config.resources
    ? substrateResources.parse(config.resources)
    : { cpuMilli: 1500, memoryMiB: 1024 };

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
