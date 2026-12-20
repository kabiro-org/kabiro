import { describe, expect, test } from "bun:test";
import { createChangeAdmission } from "../../apps/kabiro/src/agents/agent/change-admission";
import { createChangeAgentStop } from "../../apps/kabiro/src/agents/agent/stop";
import { createUsageJournal } from "../../apps/kabiro/src/platform/usage/journal";
import { candidateReviewFixture } from "../fixtures/candidate-review";
import { buildModelID, fixture } from "../fixtures/change-agent-turns";
import { uid, withOwnedResource } from "../fixtures/integration-helpers";
import { eventually } from "../fixtures/kabiro-process";

type Owned = Awaited<ReturnType<typeof fixture>>;
const stopOf = (owned: Pick<Owned, "database" | "hub">) =>
  createChangeAgentStop(owned.database, owned.hub);
const clearSession = (owned: Owned) =>
  owned.database
    .client`UPDATE kabiro.change SET session_state=NULL,session_runtime_attempt_id=NULL,opencode_session_id=NULL,session_updated_at=NULL,session_active_turn_id=NULL,meta=meta - 'sessionLastError' WHERE id=${owned.changeID}`;

describe("Agent Stop", () => {
  test.each(["before Session", "retained Session"] as const)(
    "Stop during startup (%s) blocks late dispatch and permits resume after confirmation",
    (boundary) =>
      withOwnedResource(fixture, async (target) => {
        const [entered, release] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
        await target.database
          .client`UPDATE kabiro.runtime_attempt SET state='starting' WHERE id=${target.attemptID}`;
        if (boundary === "before Session") await clearSession(target);
        const controller = target.controller(async () => {
          entered.resolve();
          await release.promise;
          await target.database
            .client`UPDATE kabiro.runtime_attempt SET state='ready' WHERE id=${target.attemptID}`;
          return null;
        });
        try {
          const commandID = uid();
          await controller.start(target.changeID, target.userID, commandID);
          await entered.promise;
          await controller.stop(target.changeID);
          expect((await target.turn(commandID))?.state).toBe("stopped");
          release.resolve();
          await controller.shutdown();
          expect([target.requests(), target.commitCalls.length]).toEqual([0, 0]);
          const resumed = await createChangeAdmission(target.database, buildModelID).admit(
            target.changeID,
            target.userID,
            boundary === "before Session"
              ? { kind: "change-start", commandId: uid() }
              : { kind: "change-prompt", commandId: uid(), text: "Resume after Stop" },
          );
          expect(resumed.turn.state).toBe("pending");
        } finally {
          release.resolve();
          await controller.shutdown();
        }
      }),
    30_000,
  );

  test.each(["stopped", "paused"] as const)(
    "%s compute settles retained Stop offline, records interrupted usage, and missing Session fences release",
    (runtimeState) =>
      withOwnedResource(fixture, async (owned) => {
        const connected = owned.hub.connected;
        owned.hub.connected = () => false;
        try {
          const admission = createChangeAdmission(owned.database, buildModelID);
          const admitted = await admission.admit(owned.changeID, owned.userID, {
            kind: "change-repair",
            commandId: uid(),
            text: "Retained repair",
          });
          await owned.database
            .client`UPDATE kabiro.agent_turn SET coding_runtime_attempt_id=${owned.attemptID} WHERE id=${admitted.turn.id}`;
          await owned.database
            .client`UPDATE kabiro.change SET session_state='starting',session_active_turn_id=${admitted.turn.id} WHERE id=${owned.changeID}`;
          const stop = stopOf(owned);
          await stop.persist(owned.changeID);
          await owned.database
            .client`UPDATE kabiro.runtime_attempt SET state=${runtimeState} WHERE id=${owned.attemptID}`;
          const opID = `turn:${admitted.turn.id}`;
          await createUsageJournal(owned.database).upsert({
            id: opID,
            projectID: owned.projectID,
            userID: owned.userID,
            purpose: "coding",
            provider: "openai",
            model: buildModelID,
          });
          await stop.confirm(owned.changeID);
          expect([owned.requests(), owned.interrupts(), owned.commitCalls.length]).toEqual([
            0, 0, 0,
          ]);
          expect(
            (
              await owned.database
                .client`SELECT settled_at IS NOT NULL AS settled,steps FROM kabiro.usage_operation WHERE id=${opID}`
            )[0],
          ).toEqual({ settled: true, steps: 0 });

          if (runtimeState === "stopped") {
            await clearSession(owned);
            await owned.database.client`DELETE FROM kabiro.agent_turn WHERE id=${admitted.turn.id}`;
            await owned.database
              .client`UPDATE kabiro.runtime_attempt SET state='ready' WHERE id=${owned.attemptID}`;
            const next = await admission.admit(owned.changeID, owned.userID, {
              kind: "change-start",
              commandId: uid(),
            });
            await owned.database
              .client`UPDATE kabiro.agent_turn SET coding_runtime_attempt_id=${owned.attemptID} WHERE id=${next.turn.id}`;
            await stop.persist(owned.changeID);
            await expect(
              admission.admit(owned.changeID, owned.userID, {
                kind: "change-start",
                commandId: uid(),
              }),
            ).rejects.toMatchObject({
              code: "conflict",
              message: "The previous Agent writer has not been safely released",
            });
            expect((await owned.turn(next.turn.commandId))?.state).toBe("stopped");
          }
        } finally {
          owned.hub.connected = connected;
        }
      }),
  );

  test.each(["unconfirmed", "completed", "superseded", "cancelled"] as const)(
    "review startup failure handles %s review cleanly",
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
              .client`INSERT INTO kabiro.candidate_review(id,verification_id,ordinal,supersedes_id,change_id,commit_sha,base_sha,created_by) SELECT ${uid()},verification_id,ordinal+1,id,change_id,commit_sha,base_sha,created_by FROM kabiro.candidate_review WHERE id=${f.reviewID}`;
          if (boundary === "cancelled")
            await f.database
              .client`UPDATE kabiro.change SET cancel_requested_at=now() WHERE id=${f.changeID}`;
          const before = await f.review();
          release.resolve();
          await eventually(
            () =>
              f.database
                .client`SELECT session_state AS state FROM kabiro.change WHERE id=${f.changeID}`,
            (rows) => rows[0]?.["state"] === "failed",
          );
          if (boundary === "unconfirmed") {
            const turn = await eventually(
              () => f.turn(f.reviewID),
              (t) => t?.state === "failed",
              "Review did not fail",
            );
            expect(await f.review()).toMatchObject({
              state: "incomplete",
              result: null,
              turnID: turn?.id,
            });
            await stopOf(f).persist(f.changeID);
            expect(await f.turn(f.reviewID)).toEqual(turn);
            expect([f.requests(), f.interrupts()]).toEqual([0, 0]);
          } else {
            expect(await f.review()).toEqual(before);
          }
        } finally {
          release.resolve();
        }
      }),
    30_000,
  );
});
