import type { createDatabase } from "#db/client";
import type { RuntimeHub } from "../../coding/runtime/api";
import { createRecordedOpenCodeUsage } from "../../platform/usage/record-opencode";
import { CommandError } from "../../shared/command-error";
import { createOpenCodeClient } from "./opencode-adapter";

type BuildSandboxObservation = {
  active: boolean;
  runtimeAttemptID: string | null;
  runtimeState: string | null;
};

export async function waitForBuildSandbox(
  attemptID: string,
  observe: () => Promise<BuildSandboxObservation>,
  closed: () => boolean,
  wait:
    | (() => Promise<unknown>)
    | { hub: Pick<RuntimeHub, "waitForUpdate">; signal?: AbortSignal; timeoutMS?: number } = () =>
    Bun.sleep(1_000),
) {
  const waitOnce =
    typeof wait === "function"
      ? wait
      : () => wait.hub.waitForUpdate(attemptID, wait.timeoutMS ?? 1_000, wait.signal);
  // Runtime creation owns its bounded preparation operations. A second,
  // unrelated poll limit must not fail a still-progressing cold Sandbox.
  // No OpenCode mutation or inference is admitted while this wait continues.
  while (!closed()) {
    const current = await observe();
    if (!current.active) throw new CommandError("conflict", "Implementation startup was stopped");
    if (current.runtimeAttemptID !== attemptID)
      throw new CommandError(
        "conflict",
        "The recorded Sandbox generation changed before Build dispatch",
      );
    if (current.runtimeState === "ready")
      return { runtimeAttemptID: attemptID, runtimeState: "ready" as const };
    if (["failed", "stopped"].includes(current.runtimeState ?? ""))
      throw new Error("Ticket Sandbox failed before OpenCode became ready");
    await waitOnce();
  }
  throw new CommandError("conflict", "Implementation startup was stopped");
}

export type CodingRuntimeShutdown = (attemptID: string) => Promise<void>;

// The existing input Stop owner confirms cancellation before native teardown
// reaches this callback. Terminal inputs can still have auxiliary consumption.
// Drain the original Attempt before writer fencing or channel revocation.
export function createCodingRuntimeShutdown(
  database: ReturnType<typeof createDatabase>,
  hub: RuntimeHub,
  usage: Pick<
    ReturnType<typeof createRecordedOpenCodeUsage>,
    "drainAttempt" | "markUnavailable"
  > = createRecordedOpenCodeUsage(database),
): CodingRuntimeShutdown {
  return async (attemptID) => {
    if (hub.connected(attemptID)) {
      try {
        const client = createOpenCodeClient((request, path) =>
          hub.request(attemptID, "agent", request, path),
        );
        await usage.drainAttempt(attemptID, client);
        return;
      } catch {
        // Missing or unreadable logs retain unknown coverage, never zero usage.
      }
    }
    await usage.markUnavailable(attemptID);
  };
}
