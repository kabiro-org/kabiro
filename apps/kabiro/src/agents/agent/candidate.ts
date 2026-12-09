import { and, eq, inArray, sql as query } from "drizzle-orm";
import { z } from "zod";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { change, changeCommitOperation, operation } from "#db/schema";
import type { createForgejoClient } from "#forge/forge";
import { forgeRepositoryFromURL } from "#forge/repository";
import { lockChangeWriterIn } from "../../platform/access/change-writer";
import { CommandError } from "../../shared/command-error";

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

type Database = ReturnType<typeof createDatabase>;
type CandidateCommit = {
  id: string;
  changeID: string;
  attemptID: string;
  state: string;
  commitSHA: string | null;
};
type PreparedCandidate = CandidateCommit & { commitSHA: string };
type CandidateAction = "git-prepare-commit" | "git-observe-commit" | "git-push";
export type WorkspaceCandidate = CandidateCommit & {
  branch: string;
  expectedHead: string;
  remoteHead: string;
  message: string;
  repositoryURL: string;
  actorID: string;
  epoch: string;
  attempted: boolean;
};

export const noChangesToSubmit = "This turn changed no files, so there is nothing new to submit.";
export const earlierSubmissionUnchanged = " The earlier submission is unchanged.";

// Shared progression accepts the source-specific dispatch and publication callbacks.
export async function advanceCandidateCommit<T extends CandidateCommit>(
  database: Database,
  candidate: T,
  prepare: () => Promise<{ commitSHA?: string }>,
  push: (prepared: T & PreparedCandidate) => Promise<{ remoteSHA?: string }>,
  publish: (prepared: T & PreparedCandidate) => Promise<void>,
) {
  if (candidate.state === "succeeded" || candidate.state === "failed") return;
  let commitSHA = candidate.commitSHA;
  if (candidate.state === "commit-intended") {
    const prepared = await prepare();
    if (!prepared.commitSHA) throw new Error("Runtime returned no commit identity");
    commitSHA = prepared.commitSHA;
    await database.db
      .update(changeCommitOperation)
      .set({
        state: "push-intended",
        commitSha: commitSHA,
        meta: query`${changeCommitOperation.meta} || jsonb_build_object('updatedAt', now()::text)`,
      })
      .where(
        and(
          eq(changeCommitOperation.id, candidate.id),
          eq(changeCommitOperation.state, "commit-intended"),
        ),
      );
  }
  if (!commitSHA) throw new Error("Commit identity is missing");
  const prepared = { ...candidate, state: "push-intended", commitSHA };
  const pushed = await push(prepared);
  if (pushed.remoteSHA !== commitSHA) throw new Error("Remote commit was not confirmed");
  await publish(prepared);
}

export async function recordWorkspaceCandidateIn(
  sql: DatabaseTransaction,
  intent: {
    id: string;
    changeID: string;
    attemptID: string;
    workspaceID: string;
    actorID: string;
    branch: string;
    base: string;
    expectedHead: string;
    remoteHead: string;
    message: string;
    repositoryURL: string;
    writerEpoch: string;
  },
) {
  const db = drizzleTransaction(sql);
  await db.insert(changeCommitOperation).values({
    id: intent.id,
    changeId: intent.changeID,
    runtimeAttemptId: intent.attemptID,
    sequence: query`(${db
      .select({ sequence: query<number>`COALESCE(max(${changeCommitOperation.sequence}),0)+1` })
      .from(changeCommitOperation)
      .where(eq(changeCommitOperation.changeId, intent.changeID))})`,
    idempotencyKey: `workspace:${intent.id}`,
    state: "commit-intended",
    createdBy: intent.actorID,
    source: "workspace",
    meta: {
      branchName: intent.branch,
      expectedParentSha: intent.expectedHead,
      integrationBaseSha: intent.base,
      isMerge: false,
      commitMessage: intent.message,
      updatedAt: new Date().toISOString(),
    },
  });
  await db
    .update(change)
    .set({
      writerState: "unassigned",
      writerUserId: null,
      meta: query`${change.meta} || jsonb_build_object('writerTurnId', NULL::text)`,
      writerEpoch: query`${change.writerEpoch}+1`,
      writerUpdatedAt: query`now()`,
    })
    .where(eq(change.id, intent.changeID));
  await db.insert(operation).values({
    id: intent.id,
    kind: "workspace.submission",
    scopeType: "workspace",
    scopeId: intent.workspaceID,
    idempotencyKey: `workspace.submission:${intent.id}`,
    activeKey: null,
    state: "intended",
    createdBy: intent.actorID,
    payload: {
      id: intent.id,
      workspaceId: intent.workspaceID,
      actorId: intent.actorID,
      writerEpoch: Number(BigInt(intent.writerEpoch) + 1n),
      remoteHead: intent.remoteHead,
      repositoryUrl: intent.repositoryURL,
      prepareAttemptedAt: null,
    },
  });
}

