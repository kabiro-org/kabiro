import { expect, test } from "bun:test";
import { createChangeAdmission } from "../../apps/kabiro/src/agents/agent/change-admission";
import { createAgentTurnStore } from "../../apps/kabiro/src/agents/agent/turn-store";
import { fixture } from "../fixtures/change-agent-turns";

test.each(["retained session", "before session"] as const)(
  "failed capacity admission exposes failure instead of automatic wait without erasing the refusal: %s",
  async (phase) => {
    const owned = await fixture();
    const controller = owned.controller();
    try {
      if (phase === "before session")
        await owned.database
          .client`UPDATE kabiro.change SET session_state=NULL,session_runtime_attempt_id=NULL,opencode_session_id=NULL,session_created_by=NULL,session_updated_at=NULL,session_active_turn_id=NULL,session_stop_pending=false,meta=meta - ARRAY['sessionActiveInboxId','sessionLastError','sessionCreatedAt','sessionStopDispatched','sessionStopId','sessionStopTurnId','sessionNativeSessionConfirmedAt','sessionImplementationSessionId','sessionImplementationSessionConfirmedAt'] WHERE id=${owned.changeID}`;
      const accepted = await createChangeAdmission(owned.database, "owned-model").admit(
        owned.changeID,
        owned.userID,
        phase === "before session"
          ? { kind: "change-start", commandId: crypto.randomUUID() }
          : {
              kind: "change-prompt",
              commandId: crypto.randomUUID(),
              text: "Wait for owned capacity",
            },
      );
      await owned.database.client`UPDATE kabiro.runtime_attempt SET state='starting'
      WHERE id=${owned.attemptID}`;
      await owned.database
        .client`UPDATE kabiro.runtime_attempt SET meta=meta || '{"computeWaitReason":"compute-capacity"}'::jsonb
      WHERE id=${owned.attemptID}`;
      const before = await owned.database.client`
        SELECT meta->>'computeWaitReason' AS reason FROM kabiro.runtime_attempt
        WHERE id=${owned.attemptID}`;
      expect((await controller.get(owned.changeID, undefined, false, false)).computeWait).toBe(
        "compute-capacity",
      );
      const store = createAgentTurnStore(owned.database);
      const leased = await store.claimPending(accepted.turn.id);
      if (!leased?.ownerToken) throw Error("Owned capacity turn lease missing");
      expect(
        await store.failPending(leased.id, leased.ownerToken, "Owned capacity admission failed"),
      ).toBe(true);
      const failed = await controller.get(owned.changeID, undefined, false, false);
      expect(failed.state).toBe("failed");
      expect(failed.computeWait).toBeNull();
      expect(
        await owned.database.client`
          SELECT meta->>'computeWaitReason' AS reason FROM kabiro.runtime_attempt
          WHERE id=${owned.attemptID}`,
      ).toEqual(before);
      expect((await store.get(leased.id))?.state).toBe("failed");
      expect(owned.requests()).toBe(0);
    } finally {
      await controller.shutdown();
      await owned.dispose();
    }
  },
  60_000,
);
