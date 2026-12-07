import type { RuntimeHub } from "../runtime/api";
import type { RuntimeAttemptView } from "../runtime/types";
import { createRecordedOpenCodeUsage } from "../usage/record-opencode";
import { publishStopBarrierIn } from "./stop-barrier";
import {
  commitStopConfirmation,
  dispatchLiveStop,
  readPendingStopCandidate,
  recordUnconfirmedStop,
} from "./stop-dispatch";
import { confirmUndispatchedReviewStopsIn } from "./stop-fencing";
import {
  type Database,
  getPublishingOrigin,
  isConfirmedPausedBootstrap,
  isFreshUnconfirmedBootstrap,
  type PendingWriterHandoff,
  type StopConfirmMode,
  type StopOrigin,
  settleStopTurnIn,
  withPublishingOrigin,
} from "./stop-state";

export {
  confirmUndispatchedReviewStopsIn,
  requirePendingWriterHandoffIn,
  requireStoppedAgentInputsIn,
} from "./stop-fencing";
export type { PendingWriterHandoff } from "./stop-state";

export function createChangeAgentStop(
  database: Database,
  hub: RuntimeHub,
  observeRuntime?: (attemptID: string) => Promise<RuntimeAttemptView | null>,
) {
  const usage = createRecordedOpenCodeUsage(database);

  async function evaluateStopProof(
    changeID: string,
    current: NonNullable<Awaited<ReturnType<typeof readPendingStopCandidate>>>,
    mode: StopConfirmMode,
  ) {
    // A fresh Session cannot receive its prompt before native confirmation
    // is durable. Stop fences late confirmation. With exact compute teardown,
    // an unconfirmed bootstrap therefore has no queued input to cancel.
    const freshBootstrap = isFreshUnconfirmedBootstrap(current);
    const paused =
      freshBootstrap && !current.implementationConfirmed && current.runtimeState === "paused"
        ? await observeRuntime?.(current.attemptID)
        : null;
    const pausedBootstrap = isConfirmedPausedBootstrap(paused, current.attemptID, changeID);
    const unsubmittedBootstrap =
      freshBootstrap && (current.runtimeState === "stopped" || pausedBootstrap);
    // When compute is already suspended or stopped, no OpenCode server is
    // running to interrupt — settle the turn/stop directly on interrupt.
    const offlineSettled =
      mode === "interrupt" &&
      !unsubmittedBootstrap &&
      (current.runtimeState === "stopped" || current.runtimeState === "paused");
    return { unsubmittedBootstrap, pausedBootstrap, offlineSettled };
  }

  return {
    async persist(changeID: string, handoff?: PendingWriterHandoff, origin: StopOrigin = "user") {
      const stopID = crypto.randomUUID();
      await withPublishingOrigin(stopID, changeID, origin, async () => {
        // Admission locks Change/Ticket before reading the barrier. Publish it
        // without waiting for any Turn lock: execution locks Turn before Change.
        const target = await database.client.begin((sql) =>
          publishStopBarrierIn(sql, changeID, stopID, origin, handoff),
        );
        const targetOrigin = target.stopID ? getPublishingOrigin(target.stopID, changeID) : origin;
        await settleStopTurnIn(database.client, changeID, target, targetOrigin);
        // A writer handoff may already be settling its old Session. An explicit
        // Stop must also cancel the captured new admission, without replacing
        // that original native-input Stop identity.
        if (target.pendingTurnID && target.pendingTurnID !== target.turnID) {
          await settleStopTurnIn(
            database.client,
            changeID,
            { stopID: null, turnID: target.pendingTurnID },
            origin,
          );
        }
      });
    },

    async recordUnconfirmed(
      changeID: string,
      target: { stopID: string; attemptID: string; sessionID: string | null },
    ) {
      await recordUnconfirmedStop(database, hub, changeID, target);
    },

    async confirm(changeID: string, expectedStopID?: string, mode: StopConfirmMode = "interrupt") {
      const current = await readPendingStopCandidate(database, changeID, expectedStopID);
      if (!current) return true;
      // Recovery fences the captured Turn after a crash between publication
      // and settlement. An in-flight publisher can supply its known origin;
      // recovery without that exact caller context must stay neutral.
      await settleStopTurnIn(
        database.client,
        changeID,
        current,
        getPublishingOrigin(current.stopID, changeID),
      );
      const currentStopID = current.stopID;
      if (
        currentStopID &&
        (await database.client.begin((sql) =>
          confirmUndispatchedReviewStopsIn(sql, { changeID, stopID: currentStopID }),
        ))
      )
        return true;
      if (current.currentAttemptID !== current.attemptID) return false;
      const proof = await evaluateStopProof(changeID, current, mode);
      if (
        current.runtimeState === "stopped" &&
        current.intentAttemptID &&
        !proof.unsubmittedBootstrap &&
        !proof.offlineSettled
      )
        return false;
      if (current.intentAttemptID && current.intentAttemptID !== current.attemptID) return false;
      if (
        current.runtimeState !== "stopped" &&
        !proof.offlineSettled &&
        !proof.unsubmittedBootstrap
      ) {
        if (!(await dispatchLiveStop(database, hub, usage, changeID, current, mode))) return false;
      }
      if (proof.offlineSettled && current.turnID && current.turnState === "stopped") {
        // Compute is already stopped/paused, so preserve the existing journal
        // and mark any unobserved consumption unknown, never zero.
        await usage.settle(current.turnID, "interrupted");
      }
      return commitStopConfirmation(database, changeID, current, proof);
    },
  };
}
