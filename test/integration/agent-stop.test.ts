import { expect, test } from "bun:test";
import type { DatabaseTransaction } from "#db/client";
import { createChangeAdmission } from "../../apps/kabiro/src/agent/change-admission";
import { createChangeAgentStop } from "../../apps/kabiro/src/agent/stop";
import { ensureConversationIn } from "../../apps/kabiro/src/conversations/store";
import { buildModelID, fixture } from "../fixtures/change-agent-turns";
import { eventually, kabiroProcess } from "../fixtures/kabiro-process";

type Owned = Awaited<ReturnType<typeof fixture>>;

const uid = () => crypto.randomUUID();
const stopOf = (owned: Owned, db = owned.database) => createChangeAgentStop(db, owned.hub);

const admit = (owned: Owned, text: string, commandId = uid()) =>
  createChangeAdmission(owned.database, buildModelID).admit(owned.changeID, owned.userID, {
    kind: "change-prompt",
    commandId,
    text,
  });

async function withOwned<T>(fn: (owned: Owned) => Promise<T>) {
  const owned = await fixture();
  try {
    return await fn(owned);
  } finally {
    await owned.dispose();
  }
}

const run = (name: string, fn: (owned: Owned) => Promise<void>, timeout?: number) =>
  test(name, () => withOwned(fn), timeout);

async function pendingStop(owned: Owned) {
  const [row] = await owned.database.client<
    Array<{ id: string; turnID: string | null; pending: boolean; dispatched: boolean }>
  >`SELECT session_stop_id AS id, session_stop_turn_id AS "turnID", session_stop_pending AS pending, session_stop_dispatched AS dispatched
    FROM kabiro.change WHERE id = ${owned.changeID}`;
  if (!row) throw new Error("Owned Session required");
  return row;
}

function afterPublication(owned: Owned, after: () => Promise<void>) {
  let transactions = 0;
  return {
    ...owned.database,
    client: new Proxy(owned.database.client, {
      get(target, property, receiver) {
        if (property === "begin") {
          return async (callback: (sql: DatabaseTransaction) => Promise<unknown>) => {
            const result = await target.begin(callback);
            if (++transactions === 1) await after();
            return result;
          };
        }
        return Reflect.get(target, property, receiver);
      },
    }),
  };
}

test.each(["before Session", "retained Session"] as const)(
  "Stop during startup %s blocks late prompt dispatch and commit",
  async (boundary) => {
    const process = await kabiroProcess();
    const database = process.connect();
    const [entered, release] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    let controller: ReturnType<Owned["controller"]> | undefined;
    try {
      const target = await fixture(undefined, undefined, database);
      await database.client`UPDATE kabiro.runtime_attempt SET state = 'starting' WHERE id = ${target.attemptID}`;
      if (boundary === "before Session")
        await database.client`UPDATE kabiro.change SET session_state=NULL,session_runtime_attempt_id=NULL,opencode_session_id=NULL,session_active_inbox_id=NULL,session_last_error=NULL,session_created_by=NULL,session_created_at=NULL,session_updated_at=NULL,session_active_turn_id=NULL,session_stop_pending=false,session_stop_dispatched=false,session_stop_id=NULL,session_stop_turn_id=NULL,session_native_session_confirmed_at=NULL,session_implementation_session_id=NULL,session_implementation_session_confirmed_at=NULL WHERE id = ${target.changeID}`;
      controller = target.controller(async () => {
        entered.resolve();
        await release.promise;
        await database.client`UPDATE kabiro.runtime_attempt SET state = 'ready' WHERE id = ${target.attemptID}`;
        return null;
      });
      const commandID = uid();
      await controller.start(target.changeID, target.userID, commandID);
      await entered.promise;
      await controller.stop(target.changeID);
      expect((await target.turn(commandID))?.state).toBe("stopped");
      release.resolve();
      await controller.shutdown();
      expect(target.requests()).toBe(0);
      expect(target.commitCalls).toEqual([]);
      if (boundary === "retained Session") {
        expect((await pendingStop(target)).pending).toBe(true);
        const stop = stopOf(target);
        await eventually(
          () => stop.confirm(target.changeID),
          Boolean,
          "Startup Stop did not settle",
        );
      }
      const resumed = await createChangeAdmission(database, buildModelID).admit(
        target.changeID,
        target.userID,
        boundary === "before Session"
          ? { kind: "change-start", commandId: uid() }
          : { kind: "change-prompt", commandId: uid(), text: "Explicit resume after startup Stop" },
      );
      expect(resumed.turn.state).toBe("pending");
    } finally {
      release.resolve();
      await controller?.shutdown();
      await database.client.end({ timeout: 0 });
      await process.dispose();
    }
  },
  30_000,
);

