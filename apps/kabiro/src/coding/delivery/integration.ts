import { and, eq, sql as expression, isNotNull } from "drizzle-orm";
import { project, ticket as T, workspace } from "#db/schema";
import { deterministicUuid } from "#domain/digests";
import { activeRuns } from "../../agents/active-runs";
import { reportFailure } from "../../platform/server/failure-log";
import { CommandError, plainErrorMessage } from "../../shared/command-error";
import {
  prepareAndPushChangeCommit,
  type RuntimeHub,
  RuntimeParentOperationError,
} from "../runtime/api";
import { type AgentController, activeDeliveryWhere, type Database, notifyIf } from "./state";

const CONFLICT_REASON = "integration has conflicts";

export function createChangeIntegration(
  database: Database,
  hub: RuntimeHub,
  agent: Pick<AgentController, "prompt">,
  runtime: { startPersisted(id: string, userID: string): Promise<unknown> },
) {
  const db = database.db;

  const patchActive = (ticketID: string, headSHA: string, set: Partial<typeof T.$inferInsert>) =>
    db.transaction(async (tx) => {
      if (activeRuns.hasActiveChange(ticketID)) return false;
      const [row] = await tx
        .select({ id: T.id })
        .from(T)
        .where(and(eq(T.id, ticketID), activeDeliveryWhere()));
      if (!row) return false;
      const rows = await tx
        .update(T)
        .set({ ...set, updatedAt: expression`now()` })
        .where(and(eq(T.id, ticketID), eq(T.headSha, headSHA)))
        .returning({ id: T.id });
      return Boolean(await notifyIf(tx, rows, ticketID));
    });

  async function ensureWorkspace(ticketID: string, userID: string, headSHA: string) {
    try {
      await runtime.startPersisted(ticketID, userID);
    } catch (cause) {
      if (cause instanceof CommandError && cause.code === "forbidden")
        await patchActive(ticketID, headSHA, {
          deliveryError:
            `Integration did not start. Open the Workspace or start Coding again to continue. ${plainErrorMessage(cause.message)}`.slice(
              0,
              2000,
            ),
        });
      return null;
    }
    const [ready] = await db
      .select({ id: workspace.id, spec: workspace.spec })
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

  async function recordFailure(
    cause: unknown,
    ctx: { ticketID: string; headSHA: string; base: string; userID: string; operationId: string },
  ) {
    const isConflict =
      cause instanceof RuntimeParentOperationError && cause.message === CONFLICT_REASON;
    const msg = (
      isConflict
        ? CONFLICT_REASON
        : cause instanceof Error
          ? cause.message
          : "Integration outcome unknown"
    ).slice(0, 2000);
    if ((await patchActive(ctx.ticketID, ctx.headSHA, { deliveryError: msg })) && isConflict)
      await agent
        .prompt(
          ctx.ticketID,
          `Kabiro started integration of exact main commit ${ctx.base} into candidate ${ctx.headSHA}. Git reported conflicts.\n\nThe existing Ticket checkout retains this exact merge. Resolve only where both approved intentions are clear.\n\nIf resolution needs a product or architecture decision, ask the human and stop. Do not silently change approved scope.\n\nDo not start another merge, abort this merge, rebase, commit or push. Preserve MERGE_HEAD. Resolve the files and run relevant checks.\n\nKabiro will create the two-parent commit, fresh Verification and independent review.`,
          ctx.userID,
          ctx.operationId,
          true,
        )
        .catch(
          reportFailure("Integration conflict repair prompt failed", { changeId: ctx.ticketID }),
        );
  }

  return {
    async reconcile(ticketID: string, base: string) {
      if (activeRuns.hasActiveChange(ticketID)) return false;
      const [row] = await db
        .select({
          userID: T.createdBy,
          branch: T.branchName,
          baseSHA: T.baseSha,
          headSHA: T.headSha,
          failure: T.deliveryError,
          repository: project.repositoryUrl,
        })
        .from(T)
        .innerJoin(project, eq(project.id, T.projectId))
        .where(
          and(
            eq(T.id, ticketID),
            activeDeliveryWhere(),
            isNotNull(T.headSha),
            isNotNull(T.branchName),
          ),
        );
      const headSHA = row?.headSHA;
      if (!headSHA || !row.branch) return false;
      if (row.baseSHA === base || row.failure === CONFLICT_REASON) return row.baseSHA === base;
      const ready = await ensureWorkspace(ticketID, row.userID, headSHA);
      if (!ready) return false;
      const operationId = deterministicUuid(`kabiro:integration:${ticketID}:${headSHA}:${base}`);
      try {
        const integratedSHA = await prepareAndPushChangeCommit(
          (id, op) => hub.parentOperation(id, op),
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
            repositoryURL: row.repository,
            binding: ready.spec,
            missingCommitError: "Integrated commit was not confirmed.",
            unconfirmedPushError: "Integrated remote commit was not confirmed.",
          },
        );
        return await patchActive(ticketID, headSHA, {
          headSha: integratedSHA,
          baseSha: base,
          deliveryState: "verifying",
          deliveryError: null,
          version: expression`${T.version} + 1` as unknown as number,
        });
      } catch (cause) {
        await recordFailure(cause, { ticketID, headSHA, base, userID: row.userID, operationId });
        return false;
      }
    },
  };
}
