import { describe, expect, test } from "bun:test";
import { unknownCounters } from "#domain/usage";
import { createChangeAdmission } from "../../apps/kabiro/src/agents/agent/change-admission";
import { createChangeAgentStop } from "../../apps/kabiro/src/agents/agent/stop";
import { createUsageJournal } from "../../apps/kabiro/src/platform/usage/journal";
import { buildModelID, fixture } from "../fixtures/change-agent-turns";
import { eventually } from "../fixtures/kabiro-process";

type Owned = Awaited<ReturnType<typeof fixture>>;
const uid = () => crypto.randomUUID();

async function savedStop(owned: Owned, dispatched: boolean) {
  const stop = createChangeAgentStop(owned.database, owned.hub);
  await stop.persist(owned.changeID);
  const [row] = await owned.database.client<Array<{ stopID: string }>>`
    UPDATE kabiro.change SET meta=meta || jsonb_build_object('sessionStopDispatched', ${dispatched}::boolean)
    WHERE id=${owned.changeID} RETURNING meta->>'sessionStopId' AS "stopID"`;
  if (!row) throw new Error("Owned Stop required");
  return { stop, stopID: row.stopID };
}

describe("Agent Stop lifecycle", () => {
  test.each(["stopped", "paused"] as const)(
    "%s compute settles retained Stop offline and records interrupted usage",
    async (runtimeState) => {
      const owned = await fixture();
      const connected = owned.hub.connected;
      owned.hub.connected = () => false;
      try {
        const admitted = await createChangeAdmission(owned.database, buildModelID).admit(
          owned.changeID,
          owned.userID,
          { kind: "change-repair", commandId: uid(), text: "Retained repair" },
        );
        await owned.database
          .client`UPDATE kabiro.agent_turn SET coding_runtime_attempt_id=${owned.attemptID} WHERE id=${admitted.turn.id}`;
        await owned.database
          .client`UPDATE kabiro.change SET session_state='starting',session_active_turn_id=${admitted.turn.id} WHERE id=${owned.changeID}`;
        const stop = createChangeAgentStop(owned.database, owned.hub);
        await stop.persist(owned.changeID);
        await owned.database
          .client`UPDATE kabiro.runtime_attempt SET state=${runtimeState} WHERE id=${owned.attemptID}`;
        const opID = `turn:${admitted.turn.id}`;
        await createUsageJournal(owned.database).begin({
          id: opID,
          projectID: owned.projectID,
          userID: owned.userID,
          purpose: "coding",
          engine: "opencode",
          provider: "openai",
          model: buildModelID,
          rate: null,
        });
        expect(await stop.confirm(owned.changeID)).toBe(true);
        expect([owned.requests(), owned.interrupts(), owned.commitCalls.length]).toEqual([0, 0, 0]);
        const [op] = await owned.database.client<{ outcome: string; settled: boolean }[]>`
          SELECT outcome,settled_at IS NOT NULL AS settled FROM kabiro.usage_operation WHERE id=${opID}`;
        const [usage] = await owned.database.client<
          { counters: unknown; nano_usd: string | null }[]
        >`
          SELECT e.value->'counters' AS counters,e.value->>'nanoUsd' AS nano_usd FROM kabiro.usage_operation op, jsonb_each(op.entries) e WHERE op.id=${opID}`;
        expect(op).toEqual({ outcome: "interrupted", settled: true });
        expect(usage).toEqual({ counters: unknownCounters(), nano_usd: null });
      } finally {
        owned.hub.connected = connected;
        await owned.dispose();
      }
    },
  );

  test.each([true, false])(
    "explicit recheckStop uses read-only checks and rejects stale stopID, dispatched=%s",
    async (dispatched) => {
      const owned = await fixture();
      const controller = owned.controller();
      const request = owned.hub.request.bind(owned.hub);
      const methods: string[] = [];
      owned.hub.request = async (...args) => {
        methods.push(args[2].method);
        return new URL(args[2].url).pathname.endsWith("/message")
          ? Response.json({ data: [], cursor: {} })
          : request(...args);
      };
      try {
        const { stopID } = await savedStop(owned, dispatched);
        await expect(controller.recheckStop(owned.changeID, uid())).rejects.toMatchObject({
          code: "conflict",
        });
        expect(await controller.recheckStop(owned.changeID, stopID)).toMatchObject({
          state: "stopped",
          stopPending: !dispatched,
          stopId: dispatched ? null : stopID,
        });
        expect(methods.every((m) => m === "GET")).toBe(true);
        expect([owned.interrupts(), owned.requests()]).toEqual([0, 0]);
      } finally {
        await controller.shutdown();
        owned.hub.request = request;
        await owned.dispose();
      }
    },
  );

  test.each([
    ["ready", "Ordered history has not proved"],
    ["undispatched", "Interruption has not been dispatched"],
    ["disconnected", "Live Workspace status is unavailable"],
    ["session-missing", "OpenCode Session is not yet identifiable"],
    ["assigned-paused", "Paused compute retains assigned input"],
    ["generation-changed", "different Workspace generation"],
  ] as const)(
    "Stop recovery summary reports %s without triggering execution",
    async (prerequisite, reason) => {
      const owned = await fixture();
      const sql = owned.database.client;
      const connected = owned.hub.connected;
      try {
        if (prerequisite === "assigned-paused") {
          const admitted = await createChangeAdmission(owned.database, buildModelID).admit(
            owned.changeID,
            owned.userID,
            { kind: "change-prompt", commandId: uid(), text: "Assigned input" },
          );
          await sql`UPDATE kabiro.agent_turn SET coding_runtime_attempt_id=${owned.attemptID} WHERE id=${admitted.turn.id}`;
          await sql`UPDATE kabiro.runtime_attempt SET state='paused' WHERE id=${owned.attemptID}`;
        }
        if (prerequisite === "disconnected") owned.hub.connected = () => false;
        if (prerequisite === "session-missing")
          await sql`UPDATE kabiro.change SET opencode_session_id=NULL,meta=meta || jsonb_build_object('sessionNativeSessionConfirmedAt', NULL::text) WHERE id=${owned.changeID}`;
        if (prerequisite === "generation-changed")
          await sql`UPDATE kabiro.change SET runtime_attempt_id=NULL WHERE id=${owned.changeID}`;
        const stop = createChangeAgentStop(owned.database, owned.hub);
        await stop.persist(owned.changeID);
        if (prerequisite === "ready")
          await sql`UPDATE kabiro.change SET meta=meta || jsonb_build_object('sessionStopDispatched', true) WHERE id=${owned.changeID}`;
        const [row] = await sql<Array<{ stopID: string; sessionID: string | null }>>`
          SELECT meta->>'sessionStopId' AS "stopID", opencode_session_id AS "sessionID" FROM kabiro.change WHERE id=${owned.changeID}`;
        if (!row) throw new Error("Stop target required");
        await stop.recordUnconfirmed(owned.changeID, { ...row, attemptID: owned.attemptID });
        expect(await owned.controller().get(owned.changeID)).toMatchObject({
          state: "stopped",
          stopPending: true,
          lastError: expect.stringContaining(reason),
        });
        expect([owned.interrupts(), owned.requests()]).toEqual([0, 0]);
      } finally {
        owned.hub.connected = connected;
        await owned.dispose();
      }
    },
  );

  test("controller recovery confirms a saved unconfirmed Stop without replaying interruption", async () => {
    const owned = await fixture();
    const request = owned.hub.request.bind(owned.hub);
    owned.hub.request = async (...args) =>
      new URL(args[2].url).pathname.endsWith("/message")
        ? Response.json({ data: [], cursor: {} })
        : request(...args);
    const controller = owned.controller();
    try {
      const { stop, stopID } = await savedStop(owned, true);
      await stop.recordUnconfirmed(owned.changeID, {
        stopID,
        attemptID: owned.attemptID,
        sessionID: owned.sessionID,
      });
      await controller.recover();
      await eventually(
        () => controller.get(owned.changeID),
        (c) => !c.stopPending,
        "Stop did not settle",
      );
      expect(await controller.get(owned.changeID)).toMatchObject({
        stopPending: false,
        lastError: null,
      });
      expect([owned.interrupts(), owned.requests()]).toEqual([0, 0]);
    } finally {
      await controller.shutdown();
      owned.hub.request = request;
      await owned.dispose();
    }
  });
});