test("a missing Session cannot release a stopped input already assigned to OpenCode", async () => {
  const isolated = await kabiroProcess();
  const database = isolated.connect();
  try {
    const owned = await fixture(undefined, undefined, database);
    await database.client`UPDATE kabiro.change SET session_state=NULL,session_runtime_attempt_id=NULL,opencode_session_id=NULL,session_active_inbox_id=NULL,session_last_error=NULL,session_created_by=NULL,session_created_at=NULL,session_updated_at=NULL,session_active_turn_id=NULL,session_stop_pending=false,session_stop_dispatched=false,session_stop_id=NULL,session_stop_turn_id=NULL,session_native_session_confirmed_at=NULL,session_implementation_session_id=NULL,session_implementation_session_confirmed_at=NULL WHERE id=${owned.changeID}`;
    const admission = createChangeAdmission(database, buildModelID);
    const original = await admission.admit(owned.changeID, owned.userID, {
      kind: "change-start",
      commandId: uid(),
    });
    await database.client`UPDATE kabiro.change_agent_turn_intent SET runtime_attempt_id=${owned.attemptID} WHERE turn_id=${original.turn.id}`;
    await stopOf(owned).persist(owned.changeID);
    await expect(
      admission.admit(owned.changeID, owned.userID, { kind: "change-start", commandId: uid() }),
    ).rejects.toMatchObject({
      code: "conflict",
      message: "The previous Agent writer has not been safely released",
    });
    expect((await owned.turn(original.turn.commandId))?.state).toBe("stopped");
    expect(owned.requests()).toBe(0);
  } finally {
    await database.client.end();
    await isolated.dispose();
  }
});

run("a held Stop cannot interrupt newer work admitted into the same Session", async (owned) => {
  await owned.database.client.begin((sql) =>
    ensureConversationIn(sql, owned.projectID, owned.ticketID, owned.userID),
  );
  const [entered, release] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const request = owned.hub.request.bind(owned.hub);
  let interruptsNewerWork = false;
  let hold = true;
  owned.hub.request = async (attempt, channel, input, path) => {
    if (hold && new URL(input.url).pathname.endsWith("/interrupt")) {
      entered.resolve();
      await release.promise;
      interruptsNewerWork = owned.requests() > 0;
    }
    return request(attempt, channel, input, path);
  };
  let stopped: Promise<unknown> | undefined;
  try {
    stopped = owned.controller().stop(owned.changeID);
    await entered.promise;
    const commandID = uid();
    await expect(
      owned.controller().prompt(owned.changeID, "New work after Stop", owned.userID, commandID),
    ).rejects.toMatchObject({
      code: "conflict",
      message: "Stop is recorded. Wait for runtime confirmation before resuming Build.",
    });
    expect(await owned.turn(commandID)).toBeUndefined();
    release.resolve();
    await stopped;
    expect(interruptsNewerWork).toBe(false);
    expect(owned.requests()).toBe(0);
    expect(owned.commitCalls).toEqual([]);
    expect((await pendingStop(owned)).pending).toBe(false);
    expect((await admit(owned, "Resume after confirmed Stop")).turn.state).toBe("pending");
  } finally {
    hold = false;
    release.resolve();
    await stopped?.catch(() => undefined);
    owned.release();
  }
});

test("Stop confirmation works with a single database connection", async () => {
  const process = await kabiroProcess();
  const database = process.connect(1);
  const owned = await fixture(undefined, undefined, database);
  let confirming: Promise<unknown> | undefined;
  try {
    const stop = stopOf(owned);
    await stop.persist(owned.changeID);
    confirming = stop.confirm(owned.changeID);
    expect(await Promise.race([confirming, Bun.sleep(500).then(() => "hung")])).toBe(true);
    expect(owned.interrupts()).toBe(1);
  } finally {
    await confirming?.catch(() => undefined);
    await owned.dispose();
    await process.dispose();
  }
});

