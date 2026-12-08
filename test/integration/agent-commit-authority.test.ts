import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import type { ServerWebSocket } from "bun";
import { canonicalRequirementContent } from "#domain/requirement/requirement";
import { createChangeAgentStop } from "../../apps/kabiro/src/agent/stop";
import { RuntimeHub, type RuntimeSocketData } from "../../apps/kabiro/src/runtime/hub";
import { fixture } from "../fixtures/change-agent-turns";

const uid = () => crypto.randomUUID();

async function until(check: () => Promise<boolean>) {
  for (let i = 0; i < 100; i += 1) {
    if (await check()) return;
    await Bun.sleep(10);
  }
  throw new Error("Owned commit assertion did not become true");
}

function interceptParentAction(owned: Awaited<ReturnType<typeof fixture>>, targetAction: string) {
  const [entered, release] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const original = owned.hub.parentOperation.bind(owned.hub);
  owned.hub.parentOperation = async (...args) => {
    const result = await original(...args);
    if (args[1]["action"] === targetAction) {
      entered.resolve();
      await release.promise;
    }
    return result;
  };
  return { entered, release, restore: () => (owned.hub.parentOperation = original) };
}

test.each(["Stop", "Requirements", "mode", "generation", "Change"] as const)(
  "a prepared commit cannot push after changed %s authority",
  async (boundary) => {
    const owned = await fixture();
    const sql = owned.database.client;
    const controller = owned.controller();
    const hook = interceptParentAction(owned, "git-prepare-commit");
    try {
      const conversationID = uid();
      await sql`INSERT INTO kabiro.ticket_conversation(id, project_id, ticket_id, mode, created_by)
        VALUES (${conversationID}, ${owned.projectID}, ${owned.ticketID}, 'build', ${owned.userID})`;
      await controller.prompt(owned.changeID, "Owned commit authority", owned.userID, uid());
      await owned.requested;
      owned.finish();
      owned.release();
      await hook.entered.promise;
      if (boundary === "Stop")
        await createChangeAgentStop(owned.database, owned.hub).persist(owned.changeID);
      if (boundary === "Requirements") {
        const content = canonicalRequirementContent({
          summary: "Changed approval boundary",
          acceptanceCriteria: ["Needs a new exact approval"],
          nonGoals: [],
        });
        await sql.begin(async (tx) => {
          await tx`SELECT id FROM kabiro.ticket WHERE id = ${owned.ticketID} FOR UPDATE`;
          await tx`INSERT INTO kabiro.requirement_revision(id, ticket_id, ordinal, canonical_content, content_digest, created_by)
            VALUES (${uid()}, ${owned.ticketID}, 2, ${content}, ${createHash("sha256").update(content).digest("hex")}, ${owned.userID})`;
        });
      }
      if (boundary === "mode") {
        await sql`UPDATE kabiro.ticket_conversation SET mode = 'plan', version = version + 1 WHERE id = ${conversationID}`;
        await sql`UPDATE kabiro.ticket_conversation SET mode = 'build', version = version + 1 WHERE id = ${conversationID}`;
      }
      if (boundary === "generation")
        await sql`UPDATE kabiro.change SET runtime_attempt_id = NULL WHERE id = ${owned.changeID}`;
      if (boundary === "Change")
        await sql`UPDATE kabiro.change SET state = 'cancelled', cancelled_at = now() WHERE id = ${owned.changeID}`;
      hook.release.resolve();
      await until(async () => {
        const [row] = await sql<Array<{ state: string }>>`
          SELECT state FROM kabiro.change_commit_operation WHERE change_id = ${owned.changeID}`;
        return row?.state === "failed" || row?.state === "succeeded";
      });
      expect(owned.commitCalls).toEqual(["git-prepare-commit"]);
      const view = await controller.get(owned.changeID);
      expect(view.state).toBe(
        boundary === "Stop" ? "stopped" : boundary === "generation" ? "waiting" : "failed",
      );
      expect(view.turn?.state).toBe("completed");
      const records = await sql<Array<{ state: string; commitSHA: string | null }>>`
        SELECT state, commit_sha AS "commitSHA" FROM kabiro.change_commit_operation WHERE change_id = ${owned.changeID}`;
      expect([...records]).toEqual([{ state: "failed", commitSHA: "d".repeat(40) }]);
      expect(owned.requests()).toBe(1);
    } finally {
      hook.release.resolve();
      await controller.shutdown();
      hook.restore();
      await owned.dispose();
    }
  },
);

