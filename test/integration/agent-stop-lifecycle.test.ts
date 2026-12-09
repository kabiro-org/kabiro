import { describe, expect, spyOn, test } from "bun:test";
import { unknownCounters } from "#domain/usage";
import { createChangeAdmission } from "../../apps/kabiro/src/agents/agent/change-admission";
import { createChangeAgentStop } from "../../apps/kabiro/src/agents/agent/stop";
import { createUsageJournal } from "../../apps/kabiro/src/platform/usage/journal";
import { buildModelID, fixture } from "../fixtures/change-agent-turns";
import { eventually } from "../fixtures/kabiro-process";

type Owned = Awaited<ReturnType<typeof fixture>>;

const uid = () => crypto.randomUUID();

const isLatestMessage = (input: Request) => {
  const url = new URL(input.url);
  return url.pathname.endsWith("/message") && url.searchParams.get("limit") === "1";
};

async function savedStop(owned: Owned, dispatched: boolean) {
  const stop = createChangeAgentStop(owned.database, owned.hub);
  await stop.persist(owned.changeID);
  const [row] = await owned.database.client<Array<{ stopID: string }>>`
    UPDATE kabiro.change SET meta = meta || jsonb_build_object('sessionStopDispatched', ${dispatched}::boolean)
    WHERE id = ${owned.changeID} RETURNING meta->>'sessionStopId' AS "stopID"`;
  if (!row) throw new Error("Owned Stop required");
  return { stop, stopID: row.stopID };
}