run(
  "Stop publication rolls back its typed barrier without settling or interrupting the captured Turn",
  async (owned) => {
    const original = await admit(owned, "Retain this Turn after a rolled-back Stop");
    const before = await pendingStop(owned);
    const database = {
      ...owned.database,
      client: new Proxy(owned.database.client, {
        get(target, property, receiver) {
          if (property === "begin") {
            return (callback: (sql: DatabaseTransaction) => Promise<unknown>) =>
              target.begin(async (sql) => {
                await callback(sql);
                throw new Error("Owned rollback before Stop publication");
              });
          }
          return Reflect.get(target, property, receiver);
        },
      }),
    };
    await expect(stopOf(owned, database).persist(owned.changeID)).rejects.toThrow("Owned rollback");
    expect(await pendingStop(owned)).toEqual(before);
    expect((await owned.turn(original.turn.commandId))?.state).toBe("pending");
    expect(owned.interrupts()).toBe(0);
    expect(owned.requests()).toBe(0);
  },
);

run("a delayed Stop persistence phase cannot stop newly admitted work", async (owned) => {
  const [entered, release] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const original = await admit(owned, "Stop this original turn");
  const delayed = afterPublication(owned, async () => {
    entered.resolve();
    await release.promise;
  });
  const stopping = stopOf(owned, delayed).persist(owned.changeID);
  try {
    await entered.promise;
    expect((await pendingStop(owned)).turnID).toBe(original.turn.id);
    await owned.controller().stop(owned.changeID);
    const commandID = uid();
    await admit(owned, "Keep this later turn", commandID);
    release.resolve();
    await stopping;
    expect((await owned.turn(commandID))?.state).toBe("pending");
    expect(owned.interrupts()).toBe(1);
  } finally {
    release.resolve();
    await stopping.catch(() => undefined);
  }
});

test.each([
  ["user", "confirmation"],
  ["authority-loss", "confirmation"],
  ["user", "automatic persistence"],
  ["authority-loss", "explicit persistence"],
] as const)(
  "the published %s Stop retains attribution through concurrent %s",
  (origin, concurrent) =>
    withOwned(async (owned) => {
      const original = await admit(owned, "Stop this exact attributed turn");
      const [entered, release] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
      const delayed = afterPublication(owned, async () => {
        entered.resolve();
        await release.promise;
      });
      const stopping = stopOf(owned, delayed).persist(owned.changeID, undefined, origin);
      const expectedSummary =
        origin === "user"
          ? "Stopped by the user"
          : "Stopped because execution authority could not be renewed";
      try {
        await entered.promise;
        const target = await pendingStop(owned);
        const observer = stopOf(owned);
        if (concurrent === "confirmation") await observer.confirm(owned.changeID, target.id);
        else {
          await observer.persist(
            owned.changeID,
            undefined,
            concurrent === "automatic persistence" ? "authority-loss" : "user",
          );
        }
        release.resolve();
        await stopping;
        expect(await owned.turn(original.turn.commandId)).toMatchObject({
          state: "stopped",
          summary: expectedSummary,
        });
        await observer.confirm(owned.changeID, target.id);
        expect((await owned.turn(original.turn.commandId))?.summary).toBe(expectedSummary);
        expect((await pendingStop(owned)).id).toBe(target.id);
      } finally {
        release.resolve();
        await stopping.catch(() => undefined);
      }
    }),
  15_000,
);

run(
  "concurrent Stop confirmations coalesce and preserve the pending Stop identity",
  async (owned) => {
    const [entered, release] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const request = owned.hub.request.bind(owned.hub);
    let interrupts = 0;
    owned.hub.request = async (attempt, channel, input, path) => {
      if (new URL(input.url).pathname.endsWith("/interrupt")) {
        interrupts += 1;
        entered.resolve();
        await release.promise;
      }
      return request(attempt, channel, input, path);
    };
    let confirming: Promise<boolean> | undefined;
    try {
      await stopOf(owned).persist(owned.changeID);
      const original = await pendingStop(owned);
      confirming = stopOf(owned).confirm(owned.changeID);
      await entered.promise;
      await Promise.all(Array.from({ length: 8 }, () => stopOf(owned).persist(owned.changeID)));
      const results = await Promise.all(
        Array.from({ length: 8 }, () => stopOf(owned).confirm(owned.changeID)),
      );
      expect(results).toEqual(Array(8).fill(false));
      expect(await pendingStop(owned)).toMatchObject({
        id: original.id,
        dispatched: true,
        pending: true,
      });
      expect(interrupts).toBe(1);
      release.resolve();
      expect(await confirming).toBe(true);
      expect((await pendingStop(owned)).pending).toBe(false);
    } finally {
      release.resolve();
      await confirming?.catch(() => undefined);
    }
  },
);

