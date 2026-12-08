import { expect, spyOn, test } from "bun:test";
import { createChangeAdmission } from "../../apps/kabiro/src/agents/agent/change-admission";
import { createChangeAgentStop } from "../../apps/kabiro/src/agents/agent/stop";
import { buildModelID, fixture } from "../fixtures/change-agent-turns";
import { eventually } from "../fixtures/kabiro-process";

type Owned = Awaited<ReturnType<typeof fixture>>;

const uid = () => crypto.randomUUID();
const isLatestMessage = (input: Request) => {
  const url = new URL(input.url);
  return url.pathname.endsWith("/message") && url.searchParams.get("limit") === "1";
};

async function persistDispatchedStop(owned: Owned) {
  const stop = createChangeAgentStop(owned.database, owned.hub);
  await stop.persist(owned.changeID);
  const [row] = await owned.database.client<Array<{ stopID: string }>>`
    UPDATE kabiro.change SET meta = meta || jsonb_build_object('sessionStopDispatched', true)
    WHERE id = ${owned.changeID} RETURNING meta->>'sessionStopId' AS "stopID"`;
  if (!row) throw new Error("Owned Stop target required");
  return { stop, stopID: row.stopID };
}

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
    await persistDispatchedStop(owned);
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
    await persistDispatchedStop(owned);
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
      return Response.json({ data: empty ? [] : [{ id: "owned-incomplete-message" }], cursor: {} });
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
    const { stop } = await persistDispatchedStop(owned);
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
    await persistDispatchedStop(owned);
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
    const { stop, stopID } = await persistDispatchedStop(owned);
    await stop.recordUnconfirmed(owned.changeID, {
      stopID,
      attemptID: owned.attemptID,
      sessionID: owned.sessionID,
    });
    expect(await controller.get(owned.changeID)).toMatchObject({
      stopPending: true,
      lastError: expect.stringContaining("The last confirmation check ended without confirmation"),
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
