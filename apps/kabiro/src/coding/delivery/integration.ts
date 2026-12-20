import { createHash } from "node:crypto";
import { sql as expression } from "drizzle-orm";
import type { DbExecutor } from "#db/client";
import { substrateRepositoryCloneURL } from "#domain/runtime";
import { activeRuns } from "../../agents/active-runs";
import { reportFailure } from "../../platform/server/failure-log";
import { CommandError, plainErrorMessage } from "../../shared/command-error";
import {
  prepareAndPushChangeCommit,
  type RuntimeHub,
  RuntimeParentOperationError,
} from "../runtime/api";
import { type AgentController, type Database, notifyIf } from "./state";

function deterministicIntegrationOperationId(ticketID: string, headSHA: string, base: string) {
  const bytes = createHash("sha256")
    .update(`kabiro:integration:${ticketID}:${headSHA}:${base}`)
    .digest()
    .subarray(0, 16);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const h = bytes.toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

export function createChangeIntegration(
  database: Database,
  hub: RuntimeHub,
  agent: Pick<AgentController, "prompt">,
  runtime: { startPersisted(id: string, userID: string): Promise<unknown> },
) {
  const updateActiveTicket = (
    ticketID: string,
    update: (tx: DbExecutor) => PromiseLike<{ id: string }[]>,
  ) =>
    database.db.transaction(async (tx) => {
      if (activeRuns.hasActiveChange(ticketID)) return false;
      const [row] = await tx.execute<{ available: boolean }>(expression`
        SELECT (trashed_at IS NULL AND state <> 'cancelled'
          AND delivery_state IN ('building','verifying','reviewing','ready')) AS available
        FROM kabiro.ticket WHERE id=${ticketID}`);
      if (!row?.available) return false;
      return Boolean(await notifyIf(tx, await update(tx), ticketID));
    });

  async function ensureReadyRuntime(ticketID: string, userID: string, headSHA: string) {
    try {
      await runtime.startPersisted(ticketID, userID);
    } catch (cause) {
      if (cause instanceof CommandError && cause.code === "forbidden") {
        const failure =
          `Integration did not start. Open the Workspace or start Coding again to continue. ${plainErrorMessage(cause.message)}`.slice(
            0,
            2000,
          );
        await updateActiveTicket(ticketID, (tx) =>
          tx.execute<{ id: string }>(
            expression`UPDATE kabiro.ticket SET delivery_error=${failure}, updated_at=now() WHERE id=${ticketID} AND head_sha=${headSHA} RETURNING id`,
          ),
        );
      }
      return null;
    }
    const [ready] = await database.db.execute<{ id: string; nativeIntent: unknown }>(expression`
      SELECT id, spec AS "nativeIntent"
      FROM kabiro.workspace
      WHERE ticket_id=${ticketID} AND kind='ticket' AND state='ready'
      LIMIT 1`);
    return ready ?? null;
  }

  return {
    async reconcile(ticketID: string, base: string) {
      if (activeRuns.hasActiveChange(ticketID)) return false;
      const [row] = await database.db.execute<{
        id: string;
        userID: string;
        branch: string | null;
        baseSHA: string | null;
        headSHA: string | null;
        failure: string | null;
        repository: string;
      }>(expression`
        SELECT t.id, t.created_by AS "userID", t.branch_name AS branch,
          t.base_sha AS "baseSHA", t.head_sha AS "headSHA", t.delivery_error AS failure,
          p.repository_url AS repository
        FROM kabiro.ticket t JOIN kabiro.project p ON p.id=t.project_id
        WHERE t.id=${ticketID} AND t.trashed_at IS NULL AND t.state <> 'cancelled'
          AND t.delivery_state IN ('building','verifying','reviewing','ready')
          AND t.head_sha IS NOT NULL AND t.branch_name IS NOT NULL`);
      const headSHA = row?.headSHA;
      if (!headSHA || !row.branch) return false;
      if (row.baseSHA === base) return true;
      if (row.failure === "integration has conflicts") return false;
      const ready = await ensureReadyRuntime(ticketID, row.userID, headSHA);
      if (!ready) return false;

      const operationId = deterministicIntegrationOperationId(ticketID, headSHA, base);
      try {
        const repositoryURL = substrateRepositoryCloneURL(row.repository, ready.nativeIntent);
        const integratedSHA = await prepareAndPushChangeCommit(
          (attemptID, op) => hub.parentOperation(attemptID, op),
          {
            attemptID: ready.id,
            operationId,
            prepareAction: "git-prepare-integration",
            expectedPrepareSha: headSHA,
            mergeParentSha: base,
            commitMessage: "Integrate current main",
            authorName: "Kabiro",
            authorEmail: "kabiro@localhost",
            branch: row.branch,
            repositoryURL,
            username: process.env["KABIRO_FORGEJO_OWNER"] ?? "kabiro",
            password: process.env["KABIRO_FORGEJO_TOKEN"] ?? "",
            missingCommitError: "Integrated commit was not confirmed.",
            unconfirmedPushError: "Integrated remote commit was not confirmed.",
          },
        );
        return await updateActiveTicket(ticketID, (tx) =>
          tx.execute<{ id: string }>(expression`
            UPDATE kabiro.ticket
            SET head_sha=${integratedSHA}, base_sha=${base}, delivery_state='verifying',
                delivery_error=NULL, version=version+1, updated_at=now()
            WHERE id=${ticketID} AND head_sha=${headSHA} RETURNING id`),
        );
      } catch (cause) {
        const conflict =
          cause instanceof RuntimeParentOperationError &&
          cause.message === "integration has conflicts";
        const message = (
          cause instanceof Error ? cause.message : "Integration outcome unknown"
        ).slice(0, 2000);
        const recorded = await updateActiveTicket(ticketID, (tx) =>
          tx.execute<{ id: string }>(expression`
            UPDATE kabiro.ticket
            SET delivery_error=${message}, updated_at=now()
            WHERE id=${ticketID} AND head_sha=${headSHA} RETURNING id`),
        );
        if (recorded && conflict)
          await agent
            .prompt(
              ticketID,
              `Kabiro started integration of exact main commit ${base} into candidate ${headSHA}. Git reported conflicts.\n\nThe existing Ticket checkout retains this exact merge. Resolve only where both approved intentions are clear.\n\nIf resolution needs a product or architecture decision, ask the human and stop. Do not silently change approved scope.\n\nDo not start another merge, abort this merge, rebase, commit or push. Preserve MERGE_HEAD. Resolve the files and run relevant checks.\n\nKabiro will create the two-parent commit, fresh Verification and independent review.`,
              row.userID,
              operationId,
              true,
            )
            .catch(
              reportFailure("Integration conflict repair prompt failed", { changeId: ticketID }),
            );
        return false;
      }
    },
  };
}
