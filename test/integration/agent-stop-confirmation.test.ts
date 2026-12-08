import { expect, test } from "bun:test";
import { createChangeAdmission } from "../../apps/kabiro/src/agent/change-admission";
import { createChangeAgentStop } from "../../apps/kabiro/src/agent/stop";
import { buildModelID, fixture } from "../fixtures/change-agent-turns";

type Owned = Awaited<ReturnType<typeof fixture>>;
const uid = () => crypto.randomUUID();

async function savedStop(owned: Owned, dispatched: boolean) {
  const stop = createChangeAgentStop(owned.database, owned.hub);
  await stop.persist(owned.changeID);
  const [row] = await owned.database.client<Array<{ stopID: string }>>`
    UPDATE kabiro.change SET session_stop_dispatched = ${dispatched}
    WHERE id = ${owned.changeID} RETURNING session_stop_id AS "stopID"`;
  if (!row) throw new Error("Owned Stop required");
  return row.stopID;
}

test.each(["stopped", "paused"] as const)(
  "a reused Session settles Stop cleanly when compute is already %s",
  async (runtimeState) => {
    const owned = await fixture();
    const sql = owned.database.client;
    try {
      const admitted = await createChangeAdmission(owned.database, buildModelID).admit(
        owned.changeID,
        owned.userID,
        {
          kind: "change-prompt",
          commandId: uid(),
          text: "Retained Session settles cleanly when compute is offline",
        },
      );
      const [intent] = await sql<{ bootstrap: boolean }[]>`
        UPDATE kabiro.agent_turn SET coding_runtime_attempt_id=${owned.attemptID}
        WHERE id=${admitted.turn.id} RETURNING coding_bootstrap AS bootstrap`;
      expect(intent?.bootstrap).toBe(false);
      await sql`UPDATE kabiro.change SET session_native_session_confirmed_at=NULL,session_active_turn_id=${admitted.turn.id},session_state='starting' WHERE id=${owned.changeID}`;
      const stop = createChangeAgentStop(owned.database, owned.hub);
      await stop.persist(owned.changeID);
      await sql`UPDATE kabiro.runtime_attempt SET state=${runtimeState} WHERE id=${owned.attemptID}`;
      expect(await stop.confirm(owned.changeID)).toBe(true);
      expect([owned.interrupts(), owned.requests()]).toEqual([0, 0]);
    } finally {
      await owned.dispose();
    }
  },
);

test.each([false, true])(
  "a stopped fresh Session settles cleanly without live requests, confirmed=%s",
  async (confirmed) => {
    const owned = await fixture();
    const sql = owned.database.client;
    const connected = owned.hub.connected;
    owned.hub.connected = () => false;
    try {
      await sql`UPDATE kabiro.change SET session_state=NULL,session_runtime_attempt_id=NULL,opencode_session_id=NULL,session_active_inbox_id=NULL,session_last_error=NULL,session_created_by=NULL,session_created_at=NULL,session_updated_at=NULL,session_active_turn_id=NULL,session_stop_pending=false,session_stop_dispatched=false,session_stop_id=NULL,session_stop_turn_id=NULL,session_native_session_confirmed_at=NULL,session_implementation_session_id=NULL,session_implementation_session_confirmed_at=NULL WHERE id=${owned.changeID}`;
      const admitted = await createChangeAdmission(owned.database, buildModelID).admit(
        owned.changeID,
        owned.userID,
        { kind: "change-start", commandId: uid() },
      );
      const [intent] = await sql<{ sessionID: string; bootstrap: boolean }[]>`
        UPDATE kabiro.agent_turn SET coding_runtime_attempt_id=${owned.attemptID}
        WHERE id=${admitted.turn.id} RETURNING coding_session_id AS "sessionID",coding_bootstrap AS bootstrap`;
      if (!intent?.bootstrap) throw new Error("Expected a fresh native Session");
      await sql`UPDATE kabiro.change SET session_runtime_attempt_id=${owned.attemptID},opencode_session_id=${intent.sessionID},session_state='starting',session_created_by=${owned.userID},session_created_at=now(),session_updated_at=now(),session_active_turn_id=${admitted.turn.id},session_native_session_confirmed_at=CASE WHEN ${confirmed} THEN now() ELSE NULL END WHERE id=${owned.changeID}`;
      const stop = createChangeAgentStop(owned.database, owned.hub);
      await stop.persist(owned.changeID);
      await sql`UPDATE kabiro.runtime_attempt SET state='stopped' WHERE id=${owned.attemptID}`;
      expect(await stop.confirm(owned.changeID)).toBe(true);
      expect(
        (
          await sql<
            { pending: boolean }[]
          >`SELECT session_stop_pending AS pending FROM kabiro.change WHERE id=${owned.changeID}`
        )[0]?.pending,
      ).toBe(false);
      expect((await owned.turn(admitted.turn.commandId))?.state).toBe("stopped");
      expect([owned.interrupts(), owned.requests()]).toEqual([0, 0]);
      expect(owned.commitCalls).toEqual([]);
    } finally {
      owned.hub.connected = connected;
      await owned.dispose();
    }
  },
);

