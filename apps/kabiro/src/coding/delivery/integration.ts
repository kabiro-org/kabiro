import { createHash } from "node:crypto";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { notifyChangeById, notifyInvalidation } from "#db/invalidation";
import { substrateRepositoryCloneURL } from "#domain/runtime";
import type { createAgentController } from "../../agents/agent/api";
import { projectAuthorityIn } from "../../platform/access/authority";
import { hasActiveCodingTurnIn, lockChangeIn } from "../../platform/access/workspace";
import { reportFailure } from "../../platform/server/failure-log";
import { CommandError, plainErrorMessage } from "../../shared/command-error";
import { type RuntimeHub, RuntimeParentOperationError } from "../runtime/api";
import { isChangeBlockedForDelivery } from "./controller-projection";

function deterministicIntegrationOperationId(
  changeID: string,
  headSHA: string,
  base: string,
): string {
  const bytes = createHash("sha256")
    .update(`kabiro:integration:${changeID}:${headSHA}:${base}`)
    .digest()
    .subarray(0, 16);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const h = bytes.toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

const UNSETTLED_PROMOTION_SQL = `(meta->'merge' IS NOT NULL AND (meta->'merge'->>'state')<>'failed' AND ((meta->'merge'->>'state')<>'succeeded' OR staging_promotion IS NULL OR (staging_promotion->>'state') IS DISTINCT FROM 'succeeded'))`;

export function createDeliveryCoordination(database: ReturnType<typeof createDatabase>) {
  return {
    async claim(projectID: string, changeID: string) {
      return database.client.begin(async (sql) => {
        const [slot] = await sql<{ changeID: string | null }[]>`
          SELECT delivery_queue_change_id AS "changeID" FROM kabiro.project WHERE id=${projectID} FOR UPDATE`;
        if (!slot) return false;
        const [promotion] = await sql<{ changeID: string }[]>`
          SELECT id AS "changeID" FROM kabiro.change
          WHERE project_id=${projectID} AND ${sql.unsafe(UNSETTLED_PROMOTION_SQL)} ORDER BY id LIMIT 1`;
        if (promotion && promotion.changeID !== changeID) return false;
        if (
          slot.changeID &&
          slot.changeID !== changeID &&
          !(await isChangeBlockedForDelivery(drizzleTransaction(sql), slot.changeID, {
            includeSlotState: true,
          }))
        )
          return false;
        const claimed = await sql<{ id: string }[]>`
          UPDATE kabiro.project SET delivery_queue_change_id=${changeID}, updated_at=now()
          WHERE id=${projectID} AND delivery_queue_change_id IS DISTINCT FROM ${changeID} RETURNING id`;
        if (claimed.length > 0)
          await notifyInvalidation(sql, { projectId: projectID, scope: "lifecycle" });
        return true;
      });
    },
    async release(changeID: string) {
      await database.client.begin(async (sql) => {
        const [slot] = await sql<{ projectID: string }[]>`
          SELECT id AS "projectID" FROM kabiro.project WHERE delivery_queue_change_id=${changeID} FOR UPDATE`;
        if (!slot) return;
        const released = await sql<{ id: string }[]>`
          UPDATE kabiro.project SET delivery_queue_change_id=NULL, updated_at=now()
          WHERE id=${slot.projectID} AND delivery_queue_change_id=${changeID}
            AND NOT EXISTS(SELECT 1 FROM kabiro.change WHERE id=${changeID} AND ${sql.unsafe(UNSETTLED_PROMOTION_SQL)})
          RETURNING id`;
        if (released.length > 0)
          await notifyInvalidation(sql, { projectId: slot.projectID, scope: "lifecycle" });
      });
    },
  };
}

// Integration merges current defaultBranch directly in the existing Ticket checkout.
export function createChangeIntegration(
  database: ReturnType<typeof createDatabase>,
  hub: RuntimeHub,
  agent: {
    prompt(
      ...args: Parameters<ReturnType<typeof createAgentController>["prompt"]>
    ): Promise<unknown>;
  },
  runtime: { startPersisted(id: string, userID: string): Promise<unknown> },
) {
  async function updateActiveChangeIn(
    changeID: string,
    update: (sql: DatabaseTransaction) => PromiseLike<{ id: string }[]>,
  ) {
    return database.client.begin(async (sql) => {
      const locked = await lockChangeIn(sql, changeID);
      if (!locked.available || (await hasActiveCodingTurnIn(sql, changeID))) return false;
      const rows = await update(sql);
      if (rows.length === 1) await notifyChangeById(sql, changeID);
      return rows.length === 1;
    });
  }

  async function authorizeIntegrationSend(input: {
    changeID: string;
    userID: string;
    attemptID: string;
    parentSHA: string;
    repositoryURL: string;
  }) {
    await database.client.begin(async (sql) => {
      const locked = await lockChangeIn(sql, input.changeID);
      await projectAuthorityIn(sql, input.userID, locked.projectID);
      if (!locked.available || (await hasActiveCodingTurnIn(sql, input.changeID)))
        throw new CommandError(
          "conflict",
          "Integration writing authority changed before dispatch.",
        );
      const [valid] = await sql<{ repository: string; nativeIntent: unknown }[]>`
        SELECT p.repository_url AS repository, NULLIF(a.meta->'bindingIntent','null'::jsonb) AS "nativeIntent"
        FROM kabiro.change c JOIN kabiro.project p ON p.id=c.project_id JOIN kabiro.runtime_attempt a ON a.id=c.runtime_attempt_id
        WHERE c.id=${input.changeID} AND p.delivery_queue_change_id=c.id AND c.head_sha=${input.parentSHA}
          AND c.state='active' AND c.session_state='committed'
          AND a.id=${input.attemptID} AND a.state='ready' AND a.atespace IS NOT NULL`;
      if (!valid)
        throw new CommandError(
          "conflict",
          "Integration writing authority changed before dispatch.",
        );
      if (substrateRepositoryCloneURL(valid.repository, valid.nativeIntent) !== input.repositoryURL)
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
        await updateActiveChangeIn(
          changeID,
          (sql) =>
            sql<
              { id: string }[]
            >`UPDATE kabiro.change SET failure=${failure} WHERE id=${changeID} AND state='active' AND head_sha=${headSHA} RETURNING id`,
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

  async function recordIntegrationFailure(
    input: { changeID: string; userID: string; headSHA: string; base: string; operationId: string },
    cause: unknown,
  ) {
    const conflict =
      cause instanceof RuntimeParentOperationError && cause.message === "integration has conflicts";
    const message = (cause instanceof Error ? cause.message : "Integration outcome unknown").slice(
      0,
      2000,
    );
    const recorded = await updateActiveChangeIn(
      input.changeID,
      (sql) =>
        sql<{ id: string }[]>`
        UPDATE kabiro.change
        SET failure=${message} ${conflict ? sql`, meta = meta || jsonb_build_object('integrationConflictBaseSha', ${input.base}::text)` : sql``}
        WHERE id=${input.changeID} AND state='active' AND head_sha=${input.headSHA} RETURNING id`,
    );
    if (!recorded || !conflict) return;
    await agent
      .prompt(
        input.changeID,
        [
          `Kabiro started integration of exact main commit ${input.base} into candidate ${input.headSHA}. Git reported conflicts.`,
          "The existing Ticket checkout retains this exact merge. Resolve only where both approved intentions are clear.",
          "If resolution needs a product or architecture decision, ask the human and stop. Do not silently change approved scope.",
          "Do not start another merge, abort this merge, rebase, commit or push. Preserve MERGE_HEAD. Resolve the files and run relevant checks.",
          "Kabiro will create the two-parent commit, fresh Verification and independent review.",
        ].join("\n\n"),
        input.userID,
        input.operationId,
        true,
      )
      .catch(
        reportFailure("Integration conflict repair prompt failed", { changeId: input.changeID }),
      );
  }

  return {
    async reconcile(changeID: string, base: string) {
      const [row] = await database.client<
        {
          id: string;
          projectID: string;
          userID: string;
          branch: string;
          headSHA: string | null;
          integrationBaseSHA: string | null;
          failure: string | null;
          conflictBaseSHA: string | null;
          repository: string;
        }[]
      >`
        SELECT c.id, c.project_id AS "projectID", c.created_by AS "userID", c.branch_name AS branch,
          c.head_sha AS "headSHA", c.integration_base_sha AS "integrationBaseSHA", c.failure,
          c.meta->>'integrationConflictBaseSha' AS "conflictBaseSHA", p.repository_url AS repository
        FROM kabiro.change c JOIN kabiro.project p ON p.id=c.project_id AND p.delivery_queue_change_id=c.id
        WHERE c.id=${changeID} AND c.state='active' AND c.cancel_requested_at IS NULL
          AND c.session_state='committed' AND NOT c.session_stop_pending AND c.head_sha IS NOT NULL
          AND NOT EXISTS(SELECT 1 FROM kabiro.agent_turn t WHERE t.change_id=c.id AND t.state IN ('pending','dispatching','running','uncertain'))`;
      if (!row?.headSHA) return false;
      const headSHA = row.headSHA;
      if (row.integrationBaseSHA === base) return true;
      if (row.conflictBaseSHA === base && row.failure === "integration has conflicts") return false;

      const ready = await ensureReadyRuntime(changeID, row.userID, headSHA);
      if (!ready) return false;

      const operationId = deterministicIntegrationOperationId(changeID, headSHA, base);
      try {
        const repositoryURL = substrateRepositoryCloneURL(row.repository, ready.nativeIntent);
        const basePayload = {
          operationId,
          expectedSha: headSHA,
          mergeParentSha: base,
          commitMessage: "Integrate current main",
          authorName: "Kabiro",
          authorEmail: "kabiro@localhost",
          repositoryURL,
          branch: row.branch,
          username: process.env["KABIRO_FORGEJO_OWNER"] ?? "kabiro",
          password: process.env["KABIRO_FORGEJO_TOKEN"] ?? "",
        };
        const send = async (action: "git-prepare-integration" | "git-push", commitSha = "") => {
          await authorizeIntegrationSend({
            changeID,
            userID: row.userID,
            attemptID: ready.id,
            parentSHA: headSHA,
            repositoryURL,
          });
          return hub.parentOperation(ready.id, { ...basePayload, action, commitSha });
        };
        const prepared = await send("git-prepare-integration");
        const integratedSHA = prepared.commitSHA;
        if (!integratedSHA) throw new Error("Integrated commit was not confirmed.");
        const pushed = await send("git-push", integratedSHA);
        if (pushed.remoteSHA !== integratedSHA)
          throw new Error("Integrated remote commit was not confirmed.");
        return await updateActiveChangeIn(
          changeID,
          (sql) =>
            sql<{ id: string }[]>`
            UPDATE kabiro.change
            SET head_sha=${integratedSHA}, integration_base_sha=${base}, failure=NULL,
                meta=meta || jsonb_build_object('committedAt', now()::text, 'commitSource', 'integration', 'integrationConflictBaseSha', NULL::text)
            WHERE id=${changeID} AND state='active' AND head_sha=${headSHA} RETURNING id`,
        );
      } catch (cause) {
        await recordIntegrationFailure(
          { changeID, userID: row.userID, headSHA, base, operationId },
          cause,
        );
        return false;
      }
    },
  };
}
