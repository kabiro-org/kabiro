import type { createDatabase } from "#db/client";
import { candidateReviewPermissions } from "#domain/review";
import { createBuildBrowserController } from "../../apps/kabiro/src/agents/agent/browser-controller";
import { createChangeAdmission } from "../../apps/kabiro/src/agents/agent/change-admission";
import { createOpenCodeClient } from "../../apps/kabiro/src/agents/agent/opencode-adapter";
import { createReviewAdmission } from "../../apps/kabiro/src/agents/agent/review-admission";
import { createAgentTurnStore } from "../../apps/kabiro/src/agents/agent/turn-store";
import type { createSubstrateBrowsers, RuntimeHub } from "../../apps/kabiro/src/coding/runtime/api";
import { buildModelID, fixture } from "./change-agent-turns";
import { seedMonitoringDelegation } from "./monitoring";

export async function candidateReviewFixture(
  canonical?: string,
  database?: ReturnType<typeof createDatabase>,
  autofix = false,
  environmentSetup?: Parameters<typeof fixture>[5],
) {
  let monitoring: Awaited<ReturnType<typeof seedMonitoringDelegation>> | undefined;
  const owned = await fixture(
    canonical,
    undefined,
    database,
    undefined,
    autofix
      ? async (sql, context) => {
          monitoring = await seedMonitoringDelegation(sql, context);
          return monitoring;
        }
      : undefined,
    environmentSetup,
  );
  await owned.database
    .client`UPDATE kabiro.project SET repository_url='https://owned-build.kabiro.invalid/owned/review.git' WHERE id=${owned.projectID}`;
  const turns = createAgentTurnStore(owned.database);
  const initial = await createChangeAdmission(owned.database, buildModelID).admit(
    owned.changeID,
    owned.userID,
    { kind: "change-start", commandId: crypto.randomUUID() },
  );
  const owner = await turns.claimPending(initial.turn.id);
  if (!owner?.ownerToken) throw new Error("Missing owned initial lease");
  await owned.writers.prepareAgent(owned.changeID, initial.turn.id);
  await turns.beginDispatch(initial.turn.id, owner.ownerToken);
  await turns.settle(
    initial.turn.id,
    owner.ownerToken,
    "completed",
    "Owned implementation completed",
  );
  const commit = "d".repeat(40);
  const verificationID = crypto.randomUUID();
  const reviewID = crypto.randomUUID();
  await owned.database.client`UPDATE kabiro.change SET
    meta=meta || jsonb_build_object(
      'sessionImplementationSessionId', opencode_session_id,
      'sessionImplementationSessionConfirmedAt', meta->>'sessionNativeSessionConfirmedAt'
    ),
    session_active_turn_id=${initial.turn.id}
    WHERE id=${owned.changeID}`;
  await owned.database.client`INSERT INTO kabiro.change_commit_operation(
    id,change_id,runtime_attempt_id,sequence,commit_sha,idempotency_key,state,created_by,completed_at,meta)
    SELECT ${initial.turn.id},id,runtime_attempt_id,1,${commit},
      ${crypto.randomUUID()},'succeeded',created_by,now(),
      jsonb_build_object(
        'branchName',branch_name,'expectedParentSha',base_sha,
        'observedRemoteSha',${commit}::text,'commitMessage','Owned review candidate'
      )
    FROM kabiro.change WHERE id=${owned.changeID}`;
  await owned.database
    .client`INSERT INTO kabiro.verification(id,change_id,commit_sha,pull_request_number,
    action_run_id,created_by,state,summary,completed_at)
    VALUES(${verificationID},${owned.changeID},${commit},1,1,${owned.userID},'succeeded','Owned exact CI',now())`;
  await owned.database
    .client`INSERT INTO kabiro.candidate_review(id,verification_id,change_id,commit_sha,base_sha,created_by)
    VALUES(${reviewID},${verificationID},${owned.changeID},${commit},${"a".repeat(40)},${owned.userID})`;
  async function activeReview(targetID: string = reviewID) {
    const accepted = await createReviewAdmission(owned.database)(
      owned.changeID,
      targetID,
      owned.userID,
    );
    const turn = await turns.claimPending(accepted.turn.id);
    if (!turn?.ownerToken) throw new Error("Missing owned review lease");
    await owned.writers.prepareAgent(owned.changeID, turn.id);
    const [intent] = await owned.database.client<{ session: string }[]>`
      SELECT coding_session_id AS session FROM kabiro.agent_turn WHERE id=${turn.id} AND coding_prompt_id IS NOT NULL`;
    if (!intent) throw new Error("Missing owned review intent");
    await owned.database
      .client`UPDATE kabiro.agent_turn SET coding_runtime_attempt_id=${owned.attemptID} WHERE id=${turn.id}`;
    await owned.database.client`UPDATE kabiro.change SET session_active_turn_id=${turn.id},
      opencode_session_id=${intent.session},session_state='starting' WHERE id=${owned.changeID}`;
    await turns.beginDispatch(turn.id, turn.ownerToken);
    // This retained running review must exist in the native peer too. An ID
    // pattern alone is not proof that its Session was ever created.
    await createOpenCodeClient((request, path) =>
      owned.hub.request(owned.attemptID, "opencode", request, path),
    ).session.create({
      id: intent.session,
      location: { directory: "/workspace/project" },
      model: { id: buildModelID, providerID: "kabiro" },
      permissions: candidateReviewPermissions,
    });
    await turns.markRunning(turn.id, turn.ownerToken, async (sql) => {
      await sql`UPDATE kabiro.change SET session_state='working' WHERE id=${owned.changeID}`;
      await sql`UPDATE kabiro.candidate_review SET state='running' WHERE id=${targetID}`;
    });
    return { ...turn, ownerToken: turn.ownerToken, sessionID: intent.session };
  }
  // Injected Forge readers still require the owned Project's configured binding.
  const previousOwner = process.env["KABIRO_FORGEJO_OWNER"];
  process.env["KABIRO_FORGEJO_OWNER"] = "owned";
  function restoreEnvironment() {
    owned.restoreEnvironment();
    if (previousOwner === undefined) delete process.env["KABIRO_FORGEJO_OWNER"];
    else process.env["KABIRO_FORGEJO_OWNER"] = previousOwner;
  }
  return {
    ...owned,
    restoreEnvironment,
    async dispose() {
      try {
        await owned.dispose();
      } finally {
        restoreEnvironment();
      }
    },
    monitoring,
    turns,
    initial: initial.turn,
    commit,
    verificationID,
    reviewID,
    activeReview,
    async review(targetID: string = reviewID) {
      return (
        await owned.database.client<
          { state: string; result: unknown; evidence: unknown[]; turnID: string | null }[]
        >`
        SELECT state,result,evidence,turn_id AS "turnID" FROM kabiro.candidate_review WHERE id=${targetID}`
      )[0];
    },
  };
}

