import { readFile } from "node:fs/promises";
import { expect, type Page } from "@playwright/test";
import { z } from "zod";
import { chooseSettingsPage, test } from "../fixtures/browser-test";
import { browserRpc, unwrapRpc } from "../fixtures/rpc";
import {
  buildOtlpTracesPayload,
  createBrowserSession,
  openSettingsFromDock,
  selectProjectFromMenu,
  signInAs,
} from "./support/browser-seed";
import { installDevExExternalStubs, seedReleaseCandidate } from "./support/studios";

test.use({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
test.setTimeout(120_000);

let session: Awaited<ReturnType<typeof createBrowserSession>>;

async function postOtlpTraces(page: Page, otlpBaseUrl: string) {
  const response = await page.request.post(`${otlpBaseUrl}/v1/traces`, {
    headers: { "content-type": "application/json" },
    data: buildOtlpTracesPayload(),
  });
  expect(response.status()).toBe(200);
}

test.beforeEach(async ({ page }) => {
  session = await createBrowserSession(page, {
    projectDefaults: {
      repositoryUrl: "https://example.invalid/system.git",
      desktopBackgroundKey: "the-harvesters",
    },
  });
});

test.afterEach(async ({ page }) => {
  await session?.dispose(page);
});

test("Signals endpoint ingests OTLP traces and Monitoring webhooks into 3-tab System Studio with Releases versions", async ({
  page,
}) => {
  const { projectId: projectID } = await session.addProject({
    name: "OTel Topology Project",
    slugPrefix: "otel-topo",
    membership: { role: "developer", manageProject: true },
  });

  // 1. Open System Studio (3 tabs: Topology, Releases, Signals) -> Signals -> create endpoint
  await page.goto(`/projects/${projectID}/system`, { waitUntil: "domcontentloaded" });
  await expect(
    page.getByRole("button", { name: /OTel Topology Project, open project menu/i }),
  ).toBeVisible();
  const systemNav = page
    .locator(".desktop-pane-header-center")
    .getByRole("navigation", { name: "System studio navigation" });
  await expect(systemNav.getByRole("button", { name: "Targets", exact: true })).toHaveCount(0);
  await systemNav.getByRole("button", { name: "Signals", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Signals & monitoring" })).toBeVisible();
  await page.getByRole("button", { name: "Add endpoint" }).click();
  await page.locator("form.input-editor input[required]").fill("Prod OTel");
  await page.locator('form.input-editor button[type="submit"]').click();

  const urlInput = page.locator("section.input-setup-result input[readonly]");
  await expect(urlInput).toBeVisible();
  await expect(
    page.locator("section.input-setup-result").getByRole("button", { name: "Copy export" }),
  ).toBeVisible();
  const endpointUrl = await urlInput.inputValue();

  // Ingest OTLP traces AND a Monitoring webhook alert against the live endpoint.
  await postOtlpTraces(page, endpointUrl);
  const webhookResponse = await page.request.post(endpointUrl, {
    headers: { "content-type": "application/json" },
    data: {
      title: "High checkout 5xx spike",
      severity: "critical",
      service: "support-api",
      summary: "Checkout error rate exceeded 5% over 5 minutes.",
    },
  });
  expect(webhookResponse.status()).toBe(202);

  await page
    .locator("section.input-setup-result")
    .getByRole("button", { name: "Done", exact: true })
    .click();
  await expect(page.getByText(/Last received/i)).toBeVisible();

  // 2. Topology renders observed service & datastore nodes + node inspector + real handoffs
  await page.goto(`/projects/${projectID}/system`, { waitUntil: "domcontentloaded" });
  await expect(page.getByRole("heading", { name: "System topology" })).toBeVisible();
  const serviceNode = page.locator('[data-system-node="service:support-api"]');
  await expect(serviceNode).toBeVisible();
  await expect(page.locator('[data-system-node="datastore:postgres"]')).toBeVisible();
  await serviceNode.click();
  await expect(page.getByRole("button", { name: "Discuss with Kabiro" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Draft Ticket" })).toBeVisible();
  // Draft-First handoff: docks Companion + attaches service Context Chip + focuses composer without sending unsolicited inference
  await page.getByRole("button", { name: "Discuss with Kabiro" }).click();
  await expect(page.locator(".stage-pane-chat")).toBeVisible();
  await expect(page.locator('.stage-pane-chat [data-context-kind="service"]')).toContainText(
    "support-api",
  );
  await expect(page.locator('.stage-pane-chat textarea[name="message"]')).toBeFocused();
  await expect(page.locator(".stage-pane-chat .agent-message")).toHaveCount(0);
  await page.keyboard.press("ControlOrMeta+j");

  // 3. Releases tab shows OTLP observed live versions without cloud credentials
  const navAfterReload = page.getByRole("navigation", { name: "System studio navigation" });
  await navAfterReload.getByRole("button", { name: "Releases", exact: true }).click();
  await expect(page.getByText("Observed versions via OTLP")).toBeVisible();
  await expect(page.getByText("support-api").locator("visible=true")).toBeVisible();

  // 4. Draft Ticket handoff opens a properly titled ticket draft
  await navAfterReload.getByRole("button", { name: "Topology", exact: true }).click();
  await expect(serviceNode).toBeVisible();
  await serviceNode.click();
  await page.getByRole("button", { name: "Draft Ticket" }).click();
  await expect(page.locator(".ticket-draft-title")).toHaveValue("System update: support-api");
});

test("Contributor role is fenced from System dock access", async ({ page, browser }) => {
  const { projectId: projectID } = await session.addProject({
    name: "Role Fence Project",
    slugPrefix: "role-fence",
    membership: { role: "developer", manageProject: true },
  });

  const contributorEmail = `contributor-${crypto.randomUUID().slice(0, 8)}@system-fence.test`;
  const contributorPassword = "contributor-fence-password-123";
  const created = z.object({ id: z.uuid() }).parse(
    await unwrapRpc(
      browserRpc(page, "createAccount", {
        name: "Product Contributor",
        email: contributorEmail,
        password: contributorPassword,
      }),
    ),
  );
  session.trackUser(created.id);
  await session.addMember(projectID, created.id, "product-contributor", false);

  const contributorContext = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    reducedMotion: "reduce",
  });
  try {
    const contributorPage = await contributorContext.newPage();
    await signInAs(contributorPage, {
      email: contributorEmail,
      password: contributorPassword,
      waitFor: "desktop",
    });

    await contributorPage.goto(`/projects/${projectID}`, { waitUntil: "domcontentloaded" });
    await expect(
      contributorPage.getByRole("button", { name: "Home", exact: true }).first(),
    ).toBeVisible();
    await expect(contributorPage.getByRole("button", { name: "System", exact: true })).toHaveCount(
      0,
    );
    await expect(contributorPage.getByRole("button", { name: "IDE", exact: true })).toHaveCount(0);
  } finally {
    await contributorContext.close();
  }
});

test("Environments, Usage compute tiers, and Releases settings use inline controls without blocking modal popups", async ({
  page,
}) => {
  const projectName = "Inline DevEx Proof";
  const [starter] = await session.database.client<Array<{ repository_url: string }>>`
    SELECT repository_url FROM kabiro.project WHERE slug = 'kabiro-starter' LIMIT 1`;
  const repositoryUrl =
    process.env["KABIRO_BROWSER_FORGE_REPO_URL"] ??
    starter?.repository_url ??
    "https://example.invalid/system.git";
  const { projectId: projectID, projectSlug } = await session.addProject({
    name: projectName,
    slugPrefix: "inline-devex",
    repositoryUrl,
    membership: { role: "developer", manageProject: true },
  });
  const candidateSHA = await seedReleaseCandidate(
    session.database,
    projectID,
    session.userID,
    repositoryUrl,
  );
  const { envWrites, releaseWrites } = await installDevExExternalStubs(page, projectID);

  await selectProjectFromMenu(page, projectSlug);
  await expect(page.getByRole("region", { name: "Ticket board" })).toBeVisible();
  await openSettingsFromDock(page);

  // 1. Environments settings: inline quick-add & inline row editing
  await chooseSettingsPage(page, "Environments", `Project · ${projectName}`);
  const envSection = page.getByRole("region", { name: "Project environment" });
  await expect(envSection).toBeVisible();

  await envSection.getByPlaceholder("API_KEY (or paste .env)").fill("STRIPE_KEY");
  await envSection.getByPlaceholder("Value").fill("sk_test_inline_123");
  await envSection.getByRole("button", { name: "Add", exact: true }).click();
  await expect(envSection.getByRole("article", { name: "STRIPE_KEY" })).toBeVisible();
  await expect(page.locator('[role="dialog"]')).toHaveCount(0);

  await envSection.getByRole("button", { name: "STRIPE_KEY", exact: true }).click();
  const inlineEditor = envSection.getByRole("group", { name: "Edit variable" });
  await expect(inlineEditor).toBeVisible();
  await expect(page.locator('[role="dialog"]')).toHaveCount(0);
  await inlineEditor.getByLabel("Verification").click();
  await inlineEditor.getByRole("button", { name: "Done editing", exact: true }).click();
  await expect(envSection.getByRole("article", { name: "STRIPE_KEY" })).toContainText(
    "Runtime · Verification",
  );

  await envSection.getByRole("button", { name: "Save environment", exact: true }).click();
  await expect(
    envSection.getByText("Saved. Restart running workspaces to apply runtime variable changes."),
  ).toBeVisible();
  expect(envWrites).toHaveLength(1);
  expect(envWrites[0]?.variables.map((item) => item.name).sort()).toEqual(["STRIPE_KEY"]);

  // 2. Limits & policies settings: Project Compute Tier selector, sandbox limits & delivery policy
  await chooseSettingsPage(page, "Limits & policies", "AI & Agents");
  const limitsSection = page.getByRole("region", { name: "Limits & policies" });
  await expect(limitsSection).toBeVisible();

  const tierGroup = limitsSection.getByRole("group", { name: "Workspace size" });
  await expect(tierGroup.getByRole("button", { name: /Lean/ })).toBeVisible();
  await expect(tierGroup.getByRole("button", { name: /Standard/ })).toBeVisible();
  await expect(tierGroup.getByRole("button", { name: /Performance/ })).toBeVisible();
  await tierGroup.getByRole("button", { name: /Performance/ }).click();
  await expect(tierGroup.getByRole("button", { name: /Performance/ })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await limitsSection.getByRole("combobox", { name: "Concurrent workspaces" }).click();
  await page.getByRole("option", { name: "5", exact: true }).click();
  await limitsSection
    .getByRole("group", { name: "Delivery policy" })
    .getByRole("button", { name: /Four-eyes/ })
    .click();
  await expect(page.locator('[role="dialog"]')).toHaveCount(0);

  await limitsSection.getByRole("button", { name: "Save changes", exact: true }).first().click();
  await expect(limitsSection.getByText("Saved. Existing work is retained.")).toBeVisible();
  const [savedProject] = await session.database.client<
    Array<{
      execution_policy: {
        policy: { computeTier: string; sandboxes: number; deliveryPolicy: string };
      } | null;
    }>
  >`SELECT execution_policy FROM kabiro.project WHERE id = ${projectID}`;
  expect(savedProject?.execution_policy?.policy).toMatchObject({
    computeTier: "large",
    sandboxes: 5,
    deliveryPolicy: "four-eyes",
  });

  // 2b. Usage page stays separated from Limits & policies and shows calm CTO metrics
  await chooseSettingsPage(page, "Usage", "AI & Agents");
  const usageSection = page.getByRole("region", { name: "Usage" });
  await expect(usageSection).toBeVisible();
  await expect(usageSection.getByText("Est. spend", { exact: true })).toBeVisible();
  await expect(usageSection.getByText("Cost / delivered ticket", { exact: true })).toBeVisible();
  await expect(usageSection.getByText("First-pass rate", { exact: true })).toBeVisible();

  // 2c. Project Model Connection Allowlist (ADR-0006): toggle off a connection & persist fail-closed allowlist
  const [euConnID, usConnID] = [crypto.randomUUID(), crypto.randomUUID()];
  const sql = session.database.client;
  await sql`
    INSERT INTO kabiro.model_connection (id, provider, endpoint, label, secret_key, discovered_models, updated_by)
    VALUES
      (${euConnID}, 'openai', 'https://eu.azure.invalid/v1', 'EU Azure', ${`allowlist-eu-${euConnID.slice(0, 8)}`}, '["gpt-5"]'::jsonb, ${session.userID}),
      (${usConnID}, 'openai', 'https://us.cloud.invalid/v1', 'US Cloud', ${`allowlist-us-${usConnID.slice(0, 8)}`}, '["gpt-5"]'::jsonb, ${session.userID})`;
  try {
    await chooseSettingsPage(page, "Models", "AI & Agents");
    const modelsWorkspace = page
      .getByRole("region", { name: "Settings", exact: true })
      .and(page.locator(".settings-workspace"));
    await expect(
      modelsWorkspace.getByText("Allowed model connections", { exact: true }),
    ).toBeVisible();
    await modelsWorkspace.locator(`#allow-conn-${usConnID}`).click();
    await modelsWorkspace.getByRole("button", { name: "Save models", exact: true }).click();
    await expect(modelsWorkspace.getByText("Model settings saved.")).toBeVisible();
    const [savedPref] = await sql<
      Array<{ settings: { allowedConnectionIds?: string[] | null } }>
    >`SELECT settings FROM kabiro.model_preference WHERE scope_type = 'project' AND project_id = ${projectID} LIMIT 1`;
    expect(savedPref?.settings.allowedConnectionIds).toContain(euConnID);
    expect(savedPref?.settings.allowedConnectionIds).not.toContain(usConnID);
  } finally {
    await sql`DELETE FROM kabiro.model_preference WHERE scope_type = 'project' AND project_id = ${projectID}`;
    await sql`DELETE FROM kabiro.model_connection WHERE id IN (${euConnID}, ${usConnID})`;
  }

  // 3. Releases settings inside System Studio: inline publish form, inline confirmation & Provenance (.json) export
  await page.goto(`/projects/${projectID}/system`, { waitUntil: "domcontentloaded" });
  await page
    .getByRole("navigation", { name: "System studio navigation" })
    .getByRole("button", { name: /Releases/ })
    .click();

  const releaseSection = page.getByRole("region", { name: "Project releases" });
  await expect(releaseSection).toBeVisible();

  await releaseSection
    .locator("li", { hasText: "1.0.0" })
    .getByRole("button", { name: "Details", exact: true })
    .click();
  const downloadPromise = page.waitForEvent("download");
  await releaseSection.getByRole("button", { name: "Export provenance (.json)" }).click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toBe("release-provenance-1.0.0.json");
  const downloadPath = await download.path();
  expect(downloadPath).toBeTruthy();
  if (downloadPath) {
    const bundle = JSON.parse(await readFile(downloadPath, "utf8")) as {
      schemaVersion?: string;
      release?: { version?: string };
    };
    expect(bundle.schemaVersion).toBe("kabiro.provenance-bundle/v1");
    expect(bundle.release?.version).toBe("1.0.0");
  }

  await releaseSection.getByRole("button", { name: "Publish release", exact: true }).click();
  await expect(page.locator('[role="dialog"]')).toHaveCount(0);

  await releaseSection.getByRole("button", { name: "Minor 1.1.0", exact: true }).click();
  await expect(releaseSection.getByLabel("Version", { exact: true })).toHaveValue("1.1.0");
  await releaseSection.getByLabel(/Release notes/).fill("Inline release controls proof.");
  await releaseSection.getByRole("button", { name: "Review publication", exact: true }).click();

  await expect(page.getByText("Publish 1.1.0?")).toBeVisible();
  await page.getByRole("button", { name: "Publish version 1.1.0", exact: true }).click();

  await expect(releaseSection.getByText(/Publication requested\./)).toBeVisible();
  expect(releaseWrites).toEqual([
    {
      version: "1.1.0",
      commitSHA: candidateSHA,
      notes: "Inline release controls proof.",
    },
  ]);
});
