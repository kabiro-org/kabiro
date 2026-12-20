import { expect, type Page } from "@playwright/test";
import { createDatabase } from "#db/client";

export async function signIn(page: Page) {
  const email = process.env["KABIRO_ADMIN_EMAIL"] ?? "admin@kabiro.local";
  const password = process.env["KABIRO_ADMIN_PASSWORD"] ?? "kabiro-local-password";
  await page.goto("/", { waitUntil: "networkidle" });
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

const CHANGE_CHILD_TABLES = ["review_feedback", "review_media", "candidate_review"] as const;
const PROJECT_CHILD_TABLES = [
  "monitoring_incident",
  "monitoring_hook",
  "ticket_conversation",
  "ticket",
  "knowledge_page",
] as const;

export async function deleteKabiroProject(
  projectID: string,
  ownedDatabase?: ReturnType<typeof createDatabase>,
) {
  const database = ownedDatabase ?? createDatabase(1);
  try {
    await database.client.begin(async (tx) => {
      const [scope] = await tx<{ name: string }[]>`SELECT current_database() AS name`;
      if (!scope || !/^owned_[a-f0-9]{32}$/.test(scope.name))
        throw Error(
          "UI fixture deletion requires its explicitly owned disposable database; retained data was not changed",
        );
      const [external] = await tx`
        SELECT id FROM kabiro.runtime_attempt
        WHERE project_id = ${projectID}
          AND (actor_uid IS NOT NULL OR spec IS NOT NULL)
          AND COALESCE(spec->>'connectorURL', '') <> 'wss://owned-kabiro.test/internal/runtime-connect'
        LIMIT 1`;
      if (external)
        throw Error(
          "UI fixture has native execution or retained Source; no product history or Source was deleted",
        );
      for (const table of CHANGE_CHILD_TABLES)
        await tx`DELETE FROM kabiro.${tx(table)} WHERE change_id IN (SELECT id FROM kabiro.change WHERE project_id = ${projectID})`;
      await tx`DELETE FROM kabiro.browser_session WHERE project_id = ${projectID}`;
      await tx`UPDATE kabiro.agent_turn SET coding_runtime_attempt_id = NULL WHERE project_id = ${projectID}`;
      await tx`UPDATE kabiro.change SET runtime_attempt_id = NULL, session_runtime_attempt_id = NULL, session_active_turn_id = NULL WHERE project_id = ${projectID}`;
      await tx`UPDATE kabiro.verification SET runtime_attempt_id = NULL WHERE change_id IN (SELECT id FROM kabiro.change WHERE project_id = ${projectID})`;
      await tx`UPDATE kabiro.conversation_entry SET in_reply_to_entry_id = NULL, requirement_revision_id = NULL WHERE conversation_id IN (SELECT id FROM kabiro.ticket_conversation WHERE project_id = ${projectID})`;
      await tx`UPDATE kabiro.ticket SET approved_requirement_revision_id = NULL, approved_technical_design_revision_id = NULL, requirement_approved_by = NULL, requirement_approved_at = NULL WHERE project_id = ${projectID}`;
      await tx`DELETE FROM kabiro.runtime_attempt WHERE project_id = ${projectID}`;
      await tx`DELETE FROM kabiro.verification WHERE change_id IN (SELECT id FROM kabiro.change WHERE project_id = ${projectID})`;
      await tx`DELETE FROM kabiro.development_workspace WHERE project_id = ${projectID}`;
      await tx`DELETE FROM kabiro.agent_turn WHERE project_id = ${projectID}`;
      await tx`DELETE FROM kabiro.change WHERE project_id = ${projectID}`;
      await tx`DELETE FROM kabiro.ticket_revision WHERE ticket_id IN (SELECT id FROM kabiro.ticket WHERE project_id = ${projectID})`;
      for (const table of PROJECT_CHILD_TABLES)
        await tx`DELETE FROM kabiro.${tx(table)} WHERE project_id = ${projectID}`;
      await tx`DELETE FROM kabiro.project WHERE id = ${projectID}`;
    });
  } finally {
    if (!ownedDatabase) await database.client.end({ timeout: 3 });
  }
}
