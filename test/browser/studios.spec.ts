import { expect, type Page } from "@playwright/test";
import { z } from "zod";
import { serverCall } from "../../apps/kabiro/src/platform/server-functions/result";
import { test } from "../fixtures/browser-test";
import { browserFunction } from "../fixtures/server-functions";
import { buildOtlpTracesPayload, createBrowserSession, signInAs } from "./support/browser-seed";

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

test.afterEach(async () => {
  await session?.dispose();
});

test("Signals OTel setup ingests OTLP traces into 3-tab System Studio with Releases versions", async ({
  page,
}) => {
  const { projectId: projectID } = await session.addProject({
    name: "OTel Topology Project",
    slugPrefix: "otel-topo",
    membership: { role: "developer", manageProject: true },
  });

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
  await page.locator('form.input-editor button[type="submit"]').click();

  const urlInput = page.locator("section.input-setup-result input[readonly]");
  await expect(urlInput).toBeVisible();
  await expect(page.getByText("OpenTelemetry environment variable")).toBeVisible();
  await postOtlpTraces(page, await urlInput.inputValue());

  await page.getByRole("button", { name: "Back to overview" }).click();
  await expect(page.getByText(/Last received/i)).toBeVisible();

  // 2. Topology renders observed service & datastore nodes + node inspector + real handoffs
  await page.goto(`/projects/${projectID}/system`, { waitUntil: "domcontentloaded" });
  await expect(page.getByRole("heading", { name: "System topology" })).toBeVisible();
  const serviceNode = page.locator('[data-system-node="service:support-api"]');
  await expect(serviceNode).toBeVisible();
  await expect(page.locator('[data-system-node="datastore:postgres"]')).toBeVisible();
  await serviceNode.click();
  await expect(page.getByRole("button", { name: "Edit with Coding Agent" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Draft Ticket" })).toBeVisible();

  // 3. Releases tab shows OTLP observed live versions without cloud credentials
  const navAfterReload = page.getByRole("navigation", { name: "System studio navigation" });
  await navAfterReload.getByRole("button", { name: "Releases", exact: true }).click();
  await expect(page.getByText("Observed versions via OTLP")).toBeVisible();
  await expect(page.getByText("support-api").locator("visible=true")).toBeVisible();

  // 4. Draft Ticket handoff opens a properly titled ticket draft (not Wiki-mangled)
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
  const created = z
    .object({ id: z.uuid() })
    .parse(
      await serverCall(
        browserFunction(page, "createAccount", [
          { name: "Product Contributor", email: contributorEmail, password: contributorPassword },
        ]),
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
      contributorPage.getByRole("button", { name: "System", exact: true }),
    ).toBeDisabled();
  } finally {
    await contributorContext.close();
  }
});