describe("retained Agent Stop settlement", () => {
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
          { kind: "change-repair", commandId: uid(), text: "Retained repair" },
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
        const [usage] = await owned.database.client<
          { counters: unknown; nano_usd: string | null }[]
        >`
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
});

describe("Agent Stop confirmation", () => {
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
          WHERE id=${admitted.turn.id} RETURNING (meta->>'codingBootstrap')::boolean AS bootstrap`;
        expect(intent?.bootstrap).toBe(false);
        await sql`UPDATE kabiro.change SET meta=meta || jsonb_build_object('sessionNativeSessionConfirmedAt', NULL::text),session_active_turn_id=${admitted.turn.id},session_state='starting' WHERE id=${owned.changeID}`;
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
        await sql`UPDATE kabiro.change SET session_state=NULL,session_runtime_attempt_id=NULL,opencode_session_id=NULL,session_created_by=NULL,session_updated_at=NULL,session_active_turn_id=NULL,session_stop_pending=false,meta=meta - ARRAY['sessionActiveInboxId','sessionLastError','sessionCreatedAt','sessionStopDispatched','sessionStopId','sessionStopTurnId','sessionNativeSessionConfirmedAt','sessionImplementationSessionId','sessionImplementationSessionConfirmedAt'] WHERE id=${owned.changeID}`;
        const admitted = await createChangeAdmission(owned.database, buildModelID).admit(
          owned.changeID,
          owned.userID,
          { kind: "change-start", commandId: uid() },
        );
        const [intent] = await sql<{ sessionID: string; bootstrap: boolean }[]>`
          UPDATE kabiro.agent_turn SET coding_runtime_attempt_id=${owned.attemptID}
          WHERE id=${admitted.turn.id} RETURNING coding_session_id AS "sessionID",(meta->>'codingBootstrap')::boolean AS bootstrap`;
        if (!intent?.bootstrap) throw new Error("Expected a fresh native Session");
        await sql`UPDATE kabiro.change SET session_runtime_attempt_id=${owned.attemptID},opencode_session_id=${intent.sessionID},session_state='starting',session_created_by=${owned.userID},session_updated_at=now(),session_active_turn_id=${admitted.turn.id},meta=meta || jsonb_build_object('sessionCreatedAt', now()::text, 'sessionNativeSessionConfirmedAt', CASE WHEN ${confirmed} THEN now()::text ELSE NULL::text END) WHERE id=${owned.changeID}`;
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
        const { stopID } = await savedStop(owned, dispatched);
        if (dispatched) {
          await owned.database.client`UPDATE kabiro.change
            SET meta = meta || jsonb_build_object('sessionLastError', 'Execution outcome uncertain. Stop or resolve this turn before new Build work.'::text)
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
        .client`UPDATE kabiro.change SET meta = meta || jsonb_build_object('sessionLastError', 'Owned current Stop'::text) WHERE id = ${owned.changeID}`;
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
        const { stopID } = await savedStop(owned, true);
        checking = controller.recheckStop(owned.changeID, stopID);
        await entered.promise;
        if (changed === "Stop") {
          await owned.database
            .client`UPDATE kabiro.change SET meta = meta || jsonb_build_object('sessionStopId', ${uid()}::text, 'sessionLastError', 'Owned newer Stop'::text) WHERE id = ${owned.changeID}`;
        } else {
          await owned.database
            .client`UPDATE kabiro.change SET runtime_attempt_id = NULL WHERE id = ${owned.changeID}`;
        }
        release.resolve();
        expect(await checking).toMatchObject({
          stopPending: true,
          lastError: expect.stringContaining(
            changed === "Stop" ? "Owned newer Stop" : "generation",
          ),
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
});

describe("Agent Stop observation", () => {
  test("automatic Stop observation ends without clearing the admission barrier or replaying work", async () => {
    const owned = await fixture();
    const controller = owned.controller();
    const request = owned.hub.request.bind(owned.hub);
    const sleep = Bun.sleep;
    const intervals: number[] = [];
    let historyReads = 0;
    let emptyHistory = false;
    owned.hub.request = async (...args) => {
      if (isLatestMessage(args[2])) {
        if (!emptyHistory) historyReads += 1;
        return Response.json({
          data: emptyHistory ? [] : [{ id: "owned-incomplete-message" }],
          cursor: {},
        });
      }
      return request(...args);
    };
    const clock = spyOn(Bun, "sleep").mockImplementation(async (duration) => {
      if (typeof duration !== "number" || duration < 1_000) return sleep(duration);
      intervals.push(duration);
      if (intervals.length >= 5) throw new Error("Owned observer exceeded its observation budget");
    });
    try {
      await savedStop(owned, true);
      await controller.recover();
      for (let read = 0; read < 100; read += 1) {
        const state = await controller.get(owned.changeID);
        if (state.lastError?.startsWith("Stop remains unconfirmed") || intervals.length >= 5) break;
        await sleep(10);
      }
      expect(intervals).toEqual([1_000, 1_000, 1_000, 1_000]);
      expect(historyReads).toBe(5);
      const state = await controller.get(owned.changeID);
      expect(state).toMatchObject({
        state: "stopped",
        stopPending: true,
        lastError: expect.stringContaining("Stop remains unconfirmed"),
      });
      const readsAfter = historyReads;
      await controller.get(owned.changeID);
      await controller.get(owned.changeID);
      expect(historyReads).toBe(readsAfter);
      await expect(
        createChangeAdmission(owned.database, buildModelID).admit(owned.changeID, owned.userID, {
          kind: "change-prompt",
          commandId: uid(),
          text: "Do not bypass an exhausted Stop observer",
        }),
      ).rejects.toMatchObject({ code: "conflict" });
      expect([owned.interrupts(), owned.requests()]).toEqual([0, 0]);
      expect(owned.commitCalls).toEqual([]);
      expect(await owned.controller().get(owned.changeID)).toMatchObject({
        stopPending: true,
        lastError: state.lastError,
      });
      emptyHistory = true;
      await controller.recoverRuntimeWork(owned.attemptID);
      await eventually(
        () => controller.get(owned.changeID),
        (current) => !current.stopPending,
        "A later ready observation did not resume the saved Stop",
      );
      expect(await controller.get(owned.changeID)).toMatchObject({
        stopPending: false,
        lastError: null,
      });
      const settledReads = historyReads;
      await controller.recoverRuntimeWork(owned.attemptID);
      expect(historyReads).toBe(settledReads);
      expect([owned.interrupts(), owned.requests()]).toEqual([0, 0]);
    } finally {
      await controller.shutdown();
      clock.mockRestore();
      owned.hub.request = request;
      await owned.dispose();
    }
  });

  test("runtime readiness during the final stale Stop read retains one follow-up observation", async () => {
    const owned = await fixture();
    const controller = owned.controller();
    const request = owned.hub.request.bind(owned.hub);
    const sleep = Bun.sleep;
    const [entered, release] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    let historyReads = 0;
    let historySettled = false;
    owned.hub.request = async (...args) => {
      if (isLatestMessage(args[2])) {
        const empty = historySettled;
        if (++historyReads === 5) {
          entered.resolve();
          await release.promise;
        }
        return Response.json({
          data: empty ? [] : [{ id: "owned-final-stale-message" }],
          cursor: {},
        });
      }
      return request(...args);
    };
    const clock = spyOn(Bun, "sleep").mockImplementation((d) =>
      typeof d === "number" && d >= 1_000 ? Promise.resolve() : sleep(d),
    );
    try {
      await savedStop(owned, true);
      await controller.recover();
      await entered.promise;
      await controller.recoverRuntimeWork(owned.attemptID);
      historySettled = true;
      release.resolve();
      await eventually(
        () => controller.get(owned.changeID),
        (current) => !current.stopPending,
        "Readiness was lost while the final stale Stop observation was in flight",
      );
      expect(historyReads).toBe(6);
      expect([owned.interrupts(), owned.requests()]).toEqual([0, 0]);
      expect(owned.commitCalls).toEqual([]);
    } finally {
      release.resolve();
      await controller.shutdown();
      clock.mockRestore();
      owned.hub.request = request;
      await owned.dispose();
    }
  });

  test.each([
    ["ready", "Ordered history has not proved"],
    ["undispatched", "Interruption has not been dispatched"],
    ["disconnected", "Live Workspace status is unavailable"],
    ["starting", "Live Workspace status is unavailable"],
    ["session-missing", "OpenCode Session is not yet identifiable"],
    ["assigned-stopped", "Stopped compute cannot prove"],
    ["assigned-paused", "Paused compute retains assigned input"],
    ["generation-changed", "different Workspace generation"],
  ] as const)(
    "Stop recovery summary describes %s without new execution",
    async (prerequisite, reason) => {
      const owned = await fixture();
      const sql = owned.database.client;
      const connected = owned.hub.connected;
      try {
        if (prerequisite === "assigned-stopped" || prerequisite === "assigned-paused") {
          const admitted = await createChangeAdmission(owned.database, buildModelID).admit(
            owned.changeID,
            owned.userID,
            { kind: "change-prompt", commandId: uid(), text: "Owned assigned input" },
          );
          await sql`UPDATE kabiro.agent_turn SET coding_runtime_attempt_id = ${owned.attemptID} WHERE id = ${admitted.turn.id}`;
          await sql`UPDATE kabiro.runtime_attempt SET state = ${prerequisite === "assigned-paused" ? "paused" : "stopped"} WHERE id = ${owned.attemptID}`;
        }
        if (prerequisite === "disconnected") owned.hub.connected = () => false;
        if (prerequisite === "starting")
          await sql`UPDATE kabiro.runtime_attempt SET state = 'starting' WHERE id = ${owned.attemptID}`;
        if (prerequisite === "session-missing")
          await sql`UPDATE kabiro.change SET opencode_session_id = NULL, meta = meta || jsonb_build_object('sessionNativeSessionConfirmedAt', NULL::text) WHERE id = ${owned.changeID}`;
        if (prerequisite === "generation-changed")
          await sql`UPDATE kabiro.change SET runtime_attempt_id = NULL WHERE id = ${owned.changeID}`;
        const stop = createChangeAgentStop(owned.database, owned.hub);
        await stop.persist(owned.changeID);
        if (prerequisite === "ready")
          await sql`UPDATE kabiro.change SET meta = meta || jsonb_build_object('sessionStopDispatched', true) WHERE id = ${owned.changeID}`;
        const [row] = await sql<Array<{ stopID: string; sessionID: string | null }>>`
          SELECT meta->>'sessionStopId' AS "stopID", opencode_session_id AS "sessionID" FROM kabiro.change WHERE id = ${owned.changeID}`;
        if (!row) throw new Error("Owned Stop target required");
        await stop.recordUnconfirmed(owned.changeID, { ...row, attemptID: owned.attemptID });
        expect(await owned.controller().get(owned.changeID)).toMatchObject({
          state: "stopped",
          stopPending: true,
          lastError: expect.stringContaining(reason),
        });
        expect([owned.interrupts(), owned.requests()]).toEqual([0, 0]);
        expect(owned.commitCalls).toEqual([]);
      } finally {
        owned.hub.connected = connected;
        await owned.dispose();
      }
    },
  );

  test("an exhausted old observer cannot overwrite or dispatch a newer Stop", async () => {
    const owned = await fixture();
    try {
      const stop = createChangeAgentStop(owned.database, owned.hub);
      await stop.persist(owned.changeID);
      const [row] = await owned.database.client<Array<{ stopID: string }>>`
        SELECT meta->>'sessionStopId' AS "stopID" FROM kabiro.change WHERE id = ${owned.changeID}`;
      if (!row) throw new Error("Owned Stop target required");
      const oldTarget = { ...row, attemptID: owned.attemptID, sessionID: owned.sessionID };
      await owned.database
        .client`UPDATE kabiro.change SET meta = meta || jsonb_build_object('sessionStopId', ${uid()}::text, 'sessionLastError', 'Owned newer Stop detail'::text) WHERE id = ${owned.changeID}`;
      await stop.recordUnconfirmed(owned.changeID, oldTarget);
      expect(await stop.confirm(owned.changeID, oldTarget.stopID)).toBe(true);
      expect(await owned.controller().get(owned.changeID)).toMatchObject({
        stopPending: true,
        lastError: "Owned newer Stop detail",
      });
      expect([owned.interrupts(), owned.requests()]).toEqual([0, 0]);
    } finally {
      await owned.dispose();
    }
  });

  test("a later pending Stop gets its own observer while the previous observer sleeps", async () => {
    const owned = await fixture();
    const controller = owned.controller();
    const request = owned.hub.request.bind(owned.hub);
    const sleep = Bun.sleep;
    const [firstWait, release] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    let waits = 0;
    let empty = false;
    let newerInboxUnavailable = false;
    owned.hub.request = async (...args) => {
      const url = new URL(args[2].url);
      if (newerInboxUnavailable && url.pathname.endsWith("/inbox"))
        throw new Error("Owned newer Inbox read is unavailable");
      if (isLatestMessage(args[2]))
        return Response.json({
          data: empty ? [] : [{ id: "owned-incomplete-message" }],
          cursor: {},
        });
      return request(...args);
    };
    const clock = spyOn(Bun, "sleep").mockImplementation(async (duration) => {
      if (duration !== 1_000) return sleep(duration);
      if (++waits === 1) {
        firstWait.resolve();
        await release.promise;
      }
    });
    try {
      const { stop } = await savedStop(owned, true);
      await controller.recover();
      await firstWait.promise;
      empty = true;
      expect(await stop.confirm(owned.changeID)).toBe(true);
      const next = await createChangeAdmission(owned.database, buildModelID).admit(
        owned.changeID,
        owned.userID,
        { kind: "change-prompt", commandId: uid(), text: "Owned later Stop target" },
      );
      await owned.database.client.begin(async (tx) => {
        await tx`UPDATE kabiro.agent_turn SET coding_runtime_attempt_id=${owned.attemptID} WHERE id=${next.turn.id}`;
        await tx`UPDATE kabiro.change SET session_state='starting',session_active_turn_id=${next.turn.id} WHERE id=${owned.changeID}`;
      });
      await savedStop(owned, true);
      empty = false;
      newerInboxUnavailable = true;
      await controller.recover();
      let state = await controller.get(owned.changeID);
      for (let read = 0; read < 100 && !state.lastError; read += 1) {
        await sleep(10);
        state = await controller.get(owned.changeID);
      }
      expect(state).toMatchObject({
        stopPending: true,
        lastError: expect.stringContaining("Stop remains unconfirmed"),
        turn: { id: next.turn.id, state: "stopped" },
      });
      expect(waits).toBe(5);
      release.resolve();
      await controller.shutdown();
      expect(await controller.get(owned.changeID)).toMatchObject({ lastError: state.lastError });
      expect([owned.interrupts(), owned.requests()]).toEqual([0, 0]);
      expect(owned.commitCalls).toEqual([]);
    } finally {
      release.resolve();
      await controller.shutdown();
      clock.mockRestore();
      owned.hub.request = request;
      await owned.dispose();
    }
  });

  test("recovery confirms a saved unconfirmed Stop without replaying interruption", async () => {
    const owned = await fixture();
    const request = owned.hub.request.bind(owned.hub);
    let historyReads = 0;
    owned.hub.request = async (...args) => {
      if (isLatestMessage(args[2])) {
        historyReads += 1;
        return Response.json({ data: [], cursor: {} });
      }
      return request(...args);
    };
    const controller = owned.controller();
    try {
      const { stop, stopID } = await savedStop(owned, true);
      await stop.recordUnconfirmed(owned.changeID, {
        stopID,
        attemptID: owned.attemptID,
        sessionID: owned.sessionID,
      });
      expect(await controller.get(owned.changeID)).toMatchObject({
        stopPending: true,
        lastError: expect.stringContaining(
          "The last confirmation check ended without confirmation",
        ),
      });
      expect(historyReads).toBe(0);
      await controller.recover();
      for (let read = 0; read < 100; read += 1) {
        if (!(await controller.get(owned.changeID)).stopPending) break;
        await Bun.sleep(10);
      }
      expect(await controller.get(owned.changeID)).toMatchObject({
        stopPending: false,
        lastError: null,
      });
      expect(historyReads).toBe(1);
      expect([owned.interrupts(), owned.requests()]).toEqual([0, 0]);
      expect(owned.commitCalls).toEqual([]);
    } finally {
      await controller.shutdown();
      owned.hub.request = request;
      await owned.dispose();
    }
  });
});
