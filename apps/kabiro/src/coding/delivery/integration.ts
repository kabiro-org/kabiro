import { and, eq, isNotNull, sql as expression } from "drizzle-orm";
import type { DbExecutor } from "#db/client";
import { project, ticket as ticketTable, workspace } from "#db/schema";
import { deterministicUuid } from "#domain/digests";
import { substrateRepositoryCloneURL } from "#domain/runtime";
import { activeRuns } from "../../agents/active-runs";
import { reportFailure } from "../../platform/server/failure-log";
import { CommandError, plainErrorMessage } from "../../shared/command-error";
import {
  prepareAndPushChangeCommit,
  type RuntimeHub,
  RuntimeParentOperationError,
} from "../runtime/api";
import { activeDeliveryWhere, type AgentController, type Database, notifyIf } from "./state";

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
      const [row] = await tx
        .select({ id: ticketTable.id })
        .from(ticketTable)
        .where(and(eq(ticketTable.id, ticketID), activeDeliveryWhere()));
      return row ? Boolean(await notifyIf(tx, await update(tx), ticketID)) : false;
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
          tx
            .update(ticketTable)
            .set({ deliveryError: failure, updatedAt: expression`now()` })
            .where(and(eq(ticketTable.id, ticketID), eq(ticketTable.headSha, headSHA)))
            .returning({ id: ticketTable.id }),
        );
      }
      return null;
    }
    const [ready] = await database.db
      .select({ id: workspace.id, nativeIntent: workspace.spec })
      .from(workspace)
      .where(
        and(
          eq(workspace.ticketId, ticketID),
          eq(workspace.kind, "ticket"),
          eq(workspace.state, "ready"),
        ),
      )
      .limit(1);
    return ready ?? null;
  }

  return {
    async reconcile(ticketID: string, base: string) {
      if (activeRuns.hasActiveChange(ticketID)) return false;
      const [row] = await database.db
        .select({
          id: ticketTable.id,
          userID: ticketTable.createdBy,
          branch: ticketTable.branchName,
          baseSHA: ticketTable.baseSha,
          headSHA: ticketTable.headSha,
          failure: ticketTable.deliveryError,
          repository: project.repositoryUrl,
        })
        .from(ticketTable)
        .innerJoin(project, eq(project.id, ticketTable.projectId))
        .where(
          and(
            eq(ticketTable.id, ticketID),
            activeDeliveryWhere(),
            isNotNull(ticketTable.headSha),
            isNotNull(ticketTable.branchName),
          ),
        );
      const headSHA = row?.headSHA;
      if (!headSHA || !row.branch) return false;
      if (row.baseSHA === base) return true;
      if (row.failure === "integration has conflicts") return false;
      const ready = await ensureReadyRuntime(ticketID, row.userID, headSHA);
      if (!ready) return false;

      const operationId = deterministicUuid(`kabiro:integration:${ticketID}:${headSHA}:${base}`);
      try {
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
            repositoryURL: substrateRepositoryCloneURL(row.repository, ready.nativeIntent),
            binding: ready.nativeIntent,
            missingCommitError: "Integrated commit was not confirmed.",
            unconfirmedPushError: "Integrated remote commit was not confirmed.",
          },
        );
        return await updateActiveTicket(ticketID, (tx) =>
          tx
            .update(ticketTable)
            .set({
              headSha: integratedSHA,
              baseSha: base,
              deliveryState: "verifying",
              deliveryError: null,
              version: expression`${ticketTable.version} + 1`,
              updatedAt: expression`now()`,
            })
            .where(and(eq(ticketTable.id, ticketID), eq(ticketTable.headSha, headSHA)))
            .returning({ id: ticketTable.id }),
        );
      } catch (cause) {
        const conflict =
          cause instanceof RuntimeParentOperationError &&
          cause.message === "integration has conflicts";
        const message = (
          cause instanceof Error ? cause.message : "Integration outcome unknown"
        ).slice(0, 2000);
        const recorded = await updateActiveTicket(ticketID, (tx) =>
          tx
            .update(ticketTable)
            .set({ deliveryError: message, updatedAt: expression`now()` })
            .where(and(eq(ticketTable.id, ticketID), eq(ticketTable.headSha, headSHA)))
            .returning({ id: ticketTable.id }),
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
