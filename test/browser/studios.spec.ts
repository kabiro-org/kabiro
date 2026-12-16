import { expect, type Page } from "@playwright/test";
import { z } from "zod";
import { serverCall } from "../../apps/kabiro/src/platform/server-functions/result";
import { test } from "../fixtures/browser-test";
import { browserFunction } from "../fixtures/server-functions";
import {
  buildOtlpTracesPayload,
  createBrowserSession,
  expectNoHorizontalOverflow,
  signInAs,
} from "./support/browser-seed";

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
      repositoryUrl: "https://example.invalid/agents.git",
      desktopBackgroundKey: "the-harvesters",
    },
  });
});

test.afterEach(async () => {
  await session?.dispose();
});

test("Agents Studio provides streamlined 3-tab repo-first navigation and scaffold dialog", async ({
  page,
}) => {
  const { projectId: projectID } = await session.addProject({
    name: "Agent Studio Project",
    slugPrefix: "agent-studio",
  });

  await page.goto(`/projects/${projectID}/agents`, { waitUntil: "domcontentloaded" });

  // 1. Verify calm typographic top nav (Agents | Tools & Flows | Tests & Traces)
  await expect(page.getByRole("button", { name: "Agents", exact: true }).first()).toBeVisible();
  await expect(
    page.getByRole("heading", { name: /Build your first project agent/i }),
  ).toBeVisible();
  const nav = page.getByRole("navigation", { name: "Agents" });
  await expect(nav.getByRole("button", { name: /^Agents/ })).toBeVisible();
  await expect(nav.getByRole("button", { name: /Tools & Flows/ })).toBeVisible();
  await expect(nav.getByRole("button", { name: /Tests & Traces/ })).toBeVisible();

  // 2. Open New Agent scaffold dialog
  await page.getByRole("button", { name: /New agent/i }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.keyboard.press("Escape");

  // 3. Navigate Tools & Flows and Tests & Traces top-nav tabs
  await nav.getByRole("button", { name: /Tools & Flows/ }).click();
  await expect(page.getByRole("button", { name: /^Workflows/ })).toBeVisible();
  await expect(page.getByRole("button", { name: /^Agent MCP servers/ })).toBeVisible();

  await nav.getByRole("button", { name: /Tests & Traces/ }).click();
  await expect(page.getByRole("button", { name: /^Tests \(/ })).toBeVisible();
  await expect(page.getByRole("button", { name: /^Traces \(/ })).toBeVisible();
});

test("Agents Studio responds to G,A keyboard chord and stays clean on 390px mobile viewport", async ({
  page,
}) => {
  const { projectId: projectID } = await session.addProject({
    name: "Mobile Studio Project",
    slugPrefix: "mobile-studio",
  });

  await page.goto(`/projects/${projectID}`, { waitUntil: "domcontentloaded" });
  await expect(page.getByRole("button", { name: /Mobile Studio Project/i })).toBeVisible();
  await expect(page.getByRole("button", { name: "Agents", exact: true })).toBeVisible();

  // Keyboard chord G,A jumps straight to Agents Studio
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.keyboard.press("g");
  await page.keyboard.press("a");
  await expect(
    page.getByRole("heading", { name: /Build your first project agent/i }),
  ).toBeVisible();

  // Verify 390px mobile layout has zero horizontal overflow
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(
    page.getByRole("heading", { name: /Build your first project agent/i }),
  ).toBeVisible();
  await expectNoHorizontalOverflow(page, undefined, 2);
});

test("Agents Studio Version Comparison Traces ingest OTLP spans with PII redaction", async ({
  page,
}) => {
  const { projectId: projectID } = await session.addProject({
    name: "Traces Studio Project",
    slugPrefix: "traces-studio",
    membership: { role: "developer", manageProject: true },
  });

  // 1. Register an OTel monitoring hook and post real OTLP/HTTP JSON traces
  await page.goto(`/projects/${projectID}/agents`, { waitUntil: "domcontentloaded" });
  const savedHook = await serverCall(
    browserFunction(page, "saveProjectMonitoring", [
      projectID,
      {
        commandId: crypto.randomUUID(),
        id: crypto.randomUUID(),
        expectedVersion: 0,
        name: "Prod OTel",
        instructions: "Investigate prod errors.",
        connectionIds: [],
        enabled: true,
        captureOtelPayloads: true,
      },
    ]),
  );
  expect(savedHook.url).toBeTruthy();
  await postOtlpTraces(page, savedHook.url ?? "");

  // 2. Open Tests & Traces -> verify Version comparison and PII redaction
  await page.goto(`/projects/${projectID}/agents`, { waitUntil: "domcontentloaded" });
  const studioNav = page.getByRole("navigation", { name: "Agents" });
  await studioNav.getByRole("button", { name: /Tests & Traces/ }).click();
  await page.getByRole("button", { name: /^Traces \(2\)/ }).click();
  await expect(page.getByText("Version comparison")).toBeVisible();
  await expect(page.getByRole("button", { name: /prompt-v2.*Avg\. tokens 217/ })).toBeVisible();
  await expect(page.getByText("Rating 96%")).toBeVisible();
  await expect(page.getByText(/\[redacted-email\]/)).toBeVisible();
});

test("Signals OTel setup ingests OTLP traces into 3-tab System Studio with Releases versions and GitOps handoff", async ({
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
  await page
    .getByRole("checkbox", {
      name: /Capture redacted prompt & response text from OpenTelemetry traces/,
    })
    .click();
  await page.locator('form.input-editor button[type="submit"]').click();

  const urlInput = page.locator("section.input-setup-result input[readonly]");
  await expect(urlInput).toBeVisible();
  await expect(page.getByText("OpenTelemetry environment variable")).toBeVisible();
  await postOtlpTraces(page, await urlInput.inputValue());

  await page.getByRole("button", { name: "Back to overview" }).click();
  await expect(page.getByText(/Last received/i)).toBeVisible();
  await expect(page.getByText(/2 production agent traces recorded/i)).toBeVisible();

  // 2. Topology renders observed service & agent nodes + node inspector
  await page.goto(`/projects/${projectID}/system`, { waitUntil: "domcontentloaded" });
  await expect(page.getByRole("heading", { name: "System topology" })).toBeVisible();
  await expect(page.locator('[data-system-node="service:support-api"]')).toBeVisible();
  const agentNode = page.locator('[data-system-node="agent:customer-support-agent"]');
  await expect(agentNode).toBeVisible();
  await expect(agentNode).toContainText("prompt-v2");
  await agentNode.click();
  await expect(page.getByRole("button", { name: "Open in Agents Studio" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Inspect or change with AI" })).toBeVisible();

  // 3. Releases tab shows OTLP observed live versions without cloud credentials
  const navAfterReload = page.getByRole("navigation", { name: "System studio navigation" });
  await navAfterReload.getByRole("button", { name: "Releases", exact: true }).click();
  await expect(page.getByText("Observed versions via OTLP")).toBeVisible();
  await expect(page.getByText("support-api").locator("visible=true")).toBeVisible();

  // 4. Add component & GitOps IaC handoff open side-by-side Orchestrator with Focus Chip
  await navAfterReload.getByRole("button", { name: "Topology", exact: true }).click();
  await page.getByRole("button", { name: "Add component" }).click();
  await page.getByRole("menuitem", { name: /PostgreSQL Database/i }).click();
  await expect(page.locator("[data-studio-focus]")).toBeVisible();
  await agentNode.click();
  await expect(page.locator('[data-studio-focus="agent:customer-support-agent"]')).toBeVisible();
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
      contributorPage.getByRole("button", { name: "Agents", exact: true }),
    ).toBeEnabled();
    await expect(
      contributorPage.getByRole("button", { name: "System", exact: true }),
    ).toBeDisabled();
  } finally {
    await contributorContext.close();
  }
});
