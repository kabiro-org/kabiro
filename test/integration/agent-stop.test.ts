import { describe, expect, test } from "bun:test";
import { createChangeAdmission } from "../../apps/kabiro/src/agents/agent/change-admission";
import { createChangeAgentStop } from "../../apps/kabiro/src/agents/agent/stop";
import { createUsageJournal } from "../../apps/kabiro/src/platform/usage/journal";
import { candidateReviewFixture } from "../fixtures/candidate-review";
import { buildModelID, fixture } from "../fixtures/change-agent-turns";
import { withOwnedResource } from "../fixtures/integration-helpers";
import { kabiroProcess } from "../fixtures/kabiro-process";
import { observe } from "../fixtures/pinned-opencode";

type Owned = Awaited<ReturnType<typeof fixture>>;
const stopOf = (owned: Pick<Owned, "database" | "hub">) =>
  createChangeAgentStop(owned.database, owned.hub);

const clearSession = (owned: Owned) =>
  owned.database
    .client`UPDATE kabiro.change SET session_state=NULL,session_runtime_attempt_id=NULL,opencode_session_id=NULL,session_created_by=NULL,session_updated_at=NULL,session_active_turn_id=NULL,meta=meta - ARRAY['sessionActiveInboxId','sessionLastError','sessionCreatedAt','sessionStopId','sessionStopTurnId','sessionNativeSessionConfirmedAt','sessionImplementationSessionId','sessionImplementationSessionConfirmedAt'] WHERE id=${owned.changeID}`;

describe("Agent Stop", () => {
  test.each(["before Session", "retained Session"] as const)(
    "Stop during startup (%s) blocks late dispatch and permits resume after confirmation",
    async (boundary) => {
      await withOwnedResource(kabiroProcess, async (process) => {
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
          const commandID = crypto.randomUUID();
          await controller.start(target.changeID, target.userID, commandID);
          await entered.promise;
          await controller.stop(target.changeID);
          expect((await target.turn(commandID))?.state).toBe("stopped");
          release.resolve();
          await controller.shutdown();
          expect([target.requests(), target.commitCalls.length]).toEqual([0, 0]);
          const resumed = await createChangeAdmission(database, buildModelID).admit(
            target.changeID,
            target.userID,
            boundary === "before Session"
              ? { kind: "change-start", commandId: crypto.randomUUID() }
              : {
                  kind: "change-prompt",
                  commandId: crypto.randomUUID(),
                  text: "Resume after Stop",
                },
          );
          expect(resumed.turn.state).toBe("pending");
        } finally {
          release.resolve();
          await controller?.shutdown();
          await database.client.end({ timeout: 0 });
        }
      });
    },
    30_000,
  );

  test("missing Session cannot release a stopped turn already assigned to OpenCode", () =>
    withOwnedResource(fixture, async (owned) => {
      await clearSession(owned);
      const admission = createChangeAdmission(owned.database, buildModelID);
      const original = await admission.admit(owned.changeID, owned.userID, {
        kind: "change-start",
        commandId: crypto.randomUUID(),
      });
      await owned.database
        .client`UPDATE kabiro.agent_turn SET coding_runtime_attempt_id=${owned.attemptID} WHERE id=${original.turn.id}`;
      await stopOf(owned).persist(owned.changeID);
      await expect(
        admission.admit(owned.changeID, owned.userID, {
          kind: "change-start",
          commandId: crypto.randomUUID(),
        }),
      ).rejects.toMatchObject({
        code: "conflict",
        message: "The previous Agent writer has not been safely released",
      });
      expect((await owned.turn(original.turn.commandId))?.state).toBe("stopped");
    }));
});