run(
  "unknown interrupt outcome blocks admission and is not automatically replayed",
  async (owned) => {
    const request = owned.hub.request.bind(owned.hub);
    let interrupts = 0;
    owned.hub.request = async (attempt, channel, input, path) => {
      if (new URL(input.url).pathname.endsWith("/interrupt")) {
        interrupts += 1;
        throw new Error("Owned response loss after external acceptance");
      }
      return request(attempt, channel, input, path);
    };
    const stop = stopOf(owned);
    await stop.persist(owned.changeID);
    await expect(stop.confirm(owned.changeID)).rejects.toThrow("Transport");
    expect(await pendingStop(owned)).toMatchObject({ dispatched: true, pending: true });
    await expect(admit(owned, "Do not resume an uncertain Stop")).rejects.toMatchObject({
      code: "conflict",
    });
    for (let i = 0; i < 3; i += 1) expect(await stopOf(owned).confirm(owned.changeID)).toBe(false);
    expect(interrupts).toBe(1);
    await owned.database
      .client`UPDATE kabiro.runtime_attempt SET state = 'stopped' WHERE id = ${owned.attemptID}`;
    expect(await stop.confirm(owned.changeID)).toBe(true);
    expect((await pendingStop(owned)).pending).toBe(false);
    expect(interrupts).toBe(1);
  },
);

run("a late acknowledgement cannot clear a newer Stop identity", async (owned) => {
  const [entered, release] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const request = owned.hub.request.bind(owned.hub);
  let empty = false;
  owned.hub.request = async (attempt, channel, input, path) => {
    const pathname = new URL(input.url).pathname;
    if (empty && input.method === "GET" && pathname.endsWith("/message"))
      return Response.json({ data: [], cursor: {} });
    if (pathname.endsWith("/interrupt")) {
      entered.resolve();
      await release.promise;
    }
    return request(attempt, channel, input, path);
  };
  let confirming: Promise<boolean> | undefined;
  try {
    const first = stopOf(owned);
    await first.persist(owned.changeID);
    const original = await pendingStop(owned);
    confirming = first.confirm(owned.changeID);
    await entered.promise;
    empty = true;
    expect(await stopOf(owned).confirm(owned.changeID)).toBe(true);
    const next = await admit(owned, "This new turn has its own Stop");
    await owned.database.client.begin(async (sql) => {
      await sql`UPDATE kabiro.change_agent_turn_intent SET runtime_attempt_id=${owned.attemptID} WHERE turn_id=${next.turn.id}`;
      await sql`UPDATE kabiro.change SET session_state='starting',session_active_turn_id=${next.turn.id} WHERE id=${owned.changeID}`;
    });
    empty = false;
    await stopOf(owned).persist(owned.changeID);
    const current = await pendingStop(owned);
    expect(current.id).not.toBe(original.id);
    expect(current.turnID).toBe(next.turn.id);
    release.resolve();
    expect(await confirming).toBe(false);
    expect(await pendingStop(owned)).toMatchObject({ id: current.id, pending: true });
  } finally {
    release.resolve();
    await confirming?.catch(() => undefined);
  }
});

run(
  "recovery settles the exact Stop target after publication but before settlement",
  async (owned) => {
    const original = await admit(owned, "Crash before stopping this turn");
    const crashed = afterPublication(owned, async () => {
      throw new Error("Owned crash after Stop publication");
    });
    await expect(stopOf(owned, crashed).persist(owned.changeID)).rejects.toThrow("Owned crash");
    expect((await owned.turn(original.turn.commandId))?.state).toBe("pending");
    expect(await pendingStop(owned)).toMatchObject({ turnID: original.turn.id, pending: true });
    expect(await stopOf(owned).confirm(owned.changeID)).toBe(true);
    expect((await owned.turn(original.turn.commandId))?.state).toBe("stopped");
    expect((await admit(owned, "Resume after recovered Stop")).turn.state).toBe("pending");
    expect(owned.interrupts()).toBe(1);
  },
);

