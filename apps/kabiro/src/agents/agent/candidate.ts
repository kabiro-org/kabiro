import type { createDatabase, DatabaseTransaction } from "#db/client";
import { notifyChangeById } from "#db/invalidation";
import { lockChangeIn } from "../../platform/access/workspace";

export const noChangesToSubmit = "This turn changed no files, so there is nothing new to submit.";
export const earlierSubmissionUnchanged = " The earlier submission is unchanged.";

// Candidate publication has no dependency on the native commit transport or its SDK.
export async function publishWorkspaceCandidate(
  database: ReturnType<typeof createDatabase>,
  changeID: string,
) {
  await database.client.begin(async (sql) => {
    const locked = await lockChangeIn(sql, changeID);
    if (!locked.available) return;
    // The exact human receipt authorizes checks, not another Coding turn.
    // A delayed acknowledgement cannot reopen a newer Stop or Session.
    const updated = await sql<{ id: string }[]>`UPDATE kabiro.change session
      SET session_state='committed',
        meta=session.meta || jsonb_build_object('sessionLastError', NULL::text),
        session_updated_at=now()
      WHERE session.id=${changeID} AND NOT session.session_stop_pending
        AND session.session_state IN ('stopped','failed','waiting')
        AND session.head_sha IS NOT NULL
        AND session.failure IS NULL
        AND session.meta->>'commitSource' = 'workspace'
        AND session.meta->'submission'->>'state' = 'succeeded'
        AND session.meta->'submission'->>'commitSha' = session.head_sha
        AND session.session_updated_at <= (session.meta->'submission'->>'createdAt')::timestamptz
        AND EXISTS (
          SELECT 1 FROM kabiro.development_workspace workspace
          WHERE workspace.id = (session.meta->'submission'->>'workspaceId')::uuid
            AND workspace.change_id = session.id
        )
        AND NOT EXISTS (SELECT 1 FROM kabiro.agent_turn WHERE change_id=session.id
          AND state IN ('pending','dispatching','running','uncertain'))
      RETURNING session.id`;
    if (updated.length > 0) await notifyChangeById(sql, changeID);
  });
}

// Correlated predicate for Delivery's change alias.
// Human submission is an explicit receipt, not completion of historical Coding.
export function submittedCandidate(
  sql: ReturnType<typeof createDatabase>["client"] | DatabaseTransaction,
) {
  return sql`(
    change.head_sha IS NOT NULL
    AND change.failure IS NULL
    AND NOT EXISTS(SELECT 1 FROM kabiro.agent_turn WHERE change_id=change.id
      AND state IN ('pending','dispatching','running','uncertain'))
    AND (
      (change.meta->'submission'->>'state' = 'succeeded'
        AND (change.meta->'submission'->>'commitSha' = change.head_sha
          OR change.meta->>'commitSource' = 'integration')
        AND EXISTS(SELECT 1 FROM kabiro.development_workspace workspace
          WHERE workspace.id=(change.meta->'submission'->>'workspaceId')::uuid
            AND workspace.kind='ticket' AND workspace.change_id=change.id
            AND workspace.project_id=change.project_id
            AND NOT EXISTS(SELECT 1 FROM kabiro.agent_turn coding
              WHERE coding.change_id=change.id
                AND coding.created_at>=(change.meta->'submission'->>'createdAt')::timestamptz
                AND coding.authority->'review' IS NULL
                AND NOT (coding.state='completed' AND (coding.meta->>'emptyCommitSummary') IS NOT NULL))))
      OR EXISTS(SELECT 1 FROM kabiro.agent_turn turn
        WHERE turn.id=change.session_active_turn_id
          AND turn.change_id=change.id
          AND turn.state='completed'
          AND (
            ((turn.meta->>'emptyCommitSummary') IS NULL
              AND (turn.meta->>'committedSha') IS NOT NULL
              AND ((turn.meta->>'committedSha') = change.head_sha
                OR change.meta->>'commitSource' = 'integration'))
            OR (((turn.meta->>'emptyCommitSummary') IS NOT NULL OR turn.authority->'review' IS NOT NULL)
              AND EXISTS(SELECT 1 FROM kabiro.agent_turn prior
                WHERE prior.change_id=change.id
                  AND prior.state='completed'
                  AND prior.authority->'review' IS NULL
                  AND (prior.meta->>'committedSha') IS NOT NULL
                  AND ((prior.meta->>'committedSha') = change.head_sha
                    OR change.meta->>'commitSource' = 'integration')
                  AND NOT EXISTS(SELECT 1 FROM kabiro.agent_turn later
                    WHERE later.change_id=change.id
                      AND later.id <> prior.id
                      AND later.created_at >= prior.created_at
                      AND later.authority->'review' IS NULL
                      AND NOT (later.state='completed' AND (
                        (later.meta->>'emptyCommitSummary') IS NOT NULL
                        OR (later.created_at = prior.created_at AND (later.meta->>'committedSha') IS NOT NULL)
                      )))))
          ))
    )
  )`;
}
