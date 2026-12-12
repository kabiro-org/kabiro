import { expect, test } from "bun:test";
import { createReviewAdmission } from "../../apps/kabiro/src/agents/agent/review-admission";
import { createChangeAgentStop } from "../../apps/kabiro/src/agents/agent/stop";
import {
  beginInstallationMaintenance,
  finishInstallationMaintenance,
  installationInMaintenance,
} from "../../apps/kabiro/src/platform/installation/maintenance";
import { candidateReviewFixture } from "../fixtures/candidate-review";
import { observe } from "../fixtures/pinned-opencode";

async function waitingReview(bind = true) {
  const f = await candidateReviewFixture();
  try {
    const accepted = await createReviewAdmission(f.database)(f.changeID, f.reviewID, f.userID);
    const turn = await f.turns.claimPending(accepted.turn.id);
    if (!turn?.ownerToken) throw new Error("Missing pending review");
    const [intent] = await f.database.client<{ sessionID: string }[]>`
      SELECT coding_session_id AS "sessionID" FROM kabiro.agent_turn WHERE id=${turn.id} AND coding_prompt_id IS NOT NULL`;
    if (!intent) throw new Error("Missing review intent");
    await f.database.client.begin(async (sql) => {
      if (bind)
        await sql`UPDATE kabiro.agent_turn SET coding_runtime_attempt_id=${f.attemptID} WHERE id=${turn.id}`;
      await sql`UPDATE kabiro.change SET session_active_turn_id=${turn.id},opencode_session_id=${intent.sessionID},meta=meta || jsonb_build_object('sessionNativeSessionConfirmedAt', NULL::text),session_state='starting' WHERE id=${f.changeID}`;
      await sql`UPDATE kabiro.runtime_attempt SET state='failed' WHERE id=${f.attemptID}`;
    });
    f.hub.connected = () => false;
    const stop = createChangeAgentStop(f.database, f.hub);
    await stop.persist(f.changeID);
    const session = async () => {
      const [row] = await f.database.client<{ pending: boolean; id: string }[]>`
        SELECT session_stop_pending AS pending,meta->>'sessionStopId' AS id FROM kabiro.change WHERE id=${f.changeID}`;
      if (!row) throw new Error("Missing stopped review Session");
      return row;
    };
    return { ...f, stop, session };
  } catch (cause) {
    await f.dispose();
    throw cause;
  }
}

test("review startup failure before readiness marks review incomplete and settles Stop cleanly", async () => {
  const f = await candidateReviewFixture();
  const controller = f.controller(async () => {
    await f.database
      .client`UPDATE kabiro.runtime_attempt SET state='failed' WHERE id=${f.attemptID}`;
    return null;
  });
  try {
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
        f.database.client`SELECT session_state AS state FROM kabiro.change WHERE id=${f.changeID}`,
      (rows) => rows[0]?.["state"] === "failed",
    );
    expect(await f.review()).toMatchObject({ state: "incomplete", result: null, turnID: turn?.id });
    const stop = createChangeAgentStop(f.database, f.hub);
    await stop.persist(f.changeID);
    const [row] = await f.database.client<
      { id: string }[]
    >`SELECT meta->>'sessionStopId' AS id FROM kabiro.change WHERE id=${f.changeID}`;
    expect(await stop.confirm(f.changeID, row?.id, "observe")).toBe(true);
    expect(await f.turn(f.reviewID)).toEqual(turn);
    expect([f.requests(), f.interrupts()]).toEqual([0, 0]);
  } finally {
    await f.dispose();
  }
}, 30_000);

test.each(["completed", "superseded", "cancelled"] as const)(
  "late review startup failure preserves a %s review",
  async (boundary) => {
    const f = await candidateReviewFixture();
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
      await f.dispose();
    }
  },
);

test.each([
  ["distinct-unconfirmed", true],
  ["confirmed", false],
  ["reused", false],
  ["different-intent", false],
] as const)(
  "unconfirmed review Stop and maintenance boundary: case=%s allowed=%s",
  async (scenario, allowed) => {
    const f = await waitingReview(scenario !== "different-intent");
    try {
      if (scenario === "confirmed")
        await f.database
          .client`UPDATE kabiro.change SET meta=meta || jsonb_build_object('sessionNativeSessionConfirmedAt', now()::text) WHERE id=${f.changeID}`;
      if (scenario === "reused")
        await f.database
          .client`UPDATE kabiro.change SET meta=meta || jsonb_build_object('sessionImplementationSessionId', opencode_session_id) WHERE id=${f.changeID}`;
      const before = await f.session();
      expect(await f.stop.confirm(f.changeID, before.id, "observe")).toBe(allowed);
      if (allowed) {
        await beginInstallationMaintenance(f.database);
        expect(await installationInMaintenance(f.database)).toBe(true);
        await finishInstallationMaintenance(f.database);
      } else {
        await expect(beginInstallationMaintenance(f.database)).rejects.toThrow(
          "Finish or explicitly stop",
        );
        expect(await installationInMaintenance(f.database)).toBe(false);
        expect((await f.session()).pending).toBe(true);
      }
      expect([f.requests(), f.interrupts()]).toEqual([0, 0]);
    } finally {
      await f.dispose();
    }
  },
);
