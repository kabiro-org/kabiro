import { z } from "zod";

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