run("Stop publication does not hold Change while waiting for a locked Turn", async (owned) => {
  const original = await admit(owned, "Hold this Turn lock");
  const [locked, release, published] = [
    Promise.withResolvers<void>(),
    Promise.withResolvers<void>(),
    Promise.withResolvers<void>(),
  ];
  const turnLock = owned.database.client.begin(async (sql) => {
    await sql`SELECT id FROM kabiro.agent_turn WHERE id = ${original.turn.id} FOR UPDATE`;
    locked.resolve();
    await release.promise;
    await sql`SELECT id FROM kabiro.change WHERE id = ${owned.changeID} FOR UPDATE`;
  });
  let stopping: Promise<void> | undefined;
  try {
    await locked.promise;
    const database = afterPublication(owned, async () => published.resolve());
    stopping = stopOf(owned, database).persist(owned.changeID);
    await published.promise;
    expect((await pendingStop(owned)).pending).toBe(true);
    await expect(admit(owned, "No admission while original Turn is locked")).rejects.toMatchObject({
      code: "conflict",
    });
    release.resolve();
    await turnLock;
    await stopping;
    expect((await owned.turn(original.turn.commandId))?.state).toBe("stopped");
    expect(await stopOf(owned).confirm(owned.changeID)).toBe(true);
  } finally {
    release.resolve();
    await turnLock.catch(() => undefined);
    await stopping?.catch(() => undefined);
  }
});

test.each(["queue-unobserved", "staged-revert", "cancel-loss"] as const)(
  "Stop keeps admission blocked when queued cancellation is unproved: %s",
  (failure) =>
    withOwned(async (owned) => {
      const admitted = await admit(owned, "Assigned queued input must not wake");
      const request = owned.hub.request.bind(owned.hub);
      let reverts = 0;
      let cancellations = 0;
      owned.hub.request = async (...args) => {
        const path = new URL(args[2].url).pathname;
        if (path.endsWith("/inbox")) {
          if (failure === "queue-unobserved") throw new Error("Owned queue unavailable");
          if (failure === "staged-revert") return Response.json({ data: [] });
          return Response.json({
            data: [{ id: `msg_kabiro_${admitted.turn.id.replaceAll("-", "")}` }],
          });
        }
        if (failure === "staged-revert" && path.endsWith(`/${owned.sessionID}`)) {
          const response = await request(...args);
          const session = (await response.json()) as { data: Record<string, unknown> };
          return Response.json({
            data: { ...session.data, revert: { messageID: "owned-human-draft", files: [] } },
          });
        }
        if (path.includes("/revert/")) reverts += 1;
        if (path.includes("/inbox/") && args[2].method === "DELETE") {
          cancellations += 1;
          if (failure === "cancel-loss") throw new Error("Owned cancellation response loss");
        }
        return request(...args);
      };
      await owned.database
        .client`UPDATE kabiro.change_agent_turn_intent SET runtime_attempt_id = ${owned.attemptID} WHERE turn_id = ${admitted.turn.id}`;
      const stop = stopOf(owned);
      await stop.persist(owned.changeID);
      if (failure === "cancel-loss" || failure === "queue-unobserved")
        await expect(stop.confirm(owned.changeID)).rejects.toThrow("Transport");
      else expect(await stop.confirm(owned.changeID)).toBe(false);
      expect((await owned.turn(admitted.turn.commandId))?.state).toBe("stopped");
      expect((await pendingStop(owned)).pending).toBe(true);
      await expect(admit(owned, "Cannot wake unproved stopped queue")).rejects.toMatchObject({
        code: "conflict",
      });
      expect(await stop.confirm(owned.changeID)).toBe(false);
      expect(reverts).toBe(0);
      expect(cancellations).toBe(failure === "cancel-loss" ? 1 : 0);
      expect(owned.interrupts()).toBe(1);
      expect(owned.requests()).toBe(0);
    }),
);
