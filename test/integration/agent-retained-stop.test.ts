import { expect, test } from "bun:test";
import { unknownCounters } from "#domain/conversation/usage";
import { createChangeAdmission } from "../../apps/kabiro/src/agents/agent/change-admission";
import { createChangeAgentStop } from "../../apps/kabiro/src/agents/agent/stop";
import { createUsageJournal } from "../../apps/kabiro/src/platform/usage/journal";
import { buildModelID, fixture } from "../fixtures/change-agent-turns";

test.each(["stopped", "paused"] as const)(
  "a %s reused Session settles its saved Stop cleanly without live OpenCode requests",
  async (runtimeState) => {
    const owned = await fixture();
    const connected = owned.hub.connected;
    owned.hub.connected = () => false;
    try {
      const admitted = await createChangeAdmission(owned.database, buildModelID).admit(
        owned.changeID,
        owned.userID,
        { kind: "change-repair", commandId: crypto.randomUUID(), text: "Retained repair" },
      );
      await owned.database.client`UPDATE kabiro.agent_turn
        SET coding_runtime_attempt_id=${owned.attemptID} WHERE id=${admitted.turn.id}`;
      await owned.database.client`UPDATE kabiro.change
        SET session_state='starting',session_active_turn_id=${admitted.turn.id} WHERE id=${owned.changeID}`;
      const stop = createChangeAgentStop(owned.database, owned.hub);
      await stop.persist(owned.changeID);
      await owned.database.client`UPDATE kabiro.runtime_attempt SET state=${runtimeState}
        WHERE id=${owned.attemptID}`;
      const [before] = await owned.database.client<
        {
          stop_id: string;
          runtime_attempt_id: string;
          opencode_session_id: string;
          stop_turn_id: string;
        }[]
      >`
        SELECT meta->>'sessionStopId' AS stop_id,session_runtime_attempt_id AS runtime_attempt_id,opencode_session_id,meta->>'sessionStopTurnId' AS stop_turn_id
        FROM kabiro.change WHERE id=${owned.changeID}`;
      if (!before) throw new Error("Owned saved Stop is missing");
      const operationID = `turn:${admitted.turn.id}`;
      await createUsageJournal(owned.database).begin({
        id: operationID,
        projectID: owned.projectID,
        userID: owned.userID,
        purpose: "coding",
        engine: "opencode",
        provider: "openai",
        model: buildModelID,
        rate: null,
      });
      expect(await stop.confirm(owned.changeID)).toBe(true);
      const [after] = await owned.database.client`
        SELECT meta->>'sessionStopId' AS stop_id,session_runtime_attempt_id AS runtime_attempt_id,opencode_session_id,meta->>'sessionStopTurnId' AS stop_turn_id,session_stop_pending AS stop_pending
        FROM kabiro.change WHERE id=${owned.changeID}`;
      expect(after).toEqual({ ...before, stop_pending: false });
      expect(owned.requests()).toBe(0);
      expect(owned.interrupts()).toBe(0);
      expect(owned.commitCalls).toEqual([]);
      const [operation] = await owned.database.client<{ outcome: string; settled: boolean }[]>`
        SELECT outcome,settled_at IS NOT NULL AS settled FROM kabiro.usage_operation WHERE id=${operationID}`;
      expect(operation).toEqual({ outcome: "interrupted", settled: true });
      const [usage] = await owned.database.client<{ counters: unknown; nano_usd: string | null }[]>`
        SELECT counters,nano_usd::text FROM kabiro.usage_entry WHERE operation_id=${operationID}`;
      expect(usage).toEqual({ counters: unknownCounters(), nano_usd: null });
      expect(
        await owned.database
          .client`SELECT id FROM kabiro.agent_turn WHERE change_id=${owned.changeID}`,
      ).toHaveLength(1);
    } finally {
      owned.hub.connected = connected;
      await owned.dispose();
    }
  },
);
