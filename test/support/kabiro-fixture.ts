import { expect, type Page } from "@playwright/test";
import { createDatabase, type DatabaseTransaction } from "#db/client";
import { eventually } from "../fixtures/kabiro-process";

export async function signIn(page: Page) {
  const email = process.env["KABIRO_ADMIN_EMAIL"] ?? "admin@kabiro.local";
  const password = process.env["KABIRO_ADMIN_PASSWORD"] ?? "kabiro-local-password";
  await page.goto("/");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.locator("main.kabiro-desktop")).toBeVisible();
  await expect(
    page
      .getByRole("navigation", { name: "Workspace dock" })
      .or(page.getByRole("button", { name: /^Account menu for / }))
      .first(),
  ).toBeVisible();
}

export async function deleteKabiroProject(
  projectID: string,
  ownedDatabase?: ReturnType<typeof createDatabase>,
) {
  const database = ownedDatabase ?? createDatabase(1);
  try {
    let acquiringLocks = false;
    const deleteOnce = async (transaction: DatabaseTransaction) => {
      const [scope] = await transaction<{ name: string }[]>`SELECT current_database() AS name`;
      if (!scope || !/^owned_[a-f0-9]{32}$/.test(scope.name))
        throw Error(
          "UI fixture deletion requires its explicitly owned disposable database; retained data was not changed",
        );
      // Attention and autosave use opposite membership/Ticket orders. Never wait
      // while holding a partial set of their locks; roll back before trying again.
      acquiringLocks = true;
      await transaction`SELECT user_id FROM kabiro.project_membership WHERE project_id=${projectID}
        ORDER BY user_id FOR UPDATE NOWAIT`;
      await transaction`SELECT id FROM kabiro.change WHERE project_id=${projectID}
        ORDER BY id FOR UPDATE NOWAIT`;
      await transaction`SELECT id FROM kabiro.ticket WHERE project_id=${projectID}
        ORDER BY id FOR UPDATE NOWAIT`;
      await transaction`SELECT id FROM kabiro.project WHERE id=${projectID} FOR UPDATE NOWAIT`;
      await transaction`SELECT attempt.id FROM kabiro.runtime_attempt attempt
        WHERE attempt.project_id=${projectID} FOR UPDATE NOWAIT`;
      await transaction`SELECT provision.owner_id FROM kabiro.substrate_provision provision
        JOIN kabiro.development_workspace workspace ON workspace.id=provision.owner_id
        WHERE provision.kind='workspace' AND workspace.project_id=${projectID} FOR UPDATE OF provision NOWAIT`;
      acquiringLocks = false;
      const [external] = await transaction`
        SELECT attempt.id FROM kabiro.runtime_attempt attempt
          WHERE attempt.project_id=${projectID} AND (attempt.create_attempted_at IS NOT NULL OR attempt.actor_uid IS NOT NULL)
        UNION ALL
        SELECT workspace.id FROM kabiro.development_workspace workspace
          JOIN kabiro.substrate_provision provision ON provision.owner_id=workspace.id AND provision.kind='workspace'
          WHERE workspace.project_id=${projectID}
        UNION ALL
        SELECT owner.owner_id FROM kabiro.substrate_provision owner
          WHERE owner.kind IN ('staging','publication') AND owner.project_id=${projectID}
        UNION ALL
        SELECT owner.owner_id FROM kabiro.substrate_provision owner
          JOIN kabiro.verification verification ON verification.id=owner.owner_id
          JOIN kabiro.change change ON change.id=verification.change_id
          WHERE owner.kind='verification' AND change.project_id=${projectID}
        UNION ALL
        SELECT source.workspace_id FROM kabiro.substrate_source source
          JOIN kabiro.development_workspace workspace ON workspace.id=source.workspace_id
          WHERE workspace.project_id=${projectID}
        LIMIT 1`;
      if (external)
        throw Error(
          "UI fixture has native execution or retained Source; no product history or Source was deleted",
        );
      await transaction`DELETE FROM kabiro.usage_operation WHERE project_id=${projectID}`;
      await transaction`SET LOCAL session_replication_role = 'replica'`;
      await transaction`DELETE FROM kabiro.technical_design_revision WHERE ticket_id IN (SELECT id FROM kabiro.ticket WHERE project_id=${projectID})`;
      await transaction`DELETE FROM kabiro.audit_event
        WHERE (scope_type IN ('project','learning') AND scope_id=${projectID})
           OR (kind='usage.policy_command' AND scope_type='execution_policy' AND scope_id=${projectID})
           OR (kind='projects.setup_confirmation' AND payload->>'inspectionId' IN (SELECT id::text FROM kabiro.operation WHERE kind='project.setup_inspection' AND scope_type='project' AND scope_id=${projectID}))
           OR (kind='review.feedback_command' AND payload->>'changeId' IN (SELECT id::text FROM kabiro.change WHERE project_id=${projectID}))
           OR (kind='access.change_editing_decision' AND scope_type='change' AND scope_id IN (SELECT id::text FROM kabiro.change WHERE project_id=${projectID}))
           OR (kind IN ('tickets.responsibility_event','tickets.follow_up') AND scope_type='ticket' AND scope_id IN (SELECT id::text FROM kabiro.ticket WHERE project_id=${projectID}))
           OR (scope_type='workspace' AND scope_id IN (SELECT id::text FROM kabiro.development_workspace WHERE project_id=${projectID}))`;
      await transaction`DELETE FROM kabiro.operation
        WHERE kind='workspace.terminal_op' AND scope_type='operation' AND scope_id IN (
          SELECT id::text FROM kabiro.operation
          WHERE kind='workspace.command' AND scope_type='workspace'
            AND scope_id IN (SELECT id::text FROM kabiro.development_workspace WHERE project_id=${projectID}))`;
      await transaction`DELETE FROM kabiro.project_delivery_queue WHERE project_id=${projectID}`;
      await transaction`DELETE FROM kabiro.project_staging_preview WHERE project_id=${projectID}`;
      await transaction`DELETE FROM kabiro.change_editing_request WHERE change_id IN (SELECT id FROM kabiro.change WHERE project_id=${projectID})`;
      await transaction`DELETE FROM kabiro.agent_turn_coding_pause WHERE turn_id IN (SELECT id FROM kabiro.agent_turn WHERE project_id=${projectID})`;
      await transaction`DELETE FROM kabiro.staging_promotion WHERE project_id=${projectID}`;
      await transaction`DELETE FROM kabiro.project_setup_draft WHERE result->>'projectID'=${projectID}`;
      await transaction`DELETE FROM kabiro.project_setup_readiness WHERE project_id=${projectID}`;
      await transaction`DELETE FROM kabiro.release_access_grant WHERE project_id=${projectID}`;
      await transaction`DELETE FROM kabiro.attachment_draft WHERE project_id=${projectID}`;
      await transaction`DELETE FROM kabiro.knowledge_page_alias WHERE project_id=${projectID}`;
      await transaction`DELETE FROM kabiro.operation
        WHERE (scope_type='project' AND scope_id=${projectID})
           OR (kind='forge.grant' AND payload->>'projectId'=${projectID})
           OR (kind='forge.branch' AND payload->>'projectId'=${projectID})
           OR (kind='environments.write' AND payload->>'projectID'=${projectID})
           OR (scope_type='ticket' AND scope_id IN (SELECT id::text FROM kabiro.ticket WHERE project_id=${projectID}))
           OR (scope_type='agent_turn' AND scope_id IN (SELECT id::text FROM kabiro.agent_turn WHERE project_id=${projectID}))
           OR (scope_type='change' AND scope_id IN (SELECT id::text FROM kabiro.change WHERE project_id=${projectID}))
           OR (scope_type='runtime_attempt' AND scope_id IN (SELECT id::text FROM kabiro.runtime_attempt WHERE project_id=${projectID}))
           OR (kind='runtime.browser' AND scope_type='build_browser_session' AND scope_id IN (SELECT id::text FROM kabiro.build_browser_session WHERE change_id IN (SELECT id FROM kabiro.change WHERE project_id=${projectID})))
           OR (scope_type='workspace' AND scope_id IN (SELECT id::text FROM kabiro.development_workspace WHERE project_id=${projectID}))`;
      await transaction`DELETE FROM kabiro.execution_policy WHERE scope=${projectID}`;
      await transaction`DELETE FROM kabiro.change_writer WHERE change_id IN (SELECT id FROM kabiro.change WHERE project_id=${projectID})`;
      await transaction`UPDATE kabiro.ticket_conversation SET active_coding_context_id=NULL WHERE project_id=${projectID}`;
      await transaction`DELETE FROM kabiro.conversation_context WHERE conversation_id IN
        (SELECT id FROM kabiro.ticket_conversation WHERE project_id=${projectID})`;
      await transaction`
        DELETE FROM kabiro.build_browser_session
        WHERE change_id IN (SELECT id FROM kabiro.change WHERE project_id = ${projectID})
      `;
      await transaction`
        DELETE FROM kabiro.change_agent_turn_intent
        WHERE turn_id IN (SELECT id FROM kabiro.agent_turn WHERE project_id = ${projectID})
      `;
      await transaction`DELETE FROM kabiro.candidate_review WHERE change_id IN (SELECT id FROM kabiro.change WHERE project_id=${projectID})`;
      await transaction`DELETE FROM kabiro.agent_turn WHERE project_id = ${projectID}`;
      await transaction`
        DELETE FROM kabiro.conversation_entry
        WHERE conversation_id IN (
          SELECT id FROM kabiro.ticket_conversation WHERE project_id = ${projectID}
        )
      `;
      await transaction`DELETE FROM kabiro.ticket_conversation WHERE project_id = ${projectID}`;
      await transaction`
        DELETE FROM kabiro.knowledge_revision
        WHERE page_id IN (SELECT id FROM kabiro.knowledge_page WHERE project_id = ${projectID})
      `;
      await transaction`DELETE FROM kabiro.knowledge_page WHERE project_id = ${projectID}`;
      await transaction`
        DELETE FROM kabiro.delivery_approval
        WHERE change_id IN (SELECT id FROM kabiro.change WHERE project_id = ${projectID})
      `;
      await transaction`
        DELETE FROM kabiro.change_agent_session
        WHERE change_id IN (SELECT id FROM kabiro.change WHERE project_id = ${projectID})
      `;
      await transaction`
        DELETE FROM kabiro.change_commit_operation
        WHERE change_id IN (SELECT id FROM kabiro.change WHERE project_id = ${projectID})
      `;
      await transaction`
        DELETE FROM kabiro.verification
        WHERE change_id IN (SELECT id FROM kabiro.change WHERE project_id = ${projectID})
      `;
      await transaction`DELETE FROM kabiro.runtime_compute_wait WHERE attempt_id IN (SELECT id FROM kabiro.runtime_attempt WHERE project_id = ${projectID})`;
      await transaction`DELETE FROM kabiro.runtime_environment_intent WHERE attempt_id IN (SELECT id FROM kabiro.runtime_attempt WHERE project_id = ${projectID})`;
      await transaction`DELETE FROM kabiro.runtime_staging_configuration WHERE attempt_id IN (SELECT id FROM kabiro.runtime_attempt WHERE project_id = ${projectID})`;
      await transaction`DELETE FROM kabiro.runtime_attempt WHERE project_id = ${projectID}`;
      await transaction`DELETE FROM kabiro.substrate_provision WHERE kind='workspace' AND owner_id IN (SELECT id FROM kabiro.development_workspace WHERE project_id = ${projectID})`;
      await transaction`DELETE FROM kabiro.development_workspace WHERE project_id = ${projectID}`;
      await transaction`DELETE FROM kabiro.review_message WHERE feedback_id IN (SELECT id FROM kabiro.review_feedback WHERE change_id IN (SELECT id FROM kabiro.change WHERE project_id = ${projectID}))`;
      await transaction`DELETE FROM kabiro.change WHERE project_id = ${projectID}`;
      await transaction`
        DELETE FROM kabiro.requirement_approval
        WHERE ticket_id IN (SELECT id FROM kabiro.ticket WHERE project_id = ${projectID})
      `;
      await transaction`DELETE FROM kabiro.ticket_document_revision WHERE ticket_id IN (SELECT id FROM kabiro.ticket WHERE project_id = ${projectID})`;
      await transaction`
        DELETE FROM kabiro.requirement_revision
        WHERE ticket_id IN (SELECT id FROM kabiro.ticket WHERE project_id = ${projectID})
      `;
      await transaction`DELETE FROM kabiro.ticket_follower WHERE ticket_id IN (SELECT id FROM kabiro.ticket WHERE project_id = ${projectID})`;
      await transaction`DELETE FROM kabiro.ticket_dependency WHERE project_id = ${projectID}`;
      await transaction`DELETE FROM kabiro.ticket WHERE project_id = ${projectID}`;
      await transaction`DELETE FROM kabiro.epic WHERE project_id = ${projectID}`;
      await transaction`DELETE FROM kabiro.model_settings WHERE project_id = ${projectID}`;
      await transaction`DELETE FROM kabiro.project_membership WHERE project_id = ${projectID}`;
      await transaction`DELETE FROM kabiro.project WHERE id = ${projectID}`;
    };
    await eventually(
      async () => {
        acquiringLocks = false;
        try {
          await database.client.begin(deleteOnce);
          return true;
        } catch (cause) {
          if (acquiringLocks && cause instanceof Error && "code" in cause && cause.code === "55P03")
            return false;
          throw cause;
        }
      },
      Boolean,
      "Owned Project cleanup is still blocked by in-flight reads or writes",
    );
  } finally {
    if (!ownedDatabase) await database.client.end({ timeout: 3 });
  }
}
