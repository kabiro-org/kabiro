import { expect, test } from "bun:test";
import { createChangeAdmission } from "../../apps/kabiro/src/agents/agent/change-admission";
import { createChangeAgentStop } from "../../apps/kabiro/src/agents/agent/stop";
import { ensureConversationIn } from "../../apps/kabiro/src/agents/conversations/store";
import { buildModelID, fixture } from "../fixtures/change-agent-turns";
import { eventually, kabiroProcess } from "../fixtures/kabiro-process";

type Owned = Awaited<ReturnType<typeof fixture>>;
const uid = () => crypto.randomUUID();
const stopOf = (owned: Owned) => createChangeAgentStop(owned.database, owned.hub);
const admit = (owned: Owned, text: string, commandId = uid()) =>
  createChangeAdmission(owned.database, buildModelID).admit(owned.changeID, owned.userID, {
    kind: "change-prompt",
    commandId,
    text,
  });

async function withOwned(fn: (owned: Owned) => Promise<void>) {
  const owned = await fixture();
  try {
    await fn(owned);
  } finally {
    await owned.dispose();
  }
}

async function pendingStop(owned: Owned) {
  const [row] = await owned.database.client<
    Array<{ id: string; pending: boolean; dispatched: boolean }>
  >`SELECT meta->>'sessionStopId' AS id, session_stop_pending AS pending,
      COALESCE((meta->>'sessionStopDispatched')::boolean, false) AS dispatched
    FROM kabiro.change WHERE id = ${owned.changeID}`;
  if (!row) throw new Error("Owned Session required");
  return row;
}

const clearSession = (owned: Owned) =>
  owned.database
    .client`UPDATE kabiro.change SET session_state=NULL,session_runtime_attempt_id=NULL,opencode_session_id=NULL,session_created_by=NULL,session_updated_at=NULL,session_active_turn_id=NULL,session_stop_pending=false,meta=meta - ARRAY['sessionActiveInboxId','sessionLastError','sessionCreatedAt','sessionStopDispatched','sessionStopId','sessionStopTurnId','sessionNativeSessionConfirmedAt','sessionImplementationSessionId','sessionImplementationSessionConfirmedAt'] WHERE id=${owned.changeID}`;

test.each(["before Session", "retained Session"] as const)(
  "Stop during startup (%s) blocks late dispatch and permits resume after confirmation",
  async (boundary) => {
    const process = await kabiroProcess();
    const database = process.connect();
    const [entered, release] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    let controller: ReturnType<Owned["controller"]> | undefined;
    try {
      const target = await fixture(undefined, undefined, database);
      await database.client`UPDATE kabiro.runtime_attempt SET state='starting' WHERE id=${target.attemptID}`;
      if (boundary === "before Session") await clearSession(target);
      controller = target.controller(async () => {
        entered.resolve();
        await release.promise;
        await database.client`UPDATE kabiro.runtime_attempt SET state='ready' WHERE id=${target.attemptID}`;
        return null;
      });
      const commandID = uid();
      await controller.start(target.changeID, target.userID, commandID);
      await entered.promise;
      await controller.stop(target.changeID);
      expect((await target.turn(commandID))?.state).toBe("stopped");
      release.resolve();
      await controller.shutdown();
      expect([target.requests(), target.commitCalls.length]).toEqual([0, 0]);
      if (boundary === "retained Session") {
        expect((await pendingStop(target)).pending).toBe(true);
        await eventually(
          () => stopOf(target).confirm(target.changeID),
          Boolean,
          "Stop did not settle",
        );
      }
      const resumed = await createChangeAdmission(database, buildModelID).admit(
        target.changeID,
        target.userID,
        boundary === "before Session"
          ? { kind: "change-start", commandId: uid() }
          : { kind: "change-prompt", commandId: uid(), text: "Resume after Stop" },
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

test("missing Session cannot release a stopped turn already assigned to OpenCode", () =>
  withOwned(async (owned) => {
    await clearSession(owned);
    const admission = createChangeAdmission(owned.database, buildModelID);
    const original = await admission.admit(owned.changeID, owned.userID, {
      kind: "change-start",
      commandId: uid(),
    });
    await owned.database
      .client`UPDATE kabiro.agent_turn SET coding_runtime_attempt_id=${owned.attemptID} WHERE id=${original.turn.id}`;
    await stopOf(owned).persist(owned.changeID);
    await expect(
      admission.admit(owned.changeID, owned.userID, { kind: "change-start", commandId: uid() }),
    ).rejects.toMatchObject({
      code: "conflict",
      message: "The previous Agent writer has not been safely released",
    });
    expect((await owned.turn(original.turn.commandId))?.state).toBe("stopped");
  }));

test("Stop barrier blocks concurrent Build admission and coalesces confirmations", () =>
  withOwned(async (owned) => {
    await owned.database.client.begin((sql) =>
      ensureConversationIn(sql, owned.projectID, owned.ticketID, owned.userID),
    );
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
    let stopped: Promise<unknown> | undefined;
    try {
      stopped = owned.controller().stop(owned.changeID);
      await entered.promise;
      const blockedCmd = uid();
      await expect(
        owned.controller().prompt(owned.changeID, "Blocked during Stop", owned.userID, blockedCmd),
      ).rejects.toMatchObject({ code: "conflict" });
      expect(await owned.turn(blockedCmd)).toBeUndefined();
      expect(
        await Promise.all(Array.from({ length: 4 }, () => stopOf(owned).confirm(owned.changeID))),
      ).toEqual([false, false, false, false]);
      expect(interrupts).toBe(1);
      release.resolve();
      await stopped;
      expect((await pendingStop(owned)).pending).toBe(false);
      expect((await admit(owned, "Resume after Stop")).turn.state).toBe("pending");
    } finally {
      release.resolve();
      await stopped?.catch(() => undefined);
      owned.release();
    }
  }));

test("unknown interrupt outcome blocks admission without replay until runtime stops", () =>
  withOwned(async (owned) => {
    const request = owned.hub.request.bind(owned.hub);
    let interrupts = 0;
    owned.hub.request = async (attempt, channel, input, path) => {
      if (new URL(input.url).pathname.endsWith("/interrupt")) {
        interrupts += 1;
        throw new Error("Owned response loss");
      }
      return request(attempt, channel, input, path);
    };
    const stop = stopOf(owned);
    await stop.persist(owned.changeID);
    await expect(stop.confirm(owned.changeID)).rejects.toThrow("Transport");
    expect(await pendingStop(owned)).toMatchObject({ dispatched: true, pending: true });
    await expect(admit(owned, "Blocked during uncertain Stop")).rejects.toMatchObject({
      code: "conflict",
    });
    expect(await stop.confirm(owned.changeID)).toBe(false);
    await owned.database
      .client`UPDATE kabiro.runtime_attempt SET state='stopped' WHERE id=${owned.attemptID}`;
    expect(await stop.confirm(owned.changeID)).toBe(true);
    expect([interrupts, (await pendingStop(owned)).pending]).toEqual([1, false]);
  }));
