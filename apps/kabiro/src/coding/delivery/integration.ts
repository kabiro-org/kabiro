import { and, eq, sql as expression, isNotNull, isNull } from "drizzle-orm";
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
import {
  type AgentController,
  activeDeliveryWhere,
  type Database,
  notifyIf,
  queuedDeliveryWhere,
} from "./state";

const carryExecutionReceipt = (
  receipt: typeof T.$inferSelect.lastExecutionReceipt,
  headSHA: string,
  integratedSHA: string,
) =>
  receipt && receipt.commitSha === headSHA
    ? {
        ...receipt,
        commitSha: integratedSHA,
        sourceCommitSha: receipt.sourceCommitSha ?? receipt.commitSha,
      }
    : undefined;

const integratedTicketPatch = (
  row: {
    deliveryApproval: typeof T.$inferSelect.deliveryApproval;
    lastExecutionReceipt: typeof T.$inferSelect.lastExecutionReceipt;
  },
  headSHA: string,
  integratedSHA: string,
  base: string,
  allowQueued: boolean,
) => {
  const updatedApproval =
    allowQueued && row.deliveryApproval
      ? { ...row.deliveryApproval, commitSha: integratedSHA, baseSha: base, needsReverify: true }
      : undefined;
  const carriedReceipt = carryExecutionReceipt(row.lastExecutionReceipt, headSHA, integratedSHA);
  return {
    headSha: integratedSHA,
    baseSha: base,
    ...(updatedApproval ? { deliveryApproval: updatedApproval } : {}),
    ...(carriedReceipt ? { lastExecutionReceipt: carriedReceipt } : {}),
    deliveryError: null,
    version: expression`${T.version} + 1` as unknown as number,
  };
};

const CONFLICT_REASON = "integration has conflicts";
const QUEUE_CONFLICT_REASON =
  "Merge conflict while advancing in Merge Queue. Automatic repair started; review required before re-queueing.";

export type IntegrationResult =
  | { outcome: "up-to-date" }
  | { outcome: "integrated"; headSha: string }
  | { outcome: "conflict" }
  | { outcome: "busy" }
  | { outcome: "failed"; message: string };

export function createChangeIntegration(
  database: Database,
  hub: RuntimeHub,
  agent: Pick<AgentController, "prompt">,
  runtime: { startPersisted(id: string, userID: string): Promise<unknown> },
) {
  const db = database.db;

  const patchTarget = (
    ticketID: string,
    headSHA: string,
    allowQueued: boolean,
    set: Partial<typeof T.$inferInsert>,
  ) =>
    db.transaction(async (tx) => {
      if (activeRuns.hasActiveChange(ticketID)) return false;
      // Put queue/active & approval predicates directly on the UPDATE so concurrent dequeue can never be resurrected.
      const rows = await tx
        .update(T)
        .set({ ...set, updatedAt: expression`now()` })
        .where(
          and(
            eq(T.id, ticketID),
            eq(T.headSha, headSHA),
            isNull(T.codingAdmission),
            allowQueued
              ? and(
                  queuedDeliveryWhere(),
                  eq(expression<string>`${T.deliveryApproval}->>'commitSha'`, headSHA),
                )
              : activeDeliveryWhere(),
          ),
        )
        .returning({ id: T.id });
      return Boolean(await notifyIf(tx, rows, ticketID));
    });

  async function ensureWorkspace(
    ticketID: string,
    userID: string,
    headSHA: string,
    allowQueued: boolean,
  ) {
    try {
      await runtime.startPersisted(ticketID, userID);
    } catch (cause) {
      if (cause instanceof CommandError && cause.code === "forbidden")
        await patchTarget(ticketID, headSHA, allowQueued, {
          ...(allowQueued ? { deliveryApproval: null, deliveryQueuedAt: null } : {}),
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
      .where(and(eq(workspace.ticketId, ticketID), eq(workspace.kind, "ticket")))
      .limit(1);
    return ready ?? null;
  }

  async function recordFailure(
    cause: unknown,
    ctx: {
      ticketID: string;
      headSHA: string;
      base: string;
      userID: string;
      operationId: string;
      allowQueued: boolean;
    },
  ): Promise<IntegrationResult> {
    const isConflict =
      cause instanceof RuntimeParentOperationError && cause.message === CONFLICT_REASON;
    const msg = (
      isConflict
        ? ctx.allowQueued
          ? QUEUE_CONFLICT_REASON
          : CONFLICT_REASON
        : cause instanceof Error
          ? cause.message
          : "Integration outcome unknown"
    ).slice(0, 2000);
    const patched = await patchTarget(ctx.ticketID, ctx.headSHA, ctx.allowQueued, {
      deliveryError: msg,
      ...(ctx.allowQueued
        ? {
            deliveryApproval: null,
            deliveryQueuedAt: null,
            ...(isConflict ? { humanReviewRequired: true } : {}),
          }
        : {}),
    });
    if (patched && isConflict)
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
    return isConflict ? { outcome: "conflict" } : { outcome: "failed", message: msg };
  }

  return {
    async reconcile(
      ticketID: string,
      base: string,
      options?: { allowQueued?: boolean | undefined },
    ): Promise<IntegrationResult> {
      const allowQueued = options?.allowQueued ?? false;
      if (activeRuns.hasActiveChange(ticketID)) return { outcome: "busy" };
      const [row] = await db
        .select({
          userID: T.createdBy,
          branch: T.branchName,
          baseSHA: T.baseSha,
          headSHA: T.headSha,
          failure: T.deliveryError,
          deliveryApproval: T.deliveryApproval,
          lastExecutionReceipt: T.lastExecutionReceipt,
          repository: project.repositoryUrl,
        })
        .from(T)
        .innerJoin(project, eq(project.id, T.projectId))
        .where(
          and(
            eq(T.id, ticketID),
            allowQueued ? queuedDeliveryWhere() : activeDeliveryWhere(),
            isNull(T.codingAdmission),
            isNotNull(T.headSha),
            isNotNull(T.branchName),
          ),
        );
      const headSHA = row?.headSHA;
      if (!headSHA || !row.branch) return { outcome: "busy" };
      if (row.baseSHA === base) return { outcome: "up-to-date" };
      if (!allowQueued && row.failure === CONFLICT_REASON) return { outcome: "conflict" };
      const ready = await ensureWorkspace(ticketID, row.userID, headSHA, allowQueued);
      if (!ready) return { outcome: "failed", message: "Workspace could not be started" };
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
        const ok = await patchTarget(
          ticketID,
          headSHA,
          allowQueued,
          integratedTicketPatch(row, headSHA, integratedSHA, base, allowQueued),
        );
        return ok ? { outcome: "integrated", headSha: integratedSHA } : { outcome: "busy" };
      } catch (cause) {
        return recordFailure(cause, {
          ticketID,
          headSHA,
          base,
          userID: row.userID,
          operationId,
          allowQueued,
        });
      }
    },
  };
}
