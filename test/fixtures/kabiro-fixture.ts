import { expect, type Page } from "@playwright/test";
import { createDatabase } from "#db/client";

export async function signIn(page: Page) {
  await page.goto("/", { waitUntil: "networkidle" });
  await page.getByLabel("Email").fill(process.env["KABIRO_ADMIN_EMAIL"] ?? "admin@kabiro.local");
  await page
    .getByLabel("Password")
    .fill(process.env["KABIRO_ADMIN_PASSWORD"] ?? "kabiro-local-password");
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
    await database.client.begin(async (tx) => {
      const [scope] = await tx<{ name: string }[]>`SELECT current_database() AS name`;
      if (!scope || !/^owned_[a-f0-9]{32}$/.test(scope.name))
        throw Error("UI fixture deletion requires its explicitly owned disposable database");
      const [external] =
        await tx`SELECT id FROM kabiro.workspace WHERE project_id = ${projectID} AND (actor_uid IS NOT NULL OR spec IS NOT NULL) AND COALESCE(spec->>'connectorURL', '') <> 'https://owned-kabiro.test/internal/runtime-ready' LIMIT 1`;
      if (external) throw Error("UI fixture has native execution or retained Source");
      // Break non-cascading FKs; remaining project children cascade via ON DELETE CASCADE.
      for (const table of ["review_feedback", "review_media", "verification"] as const)
        await tx`DELETE FROM kabiro.${tx(table)} WHERE ticket_id IN (SELECT id FROM kabiro.ticket WHERE project_id = ${projectID})`;
      for (const table of ["workspace", "ticket", "library_item"] as const)
        await tx`DELETE FROM kabiro.${tx(table)} WHERE project_id = ${projectID}`;
      await tx`DELETE FROM kabiro.project WHERE id = ${projectID}`;
    });
  } finally {
    if (!ownedDatabase) await database.client.end({ timeout: 3 });
  }
}
