import { and, eq, exists, inArray, isNotNull, sql as query } from "drizzle-orm";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { notifyChangeById } from "#db/invalidation";
import { agentTurn, change, project, runtimeAttempt, ticket, ticketConversation } from "#db/schema";
import { RuntimeParentOperationError, substrateRepositoryCloneURL } from "#domain/runtime";
import type { RuntimeHub } from "../../coding/runtime/api";
import { CommandError } from "../../shared/command-error";
import { earlierSubmissionUnchanged, noChangesToSubmit } from "./candidate";
import { bounded, readableError } from "./native-errors";
import { createAgentCommitTransport } from "./transport";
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

  function waitingSessionForTurn(
    db: ReturnType<typeof drizzleTransaction>,
    target: { id: string; changeID: string; attemptID: string },
    requireCurrentChange = false,
  ) {
    return and(
      eq(change.id, target.changeID),
      eq(change.sessionState, "waiting"),
      eq(change.sessionActiveTurnId, target.id),
      eq(change.sessionRuntimeAttemptId, target.attemptID),
      eq(change.sessionStopPending, false),
      ...(requireCurrentChange ? [eq(change.runtimeAttemptId, target.attemptID)] : []),
      exists(
        db
          .select({ id: agentTurn.id })
          .from(agentTurn)
          .where(
            and(
              eq(agentTurn.id, target.id),
              isNotNull(agentTurn.codingPromptId),
              eq(agentTurn.codingRuntimeAttemptId, target.attemptID),
              eq(agentTurn.codingSessionId, change.opencodeSessionId),
            ),
          ),
      ),
    );
  }

  async function assertCommitAuthority(sql: DatabaseTransaction, turnID: string) {
    const allowed = await sql<
      Array<{ conversationID: string | null }>
    >`SELECT turn.conversation_id AS "conversationID"
      FROM kabiro.agent_turn turn JOIN kabiro.change change ON change.id = turn.change_id
      JOIN kabiro.ticket ticket ON ticket.id = change.ticket_id
        AND ticket.approved_requirement_revision_id = change.approved_requirement_revision_id
      WHERE turn.id = ${turnID} AND change.state IN ('starting', 'active')
        AND ticket.trashed_at IS NULL
        AND ticket.approved_requirement_revision_id = (SELECT id FROM kabiro.ticket_revision
          WHERE ticket_id = ticket.id AND kind = 'requirement' ORDER BY ordinal DESC LIMIT 1)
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
  }

  async function performCommit(turnID: string) {
    if (isClosed()) return;
    const [row] = await database.db
      .select({
        id: agentTurn.id,
        changeID: change.id,
        attemptID: runtimeAttempt.id,
        branchName: change.branchName,
        baseSHA: change.baseSha,
        headSHA: change.headSha,
        mergeParentSHA: query<string | null>`${change.meta}->>'integrationConflictBaseSha'`,
        ticketTitle: ticket.title,
        repositoryURL: project.repositoryUrl,
        nativeIntent: query<unknown>`NULLIF(${runtimeAttempt.meta}->'bindingIntent', 'null'::jsonb)`,
      })
      .from(agentTurn)
      .innerJoin(change, eq(change.id, agentTurn.changeId))
      .innerJoin(ticket, eq(ticket.id, change.ticketId))
      .innerJoin(project, eq(project.id, change.projectId))
      .innerJoin(runtimeAttempt, eq(runtimeAttempt.id, change.runtimeAttemptId))
      .where(
        and(
          eq(agentTurn.id, turnID),
          eq(agentTurn.state, "completed"),
          eq(change.sessionActiveTurnId, turnID),
          eq(change.sessionState, "waiting"),
          isNotNull(runtimeAttempt.atespace),
        ),
      );
    if (!row) return;
    const expectedParentSHA = row.headSHA ?? row.baseSHA;
    const mergeParentSha = row.mergeParentSHA ?? "";
    const target = { id: row.id, changeID: row.changeID, attemptID: row.attemptID };
    try {
      const prepared = await commitTransport(row.attemptID, {
        operationId: row.id,
        action: "git-prepare-commit",
        expectedSha: expectedParentSHA,
        mergeParentSha,
        commitMessage: row.ticketTitle,
        authorName: "Kabiro",
        authorEmail: "kabiro@localhost",
      });
      if (!prepared.commitSHA) throw new Error("Runtime returned no commit identity");
      const commitSHA = prepared.commitSHA;
      const pushed = await commitTransport(row.attemptID, {
        operationId: row.id,
        action: "git-push",
        branch: row.branchName,
        expectedSha: expectedParentSHA,
        mergeParentSha,
        commitSha: commitSHA,
        repositoryURL: substrateRepositoryCloneURL(row.repositoryURL, row.nativeIntent),
        username: process.env["KABIRO_FORGEJO_OWNER"] ?? "kabiro",
        password: process.env["KABIRO_FORGEJO_TOKEN"] ?? "",
      });
      if (pushed.remoteSHA !== commitSHA) throw new Error("Remote commit was not confirmed");
      await turns.observeCommit(row.id, async (transaction, current) => {
        const db = drizzleTransaction(transaction);
        await db
          .update(agentTurn)
          .set({
            meta: query`${agentTurn.meta} || jsonb_build_object(
              'committedSha', ${commitSHA}::text,
              'parentSha', ${expectedParentSHA}::text,
              'committedAt', now()::text
            )`,
          })
          .where(eq(agentTurn.id, row.id));
        if (!current) return;
        const committed = await db
          .update(change)
          .set({
            headSha: commitSHA,
            failure: null,
            ...(mergeParentSha ? { integrationBaseSha: mergeParentSha } : {}),
            sessionState: "committed",
            meta: query`${change.meta} || jsonb_build_object(
              'committedAt', now()::text,
              'commitSource', 'agent',
              'integrationConflictBaseSha', NULL::text,
              'sessionActiveInboxId', NULL::text,
              'sessionLastError', NULL::text
            )`,
            sessionUpdatedAt: query`now()`,
          })
          .where(
            and(
              waitingSessionForTurn(db, target, true),
              inArray(change.state, ["starting", "active"]),
              query`COALESCE(${change.headSha}, ${change.baseSha}) = ${expectedParentSHA}`,
            ),
          )
          .returning({ id: change.id });
        if (committed.length > 0) await notifyChangeById(transaction, row.changeID);
      });
    } catch (cause) {
      const emptyCheckout =
        cause instanceof RuntimeParentOperationError &&
        cause.action === "git-prepare-commit" &&
        cause.message === "workspace has no changes to commit";
      if (emptyCheckout) {
        const diagnostic = noChangesToSubmit + (row.headSHA ? earlierSubmissionUnchanged : "");
        await turns.observeCommit(row.id, async (transaction) => {
          const db = drizzleTransaction(transaction);
          await db
            .update(agentTurn)
            .set({
              meta: query`${agentTurn.meta} || jsonb_build_object('emptyCommitSummary', ${diagnostic}::text)`,
            })
            .where(eq(agentTurn.id, row.id));
          const waited = await db
            .update(change)
            .set({
              sessionState: "waiting",
              meta: query`${change.meta} || jsonb_build_object(
                'sessionLastError', ${diagnostic}::text,
                'sessionActiveInboxId', NULL::text
              )`,
              sessionUpdatedAt: query`now()`,
            })
            .where(waitingSessionForTurn(db, target))
            .returning({ id: change.id });
          if (waited.length > 0) await notifyChangeById(transaction, row.changeID);
        });
        return;
      }
      const detail = bounded(readableError(cause), 2_000);
      await turns.observeCommit(row.id, async (transaction) => {
        const db = drizzleTransaction(transaction);
        const failed = await db
          .update(change)
          .set({
            failure: detail,
            sessionState: "failed",
            meta: query`${change.meta} || jsonb_build_object('sessionLastError', ${detail}::text)`,
            sessionUpdatedAt: query`now()`,
          })
          .where(waitingSessionForTurn(db, target, true))
          .returning({ id: change.id });
        if (failed.length > 0) await notifyChangeById(transaction, row.changeID);
      });
    }
  }

  async function commitTurn(turnID: string) {
    if (isClosed()) return;
    const existing = committing.get(turnID);
    if (existing) return existing;
    const work = performCommit(turnID).finally(() => {
      if (committing.get(turnID) === work) committing.delete(turnID);
    });
    committing.set(turnID, work);
    await work;
  }

  return {
    assertCommitAuthority,
    commitTurn,
  };
}
