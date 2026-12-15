import type { ForgeRepository } from "#forge/contracts";
import type { createForgejoClient } from "#forge/forge";
import { reportFailure } from "../../platform/server/failure-log";

export type EphemeralRunnerRegistration = { id: number; uuid: string; token: string };

export async function registerEphemeralForgeRunner(o: {
  forge: Pick<ReturnType<typeof createForgejoClient>, "registerEphemeralRunner" | "deleteRunner">;
  repository: ForgeRepository;
  name: string;
  previousRunnerID?: number | null | undefined;
  persist: (registration: EphemeralRunnerRegistration) => Promise<boolean>;
}): Promise<EphemeralRunnerRegistration | null> {
  if (o.previousRunnerID) await o.forge.deleteRunner(o.repository, o.previousRunnerID);
  const reg = await o.forge.registerEphemeralRunner(o.repository, o.name);
  if (await o.persist(reg)) return reg;
  await o.forge.deleteRunner(o.repository, reg.id);
  return null;
}

export async function teardownEphemeralRunnerResources(o: {
  stopRuntime?: (() => Promise<unknown>) | undefined;
  revokeRunner?: (() => Promise<unknown>) | undefined;
  swallowErrors?: boolean | undefined;
  stopLabel?: string | undefined;
}): Promise<void> {
  const swallow = o.swallowErrors ?? false;
  const tasks: Promise<unknown>[] = [
    ...(o.stopRuntime
      ? [
          swallow
            ? o.stopRuntime().catch(reportFailure(o.stopLabel ?? "Runtime stop"))
            : o.stopRuntime(),
        ]
      : []),
    ...(o.revokeRunner ? [swallow ? o.revokeRunner().catch(() => {}) : o.revokeRunner()] : []),
  ];
  if (!tasks.length) return;
  const failed = (await Promise.allSettled(tasks)).find((i) => i.status === "rejected");
  if (!swallow && failed) throw failed.reason;
}

export async function reconcileEphemeralJob(o: {
  runtimeState: string | null | undefined;
  hasRuntimeAttempt: boolean;
  onRuntimeEnded: () => Promise<void>;
  hasRunner: boolean;
  registerRunner: () => Promise<boolean>;
  startRuntime: () => Promise<void>;
  onStarted?: (() => Promise<void>) | undefined;
}): Promise<"ended" | "runner-aborted" | "started"> {
  if (o.hasRuntimeAttempt && (o.runtimeState === "failed" || o.runtimeState === "stopped")) {
    await o.onRuntimeEnded();
    return "ended";
  }
  if (!o.hasRunner && !(await o.registerRunner())) return "runner-aborted";
  await o.startRuntime();
  await o.onStarted?.();
  return "started";
}
