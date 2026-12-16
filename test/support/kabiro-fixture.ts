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
      acquiringLocks = false;
      const [external] = await transaction`
        SELECT attempt.id FROM kabiro.runtime_attempt attempt
          WHERE attempt.project_id=${projectID}
            AND (attempt.actor_uid IS NOT NULL
              OR attempt.provision_intent IS NOT NULL)
        LIMIT 1`;
      if (external)
        throw Error(
          "UI fixture has native execution or retained Source; no product history or Source was deleted",
        );
      // Delete non-cascading (ON DELETE NO ACTION / RESTRICT) children and break cycles;
      // usage_operation, agent_turn, conversation_entry, ticket_dependency, epic,
      // model_settings, project_membership, project_agent*, and learning_* cascade from project.
      await transaction`DELETE FROM kabiro.review_feedback WHERE change_id IN (SELECT id FROM kabiro.change WHERE project_id = ${projectID})`;
      await transaction`DELETE FROM kabiro.review_media WHERE change_id IN (SELECT id FROM kabiro.change WHERE project_id = ${projectID})`;
      await transaction`DELETE FROM kabiro.candidate_review WHERE change_id IN (SELECT id FROM kabiro.change WHERE project_id = ${projectID})`;
      await transaction`DELETE FROM kabiro.browser_session WHERE project_id = ${projectID}`;
      await transaction`UPDATE kabiro.agent_turn SET coding_runtime_attempt_id = NULL WHERE project_id = ${projectID}`;
      await transaction`UPDATE kabiro.change SET runtime_attempt_id = NULL, session_runtime_attempt_id = NULL, session_active_turn_id = NULL WHERE project_id = ${projectID}`;
      await transaction`UPDATE kabiro.verification SET runtime_attempt_id = NULL WHERE change_id IN (SELECT id FROM kabiro.change WHERE project_id = ${projectID})`;
      await transaction`DELETE FROM kabiro.runtime_attempt WHERE project_id = ${projectID}`;
      await transaction`DELETE FROM kabiro.verification WHERE change_id IN (SELECT id FROM kabiro.change WHERE project_id = ${projectID})`;
      await transaction`DELETE FROM kabiro.development_workspace WHERE project_id = ${projectID}`;
      await transaction`DELETE FROM kabiro.change WHERE project_id = ${projectID}`;
      await transaction`
        UPDATE kabiro.conversation_entry
        SET in_reply_to_entry_id = NULL, requirement_revision_id = NULL
        WHERE conversation_id IN (
          SELECT id FROM kabiro.ticket_conversation WHERE project_id = ${projectID}
        )
      `;
      await transaction`
        UPDATE kabiro.ticket
        SET approved_requirement_revision_id = NULL,
            approved_technical_design_revision_id = NULL,
            requirement_approved_by = NULL,
            requirement_approved_at = NULL
        WHERE project_id = ${projectID}
      `;
      await transaction`DELETE FROM kabiro.monitoring_incident WHERE project_id = ${projectID}`;
      await transaction`DELETE FROM kabiro.monitoring_hook WHERE project_id = ${projectID}`;
      await transaction`DELETE FROM kabiro.ticket_revision WHERE ticket_id IN (SELECT id FROM kabiro.ticket WHERE project_id = ${projectID})`;
      await transaction`DELETE FROM kabiro.ticket_conversation WHERE project_id = ${projectID}`;
      await transaction`DELETE FROM kabiro.ticket WHERE project_id = ${projectID}`;
      await transaction`DELETE FROM kabiro.knowledge_page WHERE project_id = ${projectID}`;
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