describe("Agent Stop lifecycle", () => {
  test.each(["stopped", "paused"] as const)(
    "%s compute settles retained Stop offline and records interrupted usage",
    (runtimeState) =>
      withOwnedResource(fixture, async (owned) => {
        const connected = owned.hub.connected;
        owned.hub.connected = () => false;
        try {
          const admitted = await createChangeAdmission(owned.database, buildModelID).admit(
            owned.changeID,
            owned.userID,
            { kind: "change-repair", commandId: crypto.randomUUID(), text: "Retained repair" },
          );
          await owned.database
            .client`UPDATE kabiro.agent_turn SET coding_runtime_attempt_id=${owned.attemptID} WHERE id=${admitted.turn.id}`;
          await owned.database
            .client`UPDATE kabiro.change SET session_state='starting',session_active_turn_id=${admitted.turn.id} WHERE id=${owned.changeID}`;
          const stop = stopOf(owned);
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
          await stop.confirm(owned.changeID);
          expect([owned.requests(), owned.interrupts(), owned.commitCalls.length]).toEqual([
            0, 0, 0,
          ]);
          const [op] = await owned.database.client<
            {
              outcome: string;
              settled: boolean;
              steps: number;
              has_unknown: boolean;
              known_nano_usd: string;
            }[]
          >`
            SELECT outcome,settled_at IS NOT NULL AS settled,steps,has_unknown,known_nano_usd::text AS known_nano_usd
            FROM kabiro.usage_operation WHERE id=${opID}`;
          expect(op).toEqual({
            outcome: "interrupted",
            settled: true,
            steps: 0,
            has_unknown: true,
            known_nano_usd: "0",
          });
        } finally {
          owned.hub.connected = connected;
        }
      }),
  );
});

describe("Unconfirmed review Stop", () => {
  test(
    "review startup failure before readiness marks review incomplete and settles Stop cleanly",
    () =>
      withOwnedResource(candidateReviewFixture, async (f) => {
        const controller = f.controller(async () => {
          await f.database
            .client`UPDATE kabiro.runtime_attempt SET state='failed' WHERE id=${f.attemptID}`;
          return null;
        });
        await f.database
          .client`UPDATE kabiro.runtime_attempt SET state='starting' WHERE id=${f.attemptID}`;
        await controller.review(f.changeID, f.reviewID, f.userID);
        const turn = await observe(
          () => f.turn(f.reviewID),
          (t) => t?.state === "failed",
          "Review did not fail",
        );
        await observe(
          () =>
            f.database
              .client`SELECT session_state AS state FROM kabiro.change WHERE id=${f.changeID}`,
          (rows) => rows[0]?.["state"] === "failed",
        );
        expect(await f.review()).toMatchObject({
          state: "incomplete",
          result: null,
          turnID: turn?.id,
        });
        const stop = stopOf(f);
        await stop.persist(f.changeID);
        expect(await f.turn(f.reviewID)).toEqual(turn);
        expect([f.requests(), f.interrupts()]).toEqual([0, 0]);
      }),
    30_000,
  );

  test.each(["completed", "superseded", "cancelled"] as const)(
    "late review startup failure preserves a %s review",
    (boundary) =>
      withOwnedResource(candidateReviewFixture, async (f) => {
        const [entered, release] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
        const controller = f.controller(async () => {
          entered.resolve();
          await release.promise;
          await f.database
            .client`UPDATE kabiro.runtime_attempt SET state='failed' WHERE id=${f.attemptID}`;
          return null;
        });
        try {
          await f.database
            .client`UPDATE kabiro.runtime_attempt SET state='starting' WHERE id=${f.attemptID}`;
          await controller.review(f.changeID, f.reviewID, f.userID);
          await entered.promise;
          if (boundary === "completed")
            await f.database
              .client`UPDATE kabiro.candidate_review SET state='passed',result='{"verdict":"passed","summary":"Retained"}'::jsonb,completed_at=now() WHERE id=${f.reviewID}`;
          if (boundary === "superseded")
            await f.database
              .client`INSERT INTO kabiro.candidate_review(id,verification_id,ordinal,supersedes_id,change_id,commit_sha,base_sha,created_by) SELECT ${crypto.randomUUID()},verification_id,ordinal+1,id,change_id,commit_sha,base_sha,created_by FROM kabiro.candidate_review WHERE id=${f.reviewID}`;
          if (boundary === "cancelled")
            await f.database
              .client`UPDATE kabiro.change SET cancel_requested_at=now() WHERE id=${f.changeID}`;
          const before = await f.review();
          release.resolve();
          await observe(
            () =>
              f.database
                .client`SELECT session_state AS state FROM kabiro.change WHERE id=${f.changeID}`,
            (rows) => rows[0]?.["state"] === "failed",
          );
          expect(await f.review()).toEqual(before);
        } finally {
          release.resolve();
        }
      }),
  );
});
