import type { createDatabase, DatabaseTransaction } from "#db/client";
import { lockChangeWriterIn } from "../../platform/access/change-writer";

// Candidate publication has no dependency on the native commit transport or its SDK.
export async function publishWorkspaceCandidate(
  database: ReturnType<typeof createDatabase>,
  changeID: string,
) {
  await database.client.begin(async (sql) => {
    const writer = await lockChangeWriterIn(sql, changeID);
    if (!writer.available || writer.state !== "unassigned") return;
    // The exact human receipt authorizes checks, not another Coding turn.
    // A delayed acknowledgement cannot reopen a newer Stop, Session or writer.
    await sql`UPDATE kabiro.change session
      SET session_state='committed',
        meta=session.meta || jsonb_build_object('sessionLastError', NULL::text),
        session_updated_at=now()
      WHERE session.id=${changeID} AND NOT session.session_stop_pending
        AND session.session_state IN ('stopped','failed','waiting')
        AND EXISTS (
          SELECT 1 FROM kabiro.operation submission
          JOIN kabiro.change_commit_operation operation ON operation.id=submission.id
          JOIN kabiro.development_workspace workspace ON workspace.id=(submission.scope_id)::uuid
          WHERE submission.kind='workspace.submission' AND submission.scope_type='workspace'
            AND operation.change_id=session.id AND workspace.change_id=session.id
            AND operation.source='workspace' AND operation.state='succeeded'
            AND operation.commit_sha=(operation.meta->>'observedRemoteSha') AND operation.completed_at IS NOT NULL
            AND (submission.payload->>'writerEpoch')::bigint=${writer.epoch}::bigint
            AND session.session_updated_at<=submission.created_at
            AND operation.id=(SELECT id FROM kabiro.change_commit_operation
              WHERE change_id=session.id AND state='succeeded' AND source<>'integration'
              ORDER BY sequence DESC LIMIT 1))
        AND NOT EXISTS (SELECT 1 FROM kabiro.agent_turn WHERE change_id=session.id
          AND state IN ('pending','dispatching','running','uncertain'))
        AND NOT EXISTS (SELECT 1 FROM kabiro.change_commit_operation WHERE change_id=session.id
          AND state NOT IN ('succeeded','failed'))`;
  });
}

// Correlated predicate for Delivery's change alias.
// Human submission is a fenced receipt, not completion of historical Coding.
export function submittedCandidate(
  sql: ReturnType<typeof createDatabase>["client"] | DatabaseTransaction,
) {
  return sql`(
    change.writer_state IN ('agent','unassigned') AND NOT COALESCE((change.meta->>'writerFenceRequired')::boolean, false)
    AND NOT EXISTS(SELECT 1 FROM kabiro.agent_turn WHERE change_id=change.id
      AND state IN ('pending','dispatching','running','uncertain'))
    AND NOT EXISTS(SELECT 1 FROM kabiro.change_commit_operation WHERE change_id=change.id
      AND state NOT IN ('succeeded','failed'))
    AND NOT EXISTS(SELECT 1 FROM kabiro.workspace_shared_document document
      JOIN kabiro.development_workspace workspace ON workspace.id=document.workspace_id
      WHERE workspace.change_id=change.id AND document.sync_state<>'clean')
    AND EXISTS(
      SELECT 1 FROM kabiro.change_commit_operation submitted
      WHERE submitted.change_id=change.id AND submitted.state='succeeded'
        AND submitted.commit_sha=(submitted.meta->>'observedRemoteSha') AND submitted.completed_at IS NOT NULL
        AND submitted.id=(SELECT id FROM kabiro.change_commit_operation
          WHERE change_id=change.id AND state='succeeded' AND source<>'integration'
          ORDER BY sequence DESC LIMIT 1)
        AND (
          (submitted.source='agent' AND submitted.id=change.session_active_turn_id
            AND EXISTS(SELECT 1 FROM kabiro.agent_turn
              WHERE id=submitted.id AND change_id=change.id AND state='completed'))
          OR (submitted.source='workspace' AND change.writer_state='unassigned'
            AND EXISTS(SELECT 1 FROM kabiro.operation submission
              JOIN kabiro.development_workspace workspace ON workspace.id=(submission.scope_id)::uuid
              JOIN kabiro.runtime_attempt attempt ON attempt.id=submitted.runtime_attempt_id
                AND attempt.workspace_id=workspace.id AND attempt.change_id=change.id
              WHERE submission.id=submitted.id AND submission.kind='workspace.submission'
                AND submission.scope_type='workspace'
                AND (submission.payload->>'writerEpoch')::bigint=change.writer_epoch
                AND workspace.kind='ticket' AND workspace.change_id=change.id
                AND workspace.project_id=change.project_id
                AND NOT EXISTS(SELECT 1 FROM kabiro.agent_turn coding
                  WHERE coding.change_id=change.id AND coding.created_at>=submission.created_at
                    AND coding.authority->'review' IS NULL)))
        )
    )
  )`;
}