export async function submitWorkspaceCandidate<T extends WorkspaceCandidate>(
  database: Database,
  candidate: T,
  invoke: (candidate: T, action: CandidateAction) => Promise<{ commitSHA?: string }>,
  forge: Pick<ReturnType<typeof createForgejoClient>, "getBranch">,
) {
  try {
    await advanceCandidateCommit(
      database,
      candidate,
      async () => {
        const prepared = await invoke(
          candidate,
          candidate.attempted ? "git-observe-commit" : "git-prepare-commit",
        );
        return {
          commitSHA: z
            .string()
            .regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/)
            .parse(prepared.commitSHA),
        };
      },
      async (prepared) => {
        const repository = forgeRepositoryFromURL(prepared.repositoryURL);
        let remote = await forge.getBranch(repository, prepared.branch);
        if (remote?.headSha !== prepared.commitSHA) {
          if (remote?.headSha !== prepared.remoteHead)
            throw new CommandError(
              "conflict",
              "Ticket branch changed outside this submission. Nothing was force-pushed.",
            );
          await invoke(prepared, "git-push");
          remote = await forge.getBranch(repository, prepared.branch);
        }
        if (remote?.headSha !== prepared.commitSHA)
          throw new CommandError(
            "unavailable",
            "Exact submitted commit is not confirmed on the Ticket branch",
          );
        return { remoteSHA: remote.headSha };
      },
      async (prepared) => {
        await database.client.begin(async (sql) => {
          const writer = await lockChangeWriterIn(sql, prepared.changeID);
          const db = drizzleTransaction(sql);
          await db
            .update(changeCommitOperation)
            .set({
              state: "succeeded",
              completedAt: query`now()`,
              meta: query`${changeCommitOperation.meta} || jsonb_build_object(
                'observedRemoteSha', ${prepared.commitSHA}::text,
                'lastError', NULL::text,
                'updatedAt', now()::text
              )`,
            })
            .where(
              and(
                eq(changeCommitOperation.id, prepared.id),
                eq(changeCommitOperation.state, "push-intended"),
              ),
            );
          // Keep historical Turn and Session state while recording the external receipt.
          if (writer.available && writer.state === "unassigned" && writer.epoch === prepared.epoch)
            await db
              .update(change)
              .set({ state: "active", failure: null, version: query`${change.version}+1` })
              .where(
                and(
                  eq(change.id, prepared.changeID),
                  eq(change.runtimeAttemptId, prepared.attemptID),
                  inArray(change.state, ["starting", "failed"]),
                ),
              );
        });
      },
    );
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : "";
    if (
      [
        "workspace has no changes to commit",
        "workspace HEAD no longer matches the commit intent",
        "an ordinary commit cannot accept an unadmitted merge",
      ].includes(message)
    )
      await database.client.begin(async (sql) => {
        const writer = await lockChangeWriterIn(sql, candidate.changeID);
        const db = drizzleTransaction(sql);
        const [failed] = await db
          .update(changeCommitOperation)
          .set({
            state: "failed",
            completedAt: query`now()`,
            meta: query`${changeCommitOperation.meta} || jsonb_build_object(
              'lastError', ${message}::text,
              'updatedAt', now()::text
            )`,
          })
          .where(
            and(
              eq(changeCommitOperation.id, candidate.id),
              eq(changeCommitOperation.state, "commit-intended"),
            ),
          )
          .returning({ id: changeCommitOperation.id });
        if (failed && writer.state === "unassigned" && writer.epoch === candidate.epoch)
          await db
            .update(change)
            .set({
              writerState: "human",
              writerUserId: candidate.actorID,
              writerEpoch: query`${change.writerEpoch}+1`,
              writerUpdatedAt: query`now()`,
            })
            .where(eq(change.id, candidate.changeID));
      });
    throw cause;
  }
}