test.each(["parallel", "late follower"] as const)(
  "two Controllers preserve one commit owner with %s recovery",
  async (timing) => {
    const owned = await fixture();
    const frames: Array<{ operationId: string; action: string }> = [];
    const [entered, follower] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    let callers = 0;
    let followerHeld = false;
    const original = RuntimeHub.prototype.parentOperation.bind(owned.hub);
    owned.hub.parentOperation = async (...args) => {
      const caller = ++callers;
      if (caller === 2) entered.resolve();
      const result = await original(...args);
      if (caller === 2 && timing === "late follower") {
        followerHeld = true;
        await follower.promise;
      }
      return result;
    };
    const parent = {
      data: { kind: "connector", role: "parent", attemptID: owned.attemptID, generation: 1 },
      close() {},
      send(raw: string) {
        const frame = JSON.parse(raw) as (typeof frames)[number];
        frames.push(frame);
        if (frame.action === "git-push") queueMicrotask(() => respond(frame.operationId));
        return 1;
      },
    } as unknown as ServerWebSocket<RuntimeSocketData>;
    const respond = (operationId: string) =>
      owned.hub.message(
        parent,
        JSON.stringify({
          type: "operation-response",
          operationId,
          action: frames.at(-1)?.action,
          commitSha: "d".repeat(40),
          remoteSha: "d".repeat(40),
        }),
      );
    owned.hub.open(parent);
    const [first, recovery, second] = [owned.controller(), owned.controller(), owned.controller()];
    try {
      await first.prompt(owned.changeID, "Owned concurrent commit", owned.userID, uid());
      await owned.requested;
      owned.finish();
      owned.release();
      await until(async () => frames.length === 1);
      owned.hub.suspend(owned.attemptID);
      await first.shutdown();
      frames.length = 0;
      callers = 0;
      await recovery.recover();
      await second.recover();
      await entered.promise;
      const secondClosed = second.shutdown();
      expect(
        await Promise.race([
          secondClosed.then(() => "settled"),
          Bun.sleep(100).then(() => "pending"),
        ]),
      ).toBe("pending");
      const prepare = frames[0];
      if (!prepare) throw new Error("Owned held prepare required");
      respond(prepare.operationId);
      await recovery.shutdown();
      expect(followerHeld).toBe(timing === "late follower");
      follower.resolve();
      await secondClosed;
      const [row] = await owned.database.client<Array<{ state: string }>>`
        SELECT state FROM kabiro.change_commit_operation WHERE change_id = ${owned.changeID}`;
      expect(row?.state).toBe("succeeded");
      expect(frames.map(({ action }) => action)).toEqual(["git-observe-commit", "git-push"]);
      expect((await first.get(owned.changeID)).state).toBe("committed");
      expect(owned.requests()).toBe(1);
    } finally {
      follower.resolve();
      owned.hub.revoke(owned.attemptID);
      await Promise.all([first.shutdown(), recovery.shutdown(), second.shutdown()]);
      await owned.dispose();
    }
  },
);

test.each(["Stop", "generation", "Session", "mode"] as const)(
  "a late push acknowledgement records its outcome without publishing after changed %s",
  async (boundary) => {
    const owned = await fixture();
    const sql = owned.database.client;
    const controller = owned.controller();
    const hook = interceptParentAction(owned, "git-push");
    try {
      const conversationID = uid();
      await sql`INSERT INTO kabiro.ticket_conversation(id, project_id, ticket_id, mode, created_by)
        VALUES (${conversationID}, ${owned.projectID}, ${owned.ticketID}, 'build', ${owned.userID})`;
      await controller.prompt(owned.changeID, "Owned held push", owned.userID, uid());
      await owned.requested;
      owned.finish();
      owned.release();
      await hook.entered.promise;
      if (boundary === "Stop")
        await createChangeAgentStop(owned.database, owned.hub).persist(owned.changeID);
      if (boundary === "generation")
        await sql`UPDATE kabiro.change SET runtime_attempt_id = NULL WHERE id = ${owned.changeID}`;
      if (boundary === "Session")
        await sql`UPDATE kabiro.change_agent_session SET opencode_session_id = 'ses_replacement' WHERE change_id = ${owned.changeID}`;
      if (boundary === "mode")
        await sql`UPDATE kabiro.ticket_conversation SET mode = 'plan', version = version + 1 WHERE id = ${conversationID}`;
      hook.release.resolve();
      await controller.shutdown();
      const rows = await sql<Array<{ state: string; remote: string }>>`
        SELECT state, observed_remote_sha AS remote FROM kabiro.change_commit_operation WHERE change_id = ${owned.changeID}`;
      expect([...rows]).toEqual([{ state: "succeeded", remote: "d".repeat(40) }]);
      const [session] = await sql<Array<{ state: string }>>`
        SELECT state FROM kabiro.change_agent_session WHERE change_id = ${owned.changeID}`;
      expect(session?.state).toBe(boundary === "Stop" ? "stopped" : "waiting");
      expect(owned.commitCalls).toEqual(["git-prepare-commit", "git-push"]);
      expect(owned.requests()).toBe(1);
    } finally {
      hook.release.resolve();
      await controller.shutdown();
      await owned.dispose();
    }
  },
);
