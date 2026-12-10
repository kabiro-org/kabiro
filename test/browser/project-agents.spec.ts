import { expect } from "@playwright/test";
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
  await database?.client.end();
});

test("Agents Studio provides streamlined tree nav, 2-column flat document editor, autosave, and coding-agent integration", async ({
  page,
}) => {
  const projectID = await addProject("Agent Studio Project", "agent-studio");

  await page.goto(`/projects/${projectID}/agents`, { waitUntil: "domcontentloaded" });

  // 1. Verify calm typographic top nav (Agents | Tools & MCPs | Tests & Traces)
  await expect(page.getByRole("button", { name: "Agents", exact: true }).first()).toBeVisible();
  await expect(
    page.getByRole("heading", { name: /Build your first project agent/i }),
  ).toBeVisible();
  const nav = page.getByRole("navigation", { name: "Agents Studio" });
  await expect(nav.getByRole("button", { name: /Agents/ })).toBeVisible();
  await expect(nav.getByRole("button", { name: /Tools & MCPs/ })).toBeVisible();
  await expect(nav.getByRole("button", { name: /Tests & Traces/ })).toBeVisible();

  // 2. Create an agent via starter preset -> enters calm 2-zone document editor with explicit Flow toggle
  await page.getByRole("button", { name: /Customer Support Agent/i }).click();
  await expect(
    page.getByRole("heading", { name: "Customer Support Agent", exact: true }),
  ).toBeVisible();
  await expect(page.locator('[data-agent-flow-canvas="true"]')).toHaveCount(0);
  await page.getByRole("button", { name: "Flow", exact: true }).click();
  await expect(page.locator('[data-agent-flow-canvas="true"]')).toBeVisible();
  await page.getByRole("button", { name: "Flow", exact: true }).click();
  await expect(page.locator('[data-agent-flow-canvas="true"]')).toHaveCount(0);
  await expect(page.getByText("Draft", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Playground", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Playground", exact: true }).click();
  await expect(page.getByPlaceholder(/Message Customer Support Agent/i)).toBeVisible();
  await page.getByRole("button", { name: "Configure", exact: true }).click();

  // 3. Calm Capabilities empty state, Reference docs upload & inline prompt revision diff
  await expect(page.getByRole("heading", { name: /^Capabilities$/i })).toBeVisible();
  await expect(page.getByText(/Uses its model and instructions only/i)).toBeVisible();
  await page.locator('.agents-workspace input[type="file"]').setInputFiles({
    name: "faq.md",
    mimeType: "text/markdown",
    buffer: Buffer.from("# FAQ\n\nShipping takes 2 business days.\n"),
  });
  await expect(page.getByText("faq.md")).toBeVisible();

  await page.getByRole("button", { name: "More agent actions", exact: true }).click();
  await page.getByRole("button", { name: "Save snapshot" }).click();
  const promptHistoryBtn = page
    .locator("#agent-section-core")
    .getByRole("button", { name: /Prompt history/i });
  await expect(promptHistoryBtn).toBeVisible();
  const promptBox = page.locator("#agent-instructions-input");
  const originalPrompt = await promptBox.inputValue();
  await promptBox.fill(`${originalPrompt}\nAlways cite the order number.`);
  await promptHistoryBtn.click();
  await page.getByRole("button", { name: "Diff", exact: true }).first().click();
  await expect(page.locator('[data-diff-kind="add"]').first()).toContainText("order number");
  await page.getByRole("button", { name: "Close prompt history" }).click();
  await expect(page.getByText("Saved", { exact: true })).toBeVisible();

  // 4. Since no Mastra folder exists yet, "Integrate in repo" opens the 2-option dialog
  await page.getByRole("button", { name: /Integrate in repo/i }).click();
  await expect(
    page.getByRole("heading", { name: /Integrate agent into repository/i }),
  ).toBeVisible();
  await expect(page.getByText(/Automatic \(Recommended\)/i)).toBeVisible();
  await page.getByRole("button", { name: "Cancel" }).click();

  // 5. Add an Eval test case + Batch CSV import in the Tests tab
  await page.getByRole("button", { name: /^Tests \(0\)/ }).click();
  await page.getByPlaceholder(/Test name/i).fill("Shipping duration");
  await page.getByPlaceholder(/User message/i).fill("How long does shipping take?");
  await page.getByPlaceholder(/What must a good answer/i).fill("Mentions 2 business days");
  await page.getByRole("button", { name: "Add test" }).click();
  await expect(page.getByText("Shipping duration")).toBeVisible();

  await page.getByRole("button", { name: /Import CSV \/ JSON/i }).click();
  await page
    .getByPlaceholder(/name,prompt,expected/i)
    .fill(
      'name,prompt,expected\nReturn window,"Can I return after 14 days?","Mentions 30-day window"\nVIP escalation,"Refund 900 EUR","Escalates to billing"',
    );
  await expect(page.getByText("2 test cases ready")).toBeVisible();
  await page.getByRole("button", { name: "Import", exact: true }).click();
  await expect(page.getByText("Return window")).toBeVisible();
  await expect(page.getByText("VIP escalation")).toBeVisible();

  // 6. Navigate back to Studio overview & verify Tools & MCPs and Tests & Traces
  await page.getByRole("button", { name: "← Studio" }).click();
  await nav.getByRole("button", { name: /Tools & MCPs/ }).click();
  await expect(page.getByRole("button", { name: /^Repository tools/ })).toBeVisible();

  await nav.getByRole("button", { name: /Tests & Traces/ }).click();
  await expect(page.getByText("Shipping duration")).toBeVisible();
});

