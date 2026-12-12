import { expect } from "@playwright/test";
import { z } from "zod";
import { createDatabase } from "#db/client";
import { serverCall } from "../../apps/kabiro/src/platform/server-functions/result";
import { buildOtlpTracesPayload, insertStudioProject } from "../fixtures/agents-studio-fixtures";
import { test } from "../fixtures/browser-test";
import { browserBootstrap, browserFunction } from "../fixtures/server-functions";
import { deleteKabiroProject, signIn } from "../support/kabiro-fixture";

test.use({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
test.setTimeout(120_000);

let database: ReturnType<typeof createDatabase>;
let userID = "";
const projects: string[] = [];
const createdUserIDs: string[] = [];

async function addProject(
  name: string,
  slug: string,
  membership?: { role: "developer" | "product-contributor"; manageProject: boolean },
) {
  return insertStudioProject(database, userID, name, slug, projects, membership);
}

test.beforeEach(async ({ page }) => {
  await signIn(page);
  userID = (await browserBootstrap(page)).session.user.id;
  database = createDatabase(1);
});

test.afterEach(async () => {
  for (const projectID of projects.splice(0)) {
    await deleteKabiroProject(projectID, database);
  }
  for (const accountID of createdUserIDs.splice(0)) {
    await database.client`DELETE FROM auth."session" WHERE user_id = ${accountID}`;
    await database.client`DELETE FROM auth."account" WHERE user_id = ${accountID}`;
    await database.client`DELETE FROM auth."user" WHERE id = ${accountID}`;
  }
  await database?.client.end();
});

test("Signals OTel setup ingests OTLP traces into 3-tab System Studio with Releases versions and GitOps handoff", async ({
  page,
}) => {
  const projectID = await addProject("OTel Topology Project", "otel-topo", {
    role: "developer",
    manageProject: true,
  });

  await database.client`INSERT INTO kabiro.project_agent(id,project_id,slug,name,description,instructions,created_by)
    VALUES(${crypto.randomUUID()},${projectID},'customer-support-agent','Customer Support Agent','Handles support tickets','Help customers.',${userID})`;

  // 1. Open System Studio (3 tabs: Topology, Releases, Signals) -> Signals -> create OTel endpoint
  await page.goto(`/projects/${projectID}/system`, { waitUntil: "domcontentloaded" });
  await expect(
    page.getByRole("button", { name: /OTel Topology Project, open project menu/i }),
  ).toBeVisible();
  const systemNav = page.getByRole("navigation", { name: "System studio navigation" });
  await expect(systemNav.getByRole("button", { name: "Targets", exact: true })).toHaveCount(0);
  await systemNav.getByRole("button", { name: "Signals", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Inputs & publishing" })).toBeVisible();
  await page.getByRole("button", { name: "Add endpoint" }).click();
  await page.locator("form.input-editor input[required]").fill("Prod OTel");
  await page.locator('section[aria-label="OpenTelemetry traces"] [role="checkbox"]').click();
  await page.locator('form.input-editor button[type="submit"]').click();

  const urlInput = page.locator("section.input-setup-result input[readonly]");
  await expect(urlInput).toBeVisible();
  await expect(page.getByText("OpenTelemetry environment variable")).toBeVisible();
  const otlpBaseUrl = await urlInput.inputValue();

  // 2. Post real OTLP/HTTP JSON traces and confirm hook overview updates
  const otlpRes = await page.request.post(`${otlpBaseUrl}/v1/traces`, {
    headers: { "content-type": "application/json" },
    data: buildOtlpTracesPayload(),
  });
  expect(otlpRes.status()).toBe(200);

  await page.getByRole("button", { name: "Back to overview" }).click();
  await expect(page.getByText(/Last received/i)).toBeVisible();
  await expect(page.getByText(/2 production agent traces recorded/i)).toBeVisible();

  // 3. Topology renders observed service & agent nodes + node inspector
  await page.goto(`/projects/${projectID}/system`, { waitUntil: "domcontentloaded" });
  await expect(page.getByRole("heading", { name: "System topology" })).toBeVisible();
  await expect(page.locator('[data-system-node="service:support-api"]')).toBeVisible();
  const agentNode = page.locator('[data-system-node="agent:customer-support-agent"]');
  await expect(agentNode).toBeVisible();
  await expect(agentNode).toContainText("prompt-v2");
  await agentNode.click();
  await expect(page.getByRole("button", { name: "Open in Agents Studio" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Inspect or change with AI" })).toBeVisible();

  // 4. Releases tab shows OTLP observed live versions without cloud credentials
  const navAfterReload = page.getByRole("navigation", { name: "System studio navigation" });
  await navAfterReload.getByRole("button", { name: "Releases", exact: true }).click();
  await expect(page.getByText("Observed versions via OTLP")).toBeVisible();
  await expect(page.getByText("support-api")).toBeVisible();

  // 5. Add component & GitOps IaC handoff open side-by-side Orchestrator with Focus Chip
  await navAfterReload.getByRole("button", { name: "Topology", exact: true }).click();
  await page.getByRole("button", { name: "Add component" }).click();
  await page.getByRole("menuitem", { name: /PostgreSQL Database/i }).click();
  await expect(page.locator("[data-studio-focus]")).toBeVisible();
  await agentNode.click();
  await expect(page.locator('[data-studio-focus="agent:customer-support-agent"]')).toBeVisible();
});

test("Contributor role is fenced from System dock access", async ({ page, browser }) => {
  const projectID = await addProject("Role Fence Project", "role-fence", {
    role: "developer",
    manageProject: true,
  });

  const contributorEmail = `contributor-${crypto.randomUUID().slice(0, 8)}@system-fence.test`;
  const contributorPassword = "contributor-fence-password-123";
  const created = z
    .object({ id: z.uuid() })
    .parse(
      await serverCall(
        browserFunction(page, "createAccount", [
          { name: "Product Contributor", email: contributorEmail, password: contributorPassword },
        ]),
      ),
    );
  createdUserIDs.push(created.id);
  await database.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,manage_project,updated_by)
    VALUES(${projectID},${created.id},'product-contributor',false,${userID})`;

  const contributorContext = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    reducedMotion: "reduce",
  });
  try {
    const contributorPage = await contributorContext.newPage();
    await contributorPage.goto("/");
    await contributorPage.getByLabel("Email").fill(contributorEmail);
    await contributorPage.getByLabel("Password").fill(contributorPassword);
    await contributorPage.getByRole("button", { name: "Sign in" }).click();
    await expect(contributorPage.locator("main.kabiro-desktop")).toBeVisible();

    await contributorPage.goto(`/projects/${projectID}`, { waitUntil: "domcontentloaded" });
    await expect(
      contributorPage.getByRole("button", { name: "Agents", exact: true }),
    ).toBeEnabled();
    await expect(
      contributorPage.getByRole("button", { name: "System", exact: true }),
    ).toBeDisabled();
  } finally {
    await contributorContext.close();
  }
});
