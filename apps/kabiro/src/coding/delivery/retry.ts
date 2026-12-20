import { sql as expression } from "drizzle-orm";
import type { DbExecutor } from "#db/client";
import { notifyChangeById } from "#db/invalidation";
import { activeRuns } from "../../agents/active-runs";
import { projectAuthorityIn, projectDevelopmentAuthorityIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";
import type { AgentController, Database, RuntimeController } from "./state";

export type RetryDeliveryStep =
  | { kind: "bootstrap"; verificationID: string; runtimeAttemptID: string }
  | { kind: "resume-checks" }
  | { kind: "review"; previousReviewID: string; agent: AgentController }
  | {
      kind: "promotion";
      promotionID: string;
      runtime: Pick<RuntimeController, "ensureStaging">;
    };

async function readTicketScopeIn(tx: DbExecutor, ticketID: string) {
  const [row] = await tx.execute<{ projectID: string; available: boolean }>(expression`
    SELECT project_id AS "projectID",
      (branch_name IS NOT NULL AND trashed_at IS NULL AND state <> 'cancelled'
        AND delivery_state NOT IN ('delivering', 'delivered')) AS available
    FROM kabiro.ticket WHERE id=${ticketID}`);
  if (!row) throw new CommandError("not-found", "Change not found");
  return row;
}

async function retryBootstrapIn(tx: DbExecutor, ticketID: string, verificationID: string) {
  const [reset] = await tx.execute<{ id: string }>(expression`
    UPDATE kabiro.verification
    SET state='pending', actor_name=NULL, actor_state=NULL, summary=NULL, completed_at=NULL,
        updated_at=now(), runner_id=NULL, runner_uuid=NULL, runner_token=NULL, diagnosis=NULL
    WHERE id=${verificationID} AND ticket_id=${ticketID} AND state='failed' RETURNING id`);
  if (!reset) throw new CommandError("conflict", "Verification is not in a retryable failed state");
  await tx.execute(expression`
    UPDATE kabiro.ticket SET delivery_state='verifying', delivery_error=NULL, updated_at=now()
    WHERE id=${ticketID} AND delivery_state NOT IN ('delivering','delivered')`);
  await notifyChangeById(tx, ticketID);
  return true;
}

async function retryResumeChecksIn(tx: DbExecutor, ticketID: string, available: boolean) {
  if (!available)
    throw new CommandError("conflict", "Resume checks only for an active implementation");
  const [resumed] = await tx.execute<{ id: string }>(expression`
    UPDATE kabiro.ticket
    SET delivery_state='verifying', delivery_error=NULL, updated_at=now()
    WHERE id=${ticketID} AND head_sha IS NOT NULL AND trashed_at IS NULL
      AND delivery_state NOT IN ('delivering','delivered')
    RETURNING id`);
  if (!resumed)
    throw new CommandError("conflict", "Resume checks only after a candidate commit is present");
  await notifyChangeById(tx, ticketID);
  return true;
}

async function retryReviewIn(
  tx: DbExecutor,
  ticketID: string,
  commandID: string,
  previousReviewID: string,
) {
  const [existing] = await tx.execute<{ ticketID: string }>(expression`
    SELECT ticket_id AS "ticketID" FROM kabiro.verification WHERE review_id=${commandID}::uuid LIMIT 1`);
  if (existing) {
    if (existing.ticketID !== ticketID)
      throw new CommandError("conflict", "Retry command ID belongs to another change");
    return false;
  }
  if (activeRuns.hasActiveChange(ticketID))
    throw new CommandError("conflict", "Wait for active work to finish before retrying review");
  const [updated] = await tx.execute<{ id: string }>(expression`
    UPDATE kabiro.verification
    SET review_id=${commandID}::uuid,
        review_state='pending',
        review_result=NULL,
        review_scenarios='[]'::jsonb,
        updated_at=now()
    WHERE ticket_id=${ticketID}::uuid AND review_id=${previousReviewID}::uuid
    RETURNING id`);
  if (!updated) throw new CommandError("conflict", "A newer candidate review already exists");
  await tx.execute(expression`
    UPDATE kabiro.ticket SET delivery_state='reviewing', delivery_error=NULL, updated_at=now()
    WHERE id=${ticketID} AND delivery_state NOT IN ('delivering','delivered')`);
  await notifyChangeById(tx, ticketID);
  return true;
}

export async function retryDeliveryStep(
  database: Database,
  ticketID: string,
  userID: string,
  commandID: string,
  step: RetryDeliveryStep,
): Promise<boolean> {
  if (step.kind === "review" && !step.agent.review)
    throw new CommandError("unavailable", "Independent candidate review is not configured");
  if (step.kind === "promotion") {
    const scope = await readTicketScopeIn(database.db, ticketID);
    await projectDevelopmentAuthorityIn(database.db, userID, scope.projectID);
    await step.runtime.ensureStaging?.(scope.projectID, userID);
    await notifyChangeById(database.db, ticketID, { releases: true });
    return true;
  }
  const admitted = await database.db.transaction(async (tx) => {
    const locked = await readTicketScopeIn(tx, ticketID);
    await (step.kind === "review" ? projectAuthorityIn : projectDevelopmentAuthorityIn)(
      tx,
      userID,
      locked.projectID,
    );
    if (step.kind === "bootstrap") return retryBootstrapIn(tx, ticketID, step.verificationID);
    if (step.kind === "resume-checks") return retryResumeChecksIn(tx, ticketID, locked.available);
    return retryReviewIn(tx, ticketID, commandID, step.previousReviewID);
  });
  if (admitted && step.kind === "review" && step.agent.review)
    await step.agent.review(ticketID, commandID, userID);
  return admitted;
}
