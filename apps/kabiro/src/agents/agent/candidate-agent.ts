import {
  and,
  eq,
  exists,
  inArray,
  isNotNull,
  isNull,
  lt,
  notInArray,
  or,
  sql as query,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import {
  agentTurn,
  change,
  changeCommitOperation,
  project,
  runtimeAttempt,
  ticketConversation,
} from "#db/schema";
import { substrateRepositoryCloneURL } from "#domain/runtime/endpoints";
import { RuntimeParentOperationError } from "#domain/runtime/errors";
import { CommandError } from "../../shared/command-error";
import type { RuntimeHub } from "../../coding/runtime/api";
import { advanceCandidateCommit, earlierSubmissionUnchanged, noChangesToSubmit } from "./candidate";
import { createAgentCommitTransport } from "./commit-transport";
import { bounded, readableError } from "./native-errors";
import { createAgentTurnStore } from "./turn-store";

type Database = ReturnType<typeof createDatabase>;

export function createAgentCandidates(
  database: Database,
  hub: RuntimeHub,
  isClosed: () => boolean,
) {
  const committing = new Map<string, Promise<void>>();
  const turns = createAgentTurnStore(database);
  const commitTransport = createAgentCommitTransport(database, hub);

  async function reconcileCommit(operationID: string, recovering = false) {
    if (isClosed()) return;
    const existing = committing.get(operationID);
    if (existing) return existing;
    const work = performCommit(operationID, recovering).finally(() => {
      if (committing.get(operationID) === work) committing.delete(operationID);
    });
    committing.set(operationID, work);
    await work;
  }

  async function recoverRuntimeCommits(attemptID: string) {
    if (isClosed()) return;
    const original = alias(runtimeAttempt, "original");
    const current = alias(runtimeAttempt, "current");
    const operations = await database.db
      .select({ id: changeCommitOperation.id })
      .from(changeCommitOperation)
      .innerJoin(original, eq(original.id, changeCommitOperation.runtimeAttemptId))
      .innerJoin(change, eq(change.id, changeCommitOperation.changeId))
      .innerJoin(current, eq(current.id, change.runtimeAttemptId))
      .where(
        and(
          eq(changeCommitOperation.source, "agent"),
          notInArray(changeCommitOperation.state, ["succeeded", "failed"]),
          or(
            eq(original.id, attemptID),
            and(
              eq(current.id, attemptID),
              eq(current.state, "ready"),
              eq(changeCommitOperation.state, "commit-intended"),
              inArray(original.state, ["stopped", "failed"]),
              isNotNull(original.workspaceId),
              eq(current.workspaceId, original.workspaceId),
            ),
          ),
        ),
      )
      .orderBy(changeCommitOperation.createdAt);
    for (const operation of operations) {
      const previous = committing.get(operation.id);
      if (previous) await previous;
      if (isClosed()) return;
      await reconcileCommit(operation.id, true);
    }
  }

  function waitingSessionForOperation(
    db: ReturnType<typeof drizzleTransaction>,
    operation: { id: string; changeID: string; attemptID: string },
    requireCurrentChange = false,
  ) {
    return and(
      eq(change.id, operation.changeID),
      eq(change.sessionState, "waiting"),
      eq(change.sessionActiveTurnId, operation.id),
      eq(change.sessionRuntimeAttemptId, operation.attemptID),
      eq(change.sessionStopPending, false),
      ...(requireCurrentChange ? [eq(change.runtimeAttemptId, operation.attemptID)] : []),
      exists(
        db
          .select({ id: agentTurn.id })
          .from(agentTurn)
          .where(
            and(
              eq(agentTurn.id, operation.id),
              isNotNull(agentTurn.codingPromptId),
              eq(agentTurn.codingRuntimeAttemptId, operation.attemptID),
              eq(agentTurn.codingSessionId, change.opencodeSessionId),
            ),
          ),
      ),
    );
  }

  async function recordMissingCommitFailure(
    operation: { id: string; changeID: string; attemptID: string },
    emptyCheckout: boolean,
    absentPreparedCommit: boolean,
  ) {
    await turns.observeCommit(operation.id, async (transaction) => {
      const db = drizzleTransaction(transaction);
      const [previousSubmission] = emptyCheckout
        ? await db
            .select({ id: changeCommitOperation.id })
            .from(changeCommitOperation)
            .where(
              and(
                eq(changeCommitOperation.changeId, operation.changeID),
                eq(changeCommitOperation.state, "succeeded"),
                lt(
                  changeCommitOperation.sequence,
                  query`(${db
                    .select({ sequence: changeCommitOperation.sequence })
                    .from(changeCommitOperation)
                    .where(eq(changeCommitOperation.id, operation.id))})`,
                ),
              ),
            )
            .limit(1)
        : [];
      const diagnostic = emptyCheckout
        ? noChangesToSubmit + (previousSubmission ? earlierSubmissionUnchanged : "")
        : "Prepared commit was not found. Files were left untouched; review the checkout before starting a new Build turn.";
      const recorded = await db
        .update(changeCommitOperation)
        .set({
          state: "failed",
          completedAt: query`now()`,
          meta: query`${changeCommitOperation.meta} || jsonb_build_object(
            'lastError', ${diagnostic}::text,
            'updatedAt', now()::text
          )`,
        })
        .where(
          and(
            eq(changeCommitOperation.id, operation.id),
            eq(changeCommitOperation.state, "commit-intended"),
            isNull(changeCommitOperation.commitSha),
          ),
        )
        .returning({ id: changeCommitOperation.id });
      if (!recorded[0]) return;
      await db
        .update(change)
        .set({
          sessionState: absentPreparedCommit ? "failed" : "waiting",
          meta: query`${change.meta} || jsonb_build_object(
            'sessionLastError', ${diagnostic}::text,
            'sessionActiveInboxId', NULL::text
          )`,
          sessionUpdatedAt: query`now()`,
        })
        .where(waitingSessionForOperation(db, operation));
    });
  }

  async function performCommit(operationID: string, recovering: boolean) {
    if (isClosed()) return;
    const operations = await database.db
      .select({
        id: changeCommitOperation.id,
        changeID: changeCommitOperation.changeId,
        attemptID: changeCommitOperation.runtimeAttemptId,
        branchName: query<string>`coalesce(${changeCommitOperation.meta}->>'branchName', '')`,
        expectedParentSHA: query<string>`coalesce(${changeCommitOperation.meta}->>'expectedParentSha', '')`,
        integrationBaseSHA: query<
          string | null
        >`${changeCommitOperation.meta}->>'integrationBaseSha'`,
        isMerge: query<boolean>`coalesce((${changeCommitOperation.meta}->>'isMerge')::boolean, false)`,
        commitSHA: changeCommitOperation.commitSha,
        commitMessage: query<string>`coalesce(${changeCommitOperation.meta}->>'commitMessage', '')`,
        state: changeCommitOperation.state,
        lastError: query<string | null>`${changeCommitOperation.meta}->>'lastError'`,
        repositoryURL: project.repositoryUrl,
        nativeIntent: query<unknown>`NULLIF(${runtimeAttempt.meta}->'bindingIntent', 'null'::jsonb)`,
      })
      .from(changeCommitOperation)
      .innerJoin(change, eq(change.id, changeCommitOperation.changeId))
      .innerJoin(project, eq(project.id, change.projectId))
      .innerJoin(runtimeAttempt, eq(runtimeAttempt.id, changeCommitOperation.runtimeAttemptId))
      .where(
        and(
          eq(changeCommitOperation.id, operationID),
          eq(changeCommitOperation.source, "agent"),
          isNotNull(runtimeAttempt.atespace),
        ),
      );
    const operation = operations[0];
    if (!operation || ["succeeded", "failed"].includes(operation.state)) return;
    const mergeParentSha = operation.isMerge ? (operation.integrationBaseSHA ?? "") : "";
    try {
      await advanceCandidateCommit(
        database,
        operation,
        async () => {
          const payload = {
            operationId: operation.id,
            expectedSha: operation.expectedParentSHA,
            mergeParentSha,
            commitMessage: operation.commitMessage,
            authorName: "Kabiro",
            authorEmail: "kabiro@localhost",
          };
          return recovering
            ? commitTransport.observeRetainedCheckout(operation.attemptID, {
                ...payload,
                action: "git-observe-commit",
              })
            : commitTransport(operation.attemptID, {
                ...payload,
                action: "git-prepare-commit",
              });
        },
        (prepared) =>
          commitTransport(operation.attemptID, {
            operationId: operation.id,
            action: "git-push",
            branch: operation.branchName,
            expectedSha: operation.expectedParentSHA,
            mergeParentSha,
            commitSha: prepared.commitSHA,
            repositoryURL: substrateRepositoryCloneURL(
              operation.repositoryURL,
              operation.nativeIntent,
            ),
            username:
              process.env["KABIRO_FORGEJO_USERNAME"] ??
              process.env["KABIRO_FORGEJO_OWNER"] ??
              "kabiro",
            password: process.env["KABIRO_FORGEJO_TOKEN"] ?? "",
          }),
        async (prepared) => {
          const commitSHA = prepared.commitSHA;
          await turns.observeCommit(operation.id, async (transaction, current) => {
            const db = drizzleTransaction(transaction);
            const recorded = await db
              .update(changeCommitOperation)
              .set({
                state: "succeeded",
                completedAt: query`now()`,
                meta: query`${changeCommitOperation.meta} || jsonb_build_object(
                  'observedRemoteSha', ${commitSHA}::text,
                  'lastError', NULL::text,
                  'updatedAt', now()::text
                )`,
              })
              .where(
                and(
                  eq(changeCommitOperation.id, operation.id),
                  inArray(changeCommitOperation.state, ["committed", "push-intended"]),
                ),
              )
              .returning({ id: changeCommitOperation.id });
            if (!recorded[0] || !current) return;
            await db
              .update(change)
              .set({
                sessionState: "committed",
                meta: query`${change.meta} || jsonb_build_object(
                  'sessionActiveInboxId', NULL::text,
                  'sessionLastError', NULL::text
                )`,
                sessionUpdatedAt: query`now()`,
              })
              .where(waitingSessionForOperation(db, operation, true));
          });
        },
      );
    } catch (cause) {
      const emptyCheckout =
        cause instanceof RuntimeParentOperationError &&
        operation.state === "commit-intended" &&
        !recovering &&
        cause.action === "git-prepare-commit" &&
        cause.message === "workspace has no changes to commit" &&
        operation.lastError === null;
      const absentPreparedCommit =
        cause instanceof RuntimeParentOperationError &&
        operation.state === "commit-intended" &&
        recovering &&
        cause.action === "git-observe-commit" &&
        cause.message ===
          "the exact prepared commit was not found; current files were not committed";
      if (emptyCheckout || absentPreparedCommit) {
        await recordMissingCommitFailure(operation, emptyCheckout, absentPreparedCommit);
        return;
      }
      // Only an authority rejection proves this frame did not execute. Transport,
      // Connector and persistence errors can follow a successful commit or push.
      // A prior unresolved outcome also survives a later authority rejection.
      const rejected = cause instanceof CommandError && !recovering;
      const detail = readableError(cause);
      await turns.observeCommit(operation.id, async (transaction) => {
        const db = drizzleTransaction(transaction);
        const recorded = await db
          .update(changeCommitOperation)
          .set({
            state: query`CASE WHEN ${rejected} AND (${changeCommitOperation.meta}->>'lastError') IS NULL THEN 'failed'::kabiro.change_commit_state ELSE ${changeCommitOperation.state} END`,
            completedAt: query`CASE WHEN ${rejected} AND (${changeCommitOperation.meta}->>'lastError') IS NULL THEN now() ELSE NULL END`,
            meta: query`${changeCommitOperation.meta} || jsonb_build_object(
              'lastError', CASE WHEN ${rejected} AND (${changeCommitOperation.meta}->>'lastError') IS NULL THEN ${bounded(detail, 4_000)}::text
              ELSE ${bounded(`Commit outcome not confirmed. New Build waits for recovery. ${detail}`, 4_000)}::text END,
              'updatedAt', now()::text
            )`,
          })
          .where(
            and(
              eq(changeCommitOperation.id, operation.id),
              notInArray(changeCommitOperation.state, ["succeeded", "failed"]),
            ),
          )
          .returning({ id: changeCommitOperation.id, state: changeCommitOperation.state });
        if (!recorded[0]) return;
        await db
          .update(change)
          .set({
            sessionState: query`CASE WHEN ${recorded[0].state === "failed"} THEN 'failed'::kabiro.change_agent_state ELSE ${change.sessionState} END`,
            meta: query`${change.meta} || jsonb_build_object(
              'sessionLastError', (${db
                .select({
                  lastError: query<string | null>`${changeCommitOperation.meta}->>'lastError'`,
                })
                .from(changeCommitOperation)
                .where(eq(changeCommitOperation.id, operation.id))})
            )`,
            sessionUpdatedAt: query`now()`,
          })
          .where(waitingSessionForOperation(db, operation, true));
      });
    }
  }

  async function recordCommit(
    sql: DatabaseTransaction,
    active: { changeID: string; runtimeAttemptID: string; ticketTitle: string },
    userID: string,
    turnID: string,
  ) {
    const allowed = await sql<
      Array<{ conversationID: string | null }>
    >`SELECT turn.conversation_id AS "conversationID"
      FROM kabiro.agent_turn turn JOIN kabiro.change change ON change.id = turn.change_id
      JOIN kabiro.ticket ticket ON ticket.id = change.ticket_id
        AND ticket.requirement_approval_id = change.requirement_approval_id
      WHERE turn.id = ${turnID} AND change.state IN ('starting', 'active')
        AND ticket.trashed_at IS NULL
        AND ticket.approved_requirement_revision_id = (SELECT id FROM kabiro.requirement_revision
          WHERE ticket_id = ticket.id ORDER BY ordinal DESC LIMIT 1)
      FOR UPDATE OF change, ticket`;
    if (!allowed[0]) throw new CommandError("conflict", "Build approval changed before committing");
    if (allowed[0].conversationID) {
      const modes = await drizzleTransaction(sql)
        .select({ mode: ticketConversation.mode })
        .from(ticketConversation)
        .where(eq(ticketConversation.id, allowed[0].conversationID))
        .for("update");
      if (modes[0]?.mode !== "build")
        throw new CommandError("conflict", "Build mode changed before committing");
    }
    const changeID = active.changeID;
    const operationID = turnID;
    const created = await sql<Array<{ id: string }>>`
      INSERT INTO kabiro.change_commit_operation(
        id, change_id, runtime_attempt_id, sequence, idempotency_key, state, created_by, meta
      )
      SELECT ${operationID}, change.id, ${active.runtimeAttemptID},
        COALESCE(MAX(previous.sequence), 0) + 1,
        ${`change-commit:${changeID}:${operationID}`},
        'commit-intended', ${userID},
        jsonb_build_object(
          'branchName', change.branch_name,
          'expectedParentSha', COALESCE(
            (SELECT latest.meta->>'observedRemoteSha' FROM kabiro.change_commit_operation latest
              WHERE latest.change_id = change.id AND latest.state = 'succeeded'
              ORDER BY latest.sequence DESC LIMIT 1),
            change.base_sha
          ),
          'integrationBaseSha', (SELECT latest.meta->>'integrationBaseSha' FROM kabiro.change_commit_operation latest
            WHERE latest.change_id=change.id AND (latest.state='succeeded' OR (
              latest.source='integration' AND latest.state='failed' AND (latest.meta->>'lastError')='integration has conflicts'))
            ORDER BY latest.sequence DESC LIMIT 1),
          'isMerge', COALESCE(
            (SELECT COALESCE((integration.meta->>'isMerge')::boolean, false) FROM kabiro.change_commit_operation integration
              WHERE integration.change_id=change.id AND integration.source='integration'
                AND integration.state='failed' AND (integration.meta->>'lastError')='integration has conflicts'
                AND integration.sequence>COALESCE((SELECT MAX(sequence) FROM kabiro.change_commit_operation
                  WHERE change_id=change.id AND state='succeeded'),0)
              ORDER BY integration.sequence DESC LIMIT 1),
            false
          ),
          'commitMessage', ${active.ticketTitle}::text,
          'updatedAt', now()::text
        )
      FROM kabiro.change change
      LEFT JOIN kabiro.change_commit_operation previous ON previous.change_id = change.id
      WHERE change.id = ${changeID}
        AND change.session_state = 'waiting' AND change.session_active_turn_id = ${turnID}
        AND NOT EXISTS (
          SELECT 1 FROM kabiro.change_commit_operation pending
          WHERE pending.change_id = change.id AND pending.state NOT IN ('succeeded', 'failed')
        )
      GROUP BY change.id
      RETURNING id
    `;
    if (!created[0])
      throw new CommandError("conflict", "Build commit intent no longer owns this session");
    return created[0].id;
  }

  return {
    record: recordCommit,
    reconcile: reconcileCommit,
    recoverRuntime: recoverRuntimeCommits,
    pending: () =>
      database.db
        .select({ id: changeCommitOperation.id })
        .from(changeCommitOperation)
        .where(
          and(
            eq(changeCommitOperation.source, "agent"),
            notInArray(changeCommitOperation.state, ["succeeded", "failed"]),
          ),
        )
        .orderBy(changeCommitOperation.createdAt),
  };
}
