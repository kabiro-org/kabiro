import type { ForgeRepository } from "#forge/contracts";
import type { createForgejoClient } from "#forge/forge";
import { reportFailure } from "../../platform/server/failure-log";

export type EphemeralRunnerRegistration = { id: number; uuid: string; token: string };

export async function registerEphemeralForgeRunner(options: {
  forge: Pick<ReturnType<typeof createForgejoClient>, "registerEphemeralRunner" | "deleteRunner">;
  repository: ForgeRepository;
  name: string;
  previousRunnerID?: number | null | undefined;
  persist: (registration: EphemeralRunnerRegistration) => Promise<boolean>;
}): Promise<EphemeralRunnerRegistration | null> {
  if (options.previousRunnerID)
    await options.forge.deleteRunner(options.repository, options.previousRunnerID);
  const registration = await options.forge.registerEphemeralRunner(
    options.repository,
    options.name,
  );
  if (await options.persist(registration)) return registration;
  await options.forge.deleteRunner(options.repository, registration.id);
  return null;
}

export async function teardownEphemeralRunnerResources(options: {
  stopRuntime?: (() => Promise<unknown>) | undefined;
  revokeRunner?: (() => Promise<unknown>) | undefined;
  swallowErrors?: boolean | undefined;
  stopLabel?: string | undefined;
}): Promise<void> {
  const swallow = options.swallowErrors ?? false;
  const tasks: Promise<unknown>[] = [];
  if (options.stopRuntime) {
    const task = options.stopRuntime();
    tasks.push(swallow ? task.catch(reportFailure(options.stopLabel ?? "Runtime stop")) : task);
  }
  if (options.revokeRunner) {
    const task = options.revokeRunner();
    tasks.push(swallow ? task.catch(() => {}) : task);
  }
  if (!tasks.length) return;
  const settled = await Promise.allSettled(tasks);
  if (!swallow) {
    const failed = settled.find((i) => i.status === "rejected");
    if (failed) throw failed.reason;
  }
}

export async function reconcileEphemeralJob(options: {
  runtimeState: string | null | undefined;
  hasRuntimeAttempt: boolean;
  onRuntimeEnded: () => Promise<void>;
  hasRunner: boolean;
  registerRunner: () => Promise<boolean>;
  startRuntime: () => Promise<void>;
  onStarted?: (() => Promise<void>) | undefined;
}): Promise<"ended" | "runner-aborted" | "started"> {
  if (
    options.hasRuntimeAttempt &&
    (options.runtimeState === "failed" || options.runtimeState === "stopped")
  ) {
    await options.onRuntimeEnded();
    return "ended";
  }
  if (!options.hasRunner && !(await options.registerRunner())) return "runner-aborted";
  await options.startRuntime();
  await options.onStarted?.();
  return "started";
}
