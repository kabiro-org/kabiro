import { createHash } from "node:crypto";
import { sql as expression } from "drizzle-orm";
import type { DbExecutor } from "#db/client";
import { notifyInvalidation } from "#db/invalidation";
import { substrateRepositoryCloneURL } from "#domain/runtime";
import { projectAuthorityIn } from "../../platform/access/authority";
import { hasActiveCodingTurnIn, readChangeScopeIn } from "../../platform/access/workspace";
import { reportFailure } from "../../platform/server/failure-log";
import { CommandError, plainErrorMessage } from "../../shared/command-error";
import {
  prepareAndPushChangeCommit,
  type RuntimeHub,
  RuntimeParentOperationError,
} from "../runtime/api";
import {
  type AgentController,
  type Database,
  isBlockedForDelivery,
  loadDeliveryState,
  notifyIf,
} from "./state";

function deterministicIntegrationOperationId(changeID: string, headSHA: string, base: string) {
  const bytes = createHash("sha256")
    .update(`kabiro:integration:${changeID}:${headSHA}:${base}`)
    .digest()
    .subarray(0, 16);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const h = bytes.toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

const pendingPromotionWhere = expression`
  meta->'merge' IS NOT NULL AND (meta->'merge'->>'state') <> 'failed'
  AND ((meta->'merge'->>'state') <> 'succeeded' OR staging_promotion IS NULL OR (staging_promotion->>'state') IS DISTINCT FROM 'succeeded')`;

export function createDeliveryCoordination(database: Database) {
  return {
    async claim(projectID: string, changeID: string) {
      return database.db.transaction(async (tx) => {
        const [slot] = await tx.execute<{ changeID: string | null }>(expression`
          SELECT delivery_queue_change_id AS "changeID" FROM kabiro.project WHERE id=${projectID}`);
        if (!slot) return false;
        const [promotion] = await tx.execute<{ changeID: string }>(expression`
          SELECT id AS "changeID" FROM kabiro.change WHERE project_id=${projectID} AND ${pendingPromotionWhere} ORDER BY id LIMIT 1`);
        if (promotion && promotion.changeID !== changeID) return false;
        if (slot.changeID && slot.changeID !== changeID) {
          const holder = await loadDeliveryState(tx, slot.changeID);
          if (holder && !isBlockedForDelivery(holder, { includeSlotState: true })) return false;
        }
        const [claimed] = await tx.execute<{ id: string }>(expression`
          UPDATE kabiro.project SET delivery_queue_change_id=${changeID}, updated_at=now()
          WHERE id=${projectID} AND delivery_queue_change_id IS NOT DISTINCT FROM ${slot.changeID} RETURNING id`);
        if (!claimed) return false;
        if (slot.changeID !== changeID)
          await notifyInvalidation(tx, { projectId: projectID, scope: "lifecycle" });
        return true;
      });
    },
    async release(changeID: string) {
      const [released] = await database.db.execute<{ id: string }>(expression`
        UPDATE kabiro.project SET delivery_queue_change_id=NULL, updated_at=now()
        WHERE delivery_queue_change_id=${changeID}
          AND NOT EXISTS(SELECT 1 FROM kabiro.change WHERE id=${changeID} AND ${pendingPromotionWhere})
        RETURNING id`);
      if (released)
        await notifyInvalidation(database.db, { projectId: released.id, scope: "lifecycle" });
    },
  };
}

export function createChangeIntegration(
  database: Database,
  hub: RuntimeHub,
  agent: Pick<AgentController, "prompt">,
  runtime: { startPersisted(id: string, userID: string): Promise<unknown> },
) {
  const updateActiveChange = (
    changeID: string,
    update: (tx: DbExecutor) => PromiseLike<{ id: string }[]>,
  ) =>
    database.db.transaction(async (tx) => {
      const locked = await readChangeScopeIn(tx, changeID);
      if (!locked.available || (await hasActiveCodingTurnIn(tx, changeID))) return false;
      return Boolean(await notifyIf(tx, await update(tx), changeID));
    });

  async function authorizeIntegration(
    changeID: string,
    userID: string,
    attemptID: string,
    parentSHA: string,
    repositoryURL: string,
  ) {
    await database.db.transaction(async (tx) => {
      const locked = await readChangeScopeIn(tx, changeID);
      await projectAuthorityIn(tx, userID, locked.projectID);
      if (!locked.available || (await hasActiveCodingTurnIn(tx, changeID)))
        throw new CommandError(
          "conflict",
          "Integration writing authority changed before dispatch.",
        );
      const [valid] = await tx.execute<{ repository: string; nativeIntent: unknown }>(expression`
        SELECT p.repository_url AS repository, NULLIF(a.meta->'bindingIntent','null'::jsonb) AS "nativeIntent"
        FROM kabiro.change c JOIN kabiro.project p ON p.id=c.project_id JOIN kabiro.runtime_attempt a ON a.id=c.runtime_attempt_id
        WHERE c.id=${changeID} AND p.delivery_queue_change_id=c.id AND c.head_sha=${parentSHA}
          AND c.state='active' AND c.session_state='committed'
          AND a.id=${attemptID} AND a.state='ready' AND a.atespace IS NOT NULL`);
      if (!valid)
        throw new CommandError(
          "conflict",
          "Integration writing authority changed before dispatch.",
        );
      if (substrateRepositoryCloneURL(valid.repository, valid.nativeIntent) !== repositoryURL)
        throw new CommandError("conflict", "Integration destination changed before dispatch.");
    });
  }

  async function ensureReadyRuntime(changeID: string, userID: string, headSHA: string) {
    try {
      await runtime.startPersisted(changeID, userID);
    } catch (cause) {
      if (cause instanceof CommandError && cause.code === "forbidden") {
        const failure =
          `Integration did not start. Open the Workspace or start Coding again to continue. ${plainErrorMessage(cause.message)}`.slice(
            0,
            2000,
          );
        await updateActiveChange(changeID, (tx) =>
          tx.execute<{ id: string }>(
            expression`UPDATE kabiro.change SET failure=${failure} WHERE id=${changeID} AND state='active' AND head_sha=${headSHA} RETURNING id`,
          ),
        );
      }
      return null;
    }
    const [ready] = await database.client<{ id: string; nativeIntent: unknown }[]>`
      SELECT a.id, NULLIF(a.meta->'bindingIntent','null'::jsonb) AS "nativeIntent"
      FROM kabiro.change c JOIN kabiro.runtime_attempt a ON a.id=c.runtime_attempt_id
      WHERE c.id=${changeID} AND a.state='ready' AND a.atespace IS NOT NULL`;
    return ready ?? null;
  }

  return {
    async reconcile(changeID: string, base: string) {
      const [row] = await database.client<
        {
          id: string;
          userID: string;
          branch: string;
          headSHA: string | null;
          integrationBaseSHA: string | null;
          failure: string | null;
          conflictBaseSHA: string | null;
          repository: string;
        }[]
      >`
        SELECT c.id, c.created_by AS "userID", c.branch_name AS branch,
          c.head_sha AS "headSHA", c.integration_base_sha AS "integrationBaseSHA", c.failure,
          c.meta->>'integrationConflictBaseSha' AS "conflictBaseSHA", p.repository_url AS repository
        FROM kabiro.change c JOIN kabiro.project p ON p.id=c.project_id AND p.delivery_queue_change_id=c.id
        WHERE c.id=${changeID} AND c.state='active' AND c.cancel_requested_at IS NULL
          AND c.session_state='committed' AND c.head_sha IS NOT NULL
          AND NOT EXISTS(SELECT 1 FROM kabiro.agent_turn t WHERE t.change_id=c.id AND t.state IN ('pending','dispatching','running'))`;
      const headSHA = row?.headSHA;
      if (!headSHA) return false;
      if (row.integrationBaseSHA === base) return true;
      if (row.conflictBaseSHA === base && row.failure === "integration has conflicts") return false;
      const ready = await ensureReadyRuntime(changeID, row.userID, headSHA);
      if (!ready) return false;

      const operationId = deterministicIntegrationOperationId(changeID, headSHA, base);
      try {
        const repositoryURL = substrateRepositoryCloneURL(row.repository, ready.nativeIntent);
        await authorizeIntegration(changeID, row.userID, ready.id, headSHA, repositoryURL);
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
        return await updateActiveChange(changeID, (tx) =>
          tx.execute<{ id: string }>(expression`
            UPDATE kabiro.change
            SET head_sha=${integratedSHA}, integration_base_sha=${base}, failure=NULL,
                meta=meta || jsonb_build_object('committedAt', now()::text, 'commitSource', 'integration', 'integrationConflictBaseSha', NULL::text)
            WHERE id=${changeID} AND state='active' AND head_sha=${headSHA} RETURNING id`),
        );
      } catch (cause) {
        const conflict =
          cause instanceof RuntimeParentOperationError &&
          cause.message === "integration has conflicts";
        const message = (
          cause instanceof Error ? cause.message : "Integration outcome unknown"
        ).slice(0, 2000);
        const recorded = await updateActiveChange(changeID, (tx) =>
          tx.execute<{ id: string }>(expression`
            UPDATE kabiro.change
            SET failure=${message} ${conflict ? expression`, meta = meta || jsonb_build_object('integrationConflictBaseSha', ${base}::text)` : expression``}
            WHERE id=${changeID} AND state='active' AND head_sha=${headSHA} RETURNING id`),
        );
        if (recorded && conflict)
          await agent
            .prompt(
              changeID,
              `Kabiro started integration of exact main commit ${base} into candidate ${headSHA}. Git reported conflicts.\n\nThe existing Ticket checkout retains this exact merge. Resolve only where both approved intentions are clear.\n\nIf resolution needs a product or architecture decision, ask the human and stop. Do not silently change approved scope.\n\nDo not start another merge, abort this merge, rebase, commit or push. Preserve MERGE_HEAD. Resolve the files and run relevant checks.\n\nKabiro will create the two-parent commit, fresh Verification and independent review.`,
              row.userID,
              operationId,
              true,
            )
            .catch(
              reportFailure("Integration conflict repair prompt failed", { changeId: changeID }),
            );
        return false;
      }
    },
  };
}