// Product-controller tests use a controlled native owner. Reusing the existing
// recorded Hub peer here does not retain a Parent browser execution path in Kabiro.
export function createBuildBrowserFixture(
  database: ReturnType<typeof createDatabase>,
  hub: RuntimeHub,
  secret: string,
  media?: Parameters<typeof createBuildBrowserController>[3],
) {
  const native: Pick<
    ReturnType<typeof createSubstrateBrowsers>,
    "prepare" | "operation" | "close"
  > = {
    async prepare(_scope, authorize, signal) {
      signal?.throwIfAborted();
      await authorize(() => {});
    },
    operation(scope, operation, beforeSend) {
      return hub.parentOperation(scope.attemptID, operation, beforeSend);
    },
    async close(scope) {
      await hub.parentOperation(scope.attemptID, {
        operationId: crypto.randomUUID(),
        action: "browser-close",
        runtimeAttemptId: scope.attemptID,
        generation: scope.generation,
        data: JSON.stringify({
          sessionId: scope.id,
          turnId: scope.turnID,
          agentSessionId: scope.agentSessionID,
          ownerId: scope.ownerID,
          expiresAt: new Date(0).toISOString(),
          call: { name: "", arguments: {} },
        }),
      });
    },
  };
  return Object.assign(createBuildBrowserController(database, secret, native, media), { native });
}