test("Agents Studio responds to G,A keyboard chord and stays clean on 390px mobile viewport", async ({
  page,
}) => {
  const projectID = await addProject("Mobile Studio Project", "mobile-studio");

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
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(2);
});

test("Agents Studio Version Comparison Traces support Turn into test and Replay in chat without polluting Studio Chat", async ({
  page,
}) => {
  const projectID = await addProject("Traces Studio Project", "traces-studio", {
    role: "developer",
    manageProject: true,
  });

  // 1. Create an agent so incoming OTLP traces map directly to it
  await page.goto(`/projects/${projectID}/agents`, { waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: /Customer Support Agent/i }).click();
  await expect(
    page.getByRole("heading", { name: "Customer Support Agent", exact: true }),
  ).toBeVisible();

  // 2. Register an OTel monitoring hook and post real OTLP/HTTP JSON traces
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
        delegation: "prepare-ticket",
      },
    ]),
  );
  expect(savedHook.url).toBeTruthy();
  const otlpBaseUrl = savedHook.url ?? "";

  const otlpRes = await page.request.post(`${otlpBaseUrl}/v1/traces`, {
    headers: { "content-type": "application/json" },
    data: buildOtlpTracesPayload(),
  });
  expect(otlpRes.status()).toBe(200);

  // 3. Reload Agents Studio -> verify Studio Playground stays clean (production traces never pollute it)
  await page.goto(`/projects/${projectID}/agents`, { waitUntil: "domcontentloaded" });
  const studioNav = page.getByRole("navigation", { name: "Agents Studio" });
  const agentRow = page.getByRole("button", { name: /Customer Support Agent/i }).first();
  await expect(agentRow).toBeVisible();
  await agentRow.click();
  await page.getByRole("button", { name: "Playground", exact: true }).click();
  await expect(page.getByText(/Test Customer Support Agent live/i)).toBeVisible();
  await expect(page.getByText(/Refund 780 EUR/i)).toHaveCount(0);

  // 4. Open Tests & Traces -> verify Version comparison, PII redaction, and "Turn into test"
  await page.getByRole("button", { name: "← Studio" }).click();
  await studioNav.getByRole("button", { name: /Tests & Traces/ }).click();
  await page.getByRole("button", { name: /^Traces \(2\)/ }).click();
  await expect(page.getByText("Version comparison")).toBeVisible();
  await expect(page.getByText("~$1.77 / 1k")).toBeVisible();
  await expect(page.getByText("Rating 96%")).toBeVisible();
  await expect(page.getByText(/\[redacted-email\]/)).toBeVisible();

  await page.getByRole("button", { name: "Turn into test" }).first().click();
  await expect(page.getByRole("button", { name: /Test added/ })).toBeVisible();

  const testsTab = page.getByRole("button", { name: /^Tests \(1\)/ });
  await testsTab.click();
  await expect(testsTab).toHaveAttribute("data-active", "true");
  await expect(page.getByRole("button", { name: "Run" })).toBeVisible();

  // 5. Return to Traces -> 1-click "Replay in chat" loads production prompt into Studio Chat
  await page.getByRole("button", { name: /^Traces \(2\)/ }).click();
  await page
    .getByRole("button", { name: /Replay in chat/i })
    .first()
    .click();
  await expect(page.getByText(/Prompt loaded from trace/i)).toBeVisible();
  await expect(page.getByPlaceholder(/Message Customer Support Agent/i)).toHaveValue(
    /780 EUR refund/i,
  );
});