test.each([true, false])(
  "explicit Stop confirmation never dispatches interruption, dispatched=%s",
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
      const stopID = await savedStop(owned, dispatched);
      if (dispatched) {
        await owned.database.client`UPDATE kabiro.change
          SET session_last_error='Execution outcome uncertain. Stop or resolve this turn before new Build work.'
          WHERE id=${owned.changeID}`;
      }
      expect((await controller.get(owned.changeID)).stopId).toBe(stopID);
      const result = await controller.recheckStop(owned.changeID, stopID);
      expect(result).toMatchObject({
        state: "stopped",
        stopPending: !dispatched,
        stopId: dispatched ? null : stopID,
      });
      if (dispatched) expect(result.lastError).toBeNull();
      expect(methods.every((m) => m === "GET")).toBe(true);
      expect([owned.interrupts(), owned.requests()]).toEqual([0, 0]);
      expect(owned.commitCalls).toEqual([]);
    } finally {
      await controller.shutdown();
      owned.hub.request = request;
      await owned.dispose();
    }
  },
);

test("a stale explicit confirmation cannot check or overwrite a newer Stop", async () => {
  const owned = await fixture();
  const controller = owned.controller();
  try {
    await savedStop(owned, true);
    await owned.database
      .client`UPDATE kabiro.change SET session_last_error = 'Owned current Stop' WHERE id = ${owned.changeID}`;
    await expect(controller.recheckStop(owned.changeID, uid())).rejects.toMatchObject({
      code: "conflict",
    });
    expect(await controller.get(owned.changeID)).toMatchObject({
      stopPending: true,
      lastError: "Owned current Stop",
    });
    expect([owned.interrupts(), owned.requests()]).toEqual([0, 0]);
  } finally {
    await controller.shutdown();
    await owned.dispose();
  }
});

test.each(["Stop", "generation"] as const)(
  "late read-only confirmation cannot clear a changed %s",
  async (changed) => {
    const owned = await fixture();
    const controller = owned.controller();
    const request = owned.hub.request.bind(owned.hub);
    const [entered, release] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    owned.hub.request = async (...args) => {
      if (new URL(args[2].url).pathname.endsWith("/message")) {
        entered.resolve();
        await release.promise;
        return Response.json({ data: [], cursor: {} });
      }
      return request(...args);
    };
    let checking: ReturnType<typeof controller.recheckStop> | undefined;
    try {
      const stopID = await savedStop(owned, true);
      checking = controller.recheckStop(owned.changeID, stopID);
      await entered.promise;
      if (changed === "Stop") {
        await owned.database
          .client`UPDATE kabiro.change SET session_stop_id = ${uid()}, session_last_error = 'Owned newer Stop' WHERE id = ${owned.changeID}`;
      } else {
        await owned.database
          .client`UPDATE kabiro.change SET runtime_attempt_id = NULL WHERE id = ${owned.changeID}`;
      }
      release.resolve();
      expect(await checking).toMatchObject({
        stopPending: true,
        lastError: expect.stringContaining(changed === "Stop" ? "Owned newer Stop" : "generation"),
      });
      expect([owned.interrupts(), owned.requests()]).toEqual([0, 0]);
      expect(owned.commitCalls).toEqual([]);
    } finally {
      release.resolve();
      await checking?.catch(() => {});
      await controller.shutdown();
      owned.hub.request = request;
      await owned.dispose();
    }
  },
);
