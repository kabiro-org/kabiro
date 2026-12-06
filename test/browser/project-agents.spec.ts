import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { expect } from "@playwright/test";
import { createDatabase } from "#db/client";
import { test } from "../fixtures/browser-test";
import { browserBootstrap, mockKabiroFunctions } from "../fixtures/server-functions";
import { deleteKabiroProject, signIn } from "../support/kabiro-fixture";

test.use({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
test.setTimeout(120_000);

let database: ReturnType<typeof createDatabase>;
let userID = "";
const projects: string[] = [];

async function addProject(name: string, slug: string) {
  const id = crypto.randomUUID();
  projects.push(id);
  await database.client`INSERT INTO kabiro.project(id,slug,name,repository_url,default_branch,actor_template_path,created_by,desktop_background_key)
    VALUES(${id},${`${slug}-${id.slice(0, 8)}`},${name},'https://example.invalid/agents.git','main','.kabiro/actor-template.json',${userID},'the-harvesters')`;
  return id;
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
  const screenshotDir = resolve(process.cwd(), ".kabiro/test-results/project-agents");
  await mkdir(screenshotDir, { recursive: true });
  const projectID = await addProject("Agent Studio Project", "agent-studio");

  await page.goto(`/projects/${projectID}/agents`, { waitUntil: "domcontentloaded" });

  // 1. Verify slim IDE-style project tree sidebar
  await expect(page.getByRole("button", { name: "Agents", exact: true }).first()).toBeVisible();
  await expect(
    page.getByRole("heading", { name: /Build your first project agent/i }),
  ).toBeVisible();
  const nav = page.getByRole("navigation", { name: "Agents Studio" });
  await expect(nav.getByRole("button", { name: "Workflows", exact: true })).toBeVisible();
  await expect(nav.getByRole("button", { name: /Tools & MCPs/ })).toBeVisible();
  await expect(nav.getByRole("button", { name: /Tests & Traces/ })).toBeVisible();
  await page.screenshot({ path: resolve(screenshotDir, "studio-empty-desktop.png") });

  // 2. Create an agent via starter preset -> enters full-width 2-column focus editor
  await page.getByRole("button", { name: /Customer Support Agent/i }).click();
  await expect(
    page.getByRole("heading", { name: "Customer Support Agent", exact: true }),
  ).toBeVisible();
  await expect(page.getByText("Draft", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Chat", exact: true })).toBeVisible();
  await expect(page.getByPlaceholder(/Message Customer Support Agent/i)).toBeVisible();
  await page.screenshot({ path: resolve(screenshotDir, "studio-agent-detail-desktop.png") });

  // 3. Reference docs upload, inline prompt revision diff & Skills are directly visible in the flat left document
  await expect(page.getByRole("heading", { name: /^Reference docs \(0\)/i })).toBeVisible();
  await expect(page.getByText(/connect an MCP server in Settings/i)).toBeVisible();
  await page.locator('.agents-workspace input[type="file"]').setInputFiles({
    name: "faq.md",
    mimeType: "text/markdown",
    buffer: Buffer.from("# FAQ\n\nShipping takes 2 business days.\n"),
  });
  await expect(page.getByText("faq.md")).toBeVisible();

  await page.getByRole("button", { name: "Save snapshot" }).click();
  await expect(page.getByRole("button", { name: /Prompt history/i })).toBeVisible();
  const promptBox = page.locator("#agent-instructions-input");
  const originalPrompt = await promptBox.inputValue();
  await promptBox.fill(`${originalPrompt}\nAlways cite the order number.`);
  await page.getByRole("button", { name: /Prompt history/i }).click();
  await page.getByRole("button", { name: "Diff", exact: true }).first().click();
  await expect(page.locator('[data-diff-kind="add"]').first()).toContainText("order number");
  await page.getByRole("button", { name: "Close prompt history" }).click();

  await page.getByRole("button", { name: "Add skill" }).click();
  await page.getByPlaceholder(/Skill name/i).fill("Polite Handoff");
  await page.getByPlaceholder(/Markdown guidelines/i).fill("Always summarize before escalating.");
  await page.getByRole("button", { name: "Add skill" }).last().click();
  await expect(page.getByText("Polite Handoff")).toBeVisible();
  await expect(page.getByText("Saved", { exact: true })).toBeVisible();

  // 4. Since no Mastra folder exists yet, "Integrate in repo" opens the simple 2-option dialog
  await page.getByRole("button", { name: /Integrate in repo/i }).click();
  await expect(
    page.getByRole("heading", { name: /Integrate agent into repository/i }),
  ).toBeVisible();
  await expect(page.getByText(/Automatic \(Recommended\)/i)).toBeVisible();
  await page.getByRole("button", { name: "Cancel" }).click();

  // 5. Add an Eval test case + Batch CSV import on the right workbench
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

  // 6. Navigate back to Studio overview & verify Workflows, Tools & MCPs, Tests & Traces
  await page.getByRole("button", { name: "← Studio" }).click();
  await nav
    .getByRole("button", { name: /Workflows/ })
    .first()
    .click();
  await expect(
    page.getByRole("heading", { name: /No workflows in repository yet/i }),
  ).toBeVisible();

  await nav.getByRole("button", { name: /Tools & MCPs/ }).click();
  await expect(page.getByRole("heading", { name: "Tools & MCPs" })).toBeVisible();

  await nav.getByRole("button", { name: /Tests & Traces/ }).click();
  await expect(page.getByText("Shipping duration")).toBeVisible();
});

test("Agents Studio responds to G,A keyboard chord and stays clean on 390px mobile viewport", async ({
  page,
}) => {
  const screenshotDir = resolve(process.cwd(), ".kabiro/test-results/project-agents");
  await mkdir(screenshotDir, { recursive: true });
  const projectID = await addProject("Mobile Studio Project", "mobile-studio");

  await page.goto(`/projects/${projectID}`, { waitUntil: "domcontentloaded" });
  await expect(page.getByRole("button", { name: /Mobile Studio Project/i })).toBeVisible();
  await expect(page.getByRole("button", { name: "Agents", exact: true })).toBeVisible();

  // Keyboard chord G,A jumps straight to Agents Studio
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.keyboard.press("g");
  await page.waitForTimeout(80);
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
  await page.screenshot({ path: resolve(screenshotDir, "studio-mobile-390.png") });
});

test("Signals & delivery OTel setup card and Agents Studio Version Comparison Traces work end-to-end without polluting Studio chat", async ({
  page,
}) => {
  const screenshotDir = resolve(process.cwd(), ".kabiro/test-results/project-agents");
  await mkdir(screenshotDir, { recursive: true });
  const projectID = await addProject("OTel Polish Project", "otel-polish");
  await database.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,manage_project,updated_by)
    VALUES(${projectID},${userID},'developer',true,${userID})`;

  // 1. Create an agent first so OTel traces map directly to it
  await page.goto(`/projects/${projectID}/agents`, { waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: /Customer Support Agent/i }).click();
  await expect(
    page.getByRole("heading", { name: "Customer Support Agent", exact: true }),
  ).toBeVisible();

  // 2. Open System Studio -> Signals and create an OTel-enabled endpoint
  await page.goto(`/projects/${projectID}/system`, { waitUntil: "domcontentloaded" });
  const systemNav = page.getByRole("navigation", { name: "System studio navigation" });
  await systemNav.getByRole("button", { name: "Signals", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Inputs & publishing" })).toBeVisible();
  await page.getByRole("button", { name: "Add endpoint" }).click();
  await page.locator("form.input-editor input[required]").fill("Prod OTel");
  await page.locator('section[aria-label="OpenTelemetry traces"] [role="checkbox"]').click();
  await page.locator('form.input-editor button[type="submit"]').click();

  // Verify polished SettingsCard secret view + OTel snippet
  const urlInput = page.locator("section.input-setup-result input[readonly]");
  await expect(urlInput).toBeVisible();
  await expect(page.getByText("OpenTelemetry environment variable")).toBeVisible();
  await page.screenshot({ path: resolve(screenshotDir, "settings-secret-desktop.png") });
  const otlpBaseUrl = await urlInput.inputValue();

  // 3. Post real OTLP/HTTP JSON traces (prompt-v1 error + prompt-v2 pass + PII email)
  const otlpRes = await page.request.post(`${otlpBaseUrl}/v1/traces`, {
    headers: { "content-type": "application/json" },
    data: {
      resourceSpans: [
        {
          resource: {
            attributes: [
              { key: "service.name", value: { stringValue: "support-api" } },
              { key: "deployment.environment.name", value: { stringValue: "production" } },
            ],
          },
          scopeSpans: [
            {
              spans: [
                {
                  traceId: "polish-v1-a",
                  spanId: "s1",
                  name: "agent.customer-support-agent",
                  startTimeUnixNano: "1764900000000000000",
                  endTimeUnixNano: "1764900001820000000",
                  status: { code: 2, message: "Escalation policy missed for >500 EUR" },
                  attributes: [
                    { key: "gen_ai.agent.name", value: { stringValue: "customer-support-agent" } },
                    { key: "gen_ai.request.model", value: { stringValue: "gpt-6.1-sol" } },
                    { key: "gen_ai.prompt.version", value: { stringValue: "prompt-v1" } },
                    { key: "gen_ai.usage.input_tokens", value: { intValue: "210" } },
                    { key: "gen_ai.usage.output_tokens", value: { intValue: "95" } },
                    { key: "feedback.score", value: { doubleValue: 0.35 } },
                    {
                      key: "gen_ai.prompt",
                      value: { stringValue: "Refund 780 EUR for max@example.com." },
                    },
                    {
                      key: "gen_ai.completion",
                      value: { stringValue: "Sure, refunding 780 EUR right away." },
                    },
                  ],
                },
                {
                  traceId: "polish-v2-a",
                  spanId: "s2",
                  name: "agent.customer-support-agent",
                  startTimeUnixNano: "1764900100000000000",
                  endTimeUnixNano: "1764900100790000000",
                  attributes: [
                    { key: "gen_ai.agent.name", value: { stringValue: "customer-support-agent" } },
                    { key: "gen_ai.request.model", value: { stringValue: "gpt-6.1-sol" } },
                    { key: "gen_ai.prompt.version", value: { stringValue: "prompt-v2" } },
                    { key: "gen_ai.usage.input_tokens", value: { intValue: "155" } },
                    { key: "gen_ai.usage.output_tokens", value: { intValue: "62" } },
                    { key: "feedback.score", value: { doubleValue: 0.96 } },
                    { key: "gen_ai.prompt", value: { stringValue: "I need a 780 EUR refund." } },
                    {
                      key: "gen_ai.completion",
                      value: {
                        stringValue: "Refunds over 500 EUR are escalated to our Billing Team.",
                      },
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    },
  });
  expect(otlpRes.status()).toBe(200);

  // Return to overview -> verify hook shows "Last received" and prod trace summary!
  await page.getByRole("button", { name: "Back to overview" }).click();
  await expect(page.getByText(/Last received/i)).toBeVisible();
  await expect(page.getByText(/2 production agent traces recorded/i)).toBeVisible();
  await page.screenshot({ path: resolve(screenshotDir, "settings-signals-desktop.png") });

  // 4. Open Agents Studio -> Overview, Agent Detail (Studio Chat MUST stay empty!), Tests & Traces
  await page.goto(`/projects/${projectID}/agents`, { waitUntil: "domcontentloaded" });
  const studioNav = page.getByRole("navigation", { name: "Agents Studio" });
  await expect(studioNav.getByRole("button", { name: /Customer Support Agent/i })).toBeVisible();
  await page.screenshot({ path: resolve(screenshotDir, "studio-agents-list-desktop.png") });

  await studioNav.getByRole("button", { name: /Customer Support Agent/i }).click();
  await expect(page.getByText(/Test Customer Support Agent live/i)).toBeVisible();
  await expect(page.getByText(/Refund 780 EUR/i)).toHaveCount(0);
  await page.screenshot({ path: resolve(screenshotDir, "studio-agent-detail-clean.png") });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.waitForTimeout(150);
  await page.screenshot({ path: resolve(screenshotDir, "studio-agent-detail-dark.png") });
  await page.emulateMedia({ colorScheme: "light" });

  await page.getByRole("button", { name: "← Studio" }).click();
  await studioNav.getByRole("button", { name: /Tests & Traces/ }).click();
  await page.getByRole("button", { name: /^Traces \(2\)/ }).click();
  await expect(page.getByText("Version comparison")).toBeVisible();
  await expect(page.getByText("~$1.77 / 1k")).toBeVisible();
  await expect(page.getByText("Rating 96%")).toBeVisible();
  await expect(page.getByText(/\[redacted-email\]/)).toBeVisible();
  await page.getByRole("button", { name: "Turn into test" }).first().click();
  await expect(page.getByRole("button", { name: /Test added/ })).toBeVisible();
  await page.screenshot({ path: resolve(screenshotDir, "studio-traces-desktop.png") });

  const testsTab = page.getByRole("button", { name: /^Tests \(1\)/ });
  await testsTab.click();
  await expect(testsTab).toHaveAttribute("data-active", "true");
  await expect(page.getByRole("button", { name: "Run" })).toBeVisible();
  await page.waitForTimeout(200);
  await page.screenshot({ path: resolve(screenshotDir, "studio-tests-desktop.png") });

  // Return to Traces and verify 1-click "Replay in chat" loads production prompt into Studio Chat
  await page.getByRole("button", { name: /^Traces \(2\)/ }).click();
  await page
    .getByRole("button", { name: /Replay in chat/i })
    .first()
    .click();
  await expect(page.getByText(/Prompt loaded from trace/i)).toBeVisible();
  await expect(page.getByPlaceholder(/Message Customer Support Agent/i)).toHaveValue(
    /780 EUR refund/i,
  );

  // 5. Open top-level System Topology Canvas and verify Observed OTLP node + inspector
  await page.goto(`/projects/${projectID}/system`, { waitUntil: "domcontentloaded" });
  await expect(page.getByRole("heading", { name: "System topology" })).toBeVisible();
  const agentNode = page.locator('[data-system-node="agent:customer-support-agent"]');
  await expect(agentNode).toBeVisible();
  await expect(agentNode).toContainText("prompt-v2");
  await agentNode.click();
  await expect(page.getByRole("button", { name: "Open in Agents Studio" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Inspect or change with AI" })).toBeVisible();
  await page.screenshot({ path: resolve(screenshotDir, "system-topology-light.png") });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.waitForTimeout(150);
  await page.screenshot({ path: resolve(screenshotDir, "system-topology-dark.png") });
  await page.emulateMedia({ colorScheme: "light" });

  // 6. Connect a Hetzner Deploy Target via the 3-step self-hosted-aware wizard, inspect Setup guide & CLI, verify, then build Blueprint!
  await page.getByRole("button", { name: "Connect target" }).click();
  await expect(page.getByRole("button", { name: /Hetzner Cloud/ })).toBeVisible();
  await page.getByPlaceholder("Production EU").fill("Production EU");
  await page.screenshot({ path: resolve(screenshotDir, "system-targets-modal.png") });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.waitForTimeout(120);
  await page.screenshot({ path: resolve(screenshotDir, "system-targets-modal-dark.png") });
  await page.emulateMedia({ colorScheme: "light" });
  await page.getByRole("button", { name: /Continue/ }).click();
  await page.getByRole("button", { name: "How to get credentials" }).click();
  await expect(page.getByRole("link", { name: /Open Hetzner Cloud Console/i })).toBeVisible();
  await expect(page.getByText("setup.sh")).toHaveCount(0);
  await page.screenshot({ path: resolve(screenshotDir, "system-targets-modal-setup.png") });
  await page.getByRole("button", { name: /Continue/ }).click();
  await expect(page.getByText(/No credentials entered yet/i)).toBeVisible();
  await expect(page.getByText(/Encrypted state backend ready/i)).toBeVisible();
  await expect(page.getByText(/Live OTLP telemetry auto-wired/i)).toBeVisible();
  await page.screenshot({ path: resolve(screenshotDir, "system-targets-modal-verify.png") });
  await page.getByRole("button", { name: "Save target" }).click();
  await expect(page.getByText("Production EU")).toBeVisible();
  await expect(page.getByText("Kabiro Garage state")).toBeVisible();
  await page.getByRole("button", { name: "Test connection" }).click();
  await expect(
    page.getByText(/No provider token or kubeconfig|OpenBao secret store is not configured/i),
  ).toBeVisible();
  await page.screenshot({ path: resolve(screenshotDir, "system-studio-targets.png") });

  const sysNav = page.getByRole("navigation", { name: "System studio navigation" });
  await sysNav.getByRole("button", { name: "Topology", exact: true }).click();
  await expect(page.getByRole("button", { name: /Production EU/ })).toBeVisible();

  // Plan deploy without a configured cluster runner produces an honest Dry-run estimate (never fakes live Approve & Deploy!)
  await page.getByRole("button", { name: "Plan deploy" }).click();
  await expect(page.getByText("Dry-run estimate").first()).toBeVisible();
  await expect(page.getByRole("button", { name: /Approve & Deploy/ })).toHaveCount(0);
  await page.screenshot({ path: resolve(screenshotDir, "system-topology-managed-plan.png") });
  await page.getByRole("button", { name: "Discard plan" }).click();
  await expect(page.getByRole("button", { name: "Plan deploy" })).toBeVisible();

  // Add component hands off cleanly to side-by-side live Studio coding / AI drawer with Focus Chip!
  await page.getByRole("button", { name: "Add component" }).click();
  await page.getByRole("menuitem", { name: /PostgreSQL Database/i }).click();
  await expect(page.locator("[data-studio-focus]")).toBeVisible();
  await page.locator('[data-system-node="agent:customer-support-agent"]').click();
  await expect(page.locator('[data-studio-focus="agent:customer-support-agent"]')).toBeVisible();
  await page.waitForTimeout(150);
  await page.screenshot({ path: resolve(screenshotDir, "system-topology-orchestrator-split.png") });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.waitForTimeout(150);
  await page.screenshot({
    path: resolve(screenshotDir, "system-topology-orchestrator-split-dark.png"),
  });
  await page.emulateMedia({ colorScheme: "light" });

  // Verify System -> Releases shows Live Environments Matrix + Deployment Audit Trail (Light & Dark)
  await sysNav.getByRole("button", { name: "Releases", exact: true }).click();
  await expect(page.getByText("Live environments")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Deployment audit trail" })).toBeVisible();
  await page.screenshot({ path: resolve(screenshotDir, "system-studio-releases.png") });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.waitForTimeout(120);
  await page.screenshot({ path: resolve(screenshotDir, "system-studio-releases-dark.png") });
  await page.emulateMedia({ colorScheme: "light" });
});

test("Workflow Canvas renders tactile pill nodes, edge insert controls, floating zoom dock, and full-file code inspector", async ({
  page,
}) => {
  const screenshotDir = resolve(process.cwd(), ".kabiro/test-results/project-agents");
  await mkdir(screenshotDir, { recursive: true });
  const projectID = await addProject("Workflow Visual Project", "wf-visual");

  await mockKabiroFunctions(page, {
    projectAgents: {
      snapshot: async () => ({
        projectId: projectID,
        agents: [],
        evals: [],
        runs: [
          {
            id: crypto.randomUUID(),
            projectId: projectID,
            agentId: null,
            threadId: "customer-support",
            source: "studio",
            environment: null,
            promptVersion: null,
            feedbackScore: null,
            traceId: null,
            kind: "workflow",
            entityName: "Customer Support Triage & Escalation",
            status: "ok",
            inputText: '{"message":"Replay VIP refund","amountEur":920}',
            outputText: "Approved refund of 920 EUR.",
            errorMessage: null,
            modelId: null,
            durationMs: 240,
            inputTokens: null,
            outputTokens: null,
            steps: [],
            createdAt: new Date().toISOString(),
          },
        ],
        mcpConnections: [],
        mastraRoots: ["src/mastra"],
        repoTargetFolders: [],
        repoAgents: [],
        repoTools: [
          {
            id: "lookup-policy",
            name: "lookup-policy",
            description: "Look up return & refund rules",
            path: "src/mastra/tools/lookup-policy.ts",
            mastraRoot: "src/mastra",
            sourceCode:
              'import { createTool } from "@mastra/core/tools";\nexport const lookupPolicy = createTool({ id: "lookup-policy" });\n',
          },
        ],
        repoWorkflows: [
          {
            id: "customer-support",
            name: "Customer Support Triage & Escalation",
            path: "src/mastra/workflows/customer-support.ts",
            mastraRoot: "src/mastra",
            sourceCode: [
              'import { createStep, createWorkflow } from "@mastra/core/workflows";',
              'import { z } from "zod";',
              "",
              "const classifyTicket = createStep({",
              '  id: "classify-ticket",',
              '  description: "Classify intent and urgency",',
              "  inputSchema: z.object({ message: z.string() }),",
              "  outputSchema: z.object({ category: z.string(), amountEur: z.number() }),",
              "  execute: async ({ inputData }) => ({ category: 'refund', amountEur: 780, inputData }),",
              "});",
              "",
              "const draftReply = createStep({",
              '  id: "draft-reply",',
              '  description: "Draft grounded answer via Support Assistant",',
              "  inputSchema: z.object({ category: z.string() }),",
              "  outputSchema: z.object({ reply: z.string() }),",
              "  execute: async ({ mastra }) => {",
              '    const agent = mastra.getAgent("support-assistant");',
              '    const res = await agent.generate("Draft reply");',
              "    return { reply: res.text };",
              "  },",
              "});",
              "",
              "export const customerSupportWorkflow = createWorkflow({",
              '  id: "customer-support",',
              '  description: "Triage incoming tickets and escalate high-value refunds",',
              "})",
              "  .then(classifyTicket)",
              "  .parallel([fetchOrder, policyLookup])",
              "  .branch([[async ({ inputData }) => inputData.amountEur > 500, billingApproval], [async () => true, draftReply]])",
              "  .commit();",
            ].join("\n"),
            nodes: [
              {
                id: "start",
                kind: "start",
                label: "Manual run",
                description: "Starts on manual run",
                nextIds: ["classify-ticket"],
              },
              {
                id: "classify-ticket",
                kind: "tool",
                label: "classify-ticket",
                description: "Classify intent & urgency",
                line: 4,
                codeSnippet:
                  'const classifyTicket = createStep({\n  id: "classify-ticket",\n  description: "Classify intent and urgency",\n});',
                nextIds: ["fetch-order", "policy-lookup"],
              },
              {
                id: "fetch-order",
                kind: "tool",
                label: "fetch-order",
                description: "Read Stripe + ERP order",
                line: 8,
                nextIds: ["refund-branch"],
              },
              {
                id: "policy-lookup",
                kind: "agent",
                label: "policy-advisor",
                description: "Verify refund window",
                referencedAgentId: "policy-advisor",
                line: 9,
                nextIds: ["refund-branch"],
              },
              {
                id: "refund-branch",
                kind: "branch",
                label: "Refund amount?",
                description: "amountEur > 500",
                line: 30,
                nextIds: ["approval-gate", "draft-reply"],
                edgeLabels: {
                  "approval-gate": "> 500 EUR",
                  "draft-reply": "Auto-resolve",
                },
              },
              {
                id: "approval-gate",
                kind: "suspend",
                label: "Billing approval",
                description: "Wait for finance sign-off",
                line: 24,
                nextIds: ["end"],
              },
              {
                id: "draft-reply",
                kind: "agent",
                label: "draft-reply",
                description: "Support Assistant response",
                referencedAgentId: "support-assistant",
                line: 12,
                codeSnippet:
                  'const draftReply = createStep({\n  id: "draft-reply",\n  description: "Draft grounded answer via Support Assistant",\n});',
                nextIds: ["end"],
              },
              {
                id: "end",
                kind: "end",
                label: "Resolved output",
                description: "Send verified reply",
                nextIds: [],
              },
            ],
          },
        ],
        defaultModelId: "gpt-6.1-sol",
        availableModels: ["gpt-6.1-sol"],
        canPublishToRepo: true,
        hasMonitoringHook: true,
        workspaceAwake: false,
        installedMastraPackages: ["@mastra/core"],
        configuredEnvKeys: [],
        repoProcessors: [],
        repoScorers: [],
      }),
      runWorkflow: async (
        _actorID: string,
        _projectID: string,
        input: { resumeNodeId?: string | undefined; resumeDecision?: string | undefined },
      ) => {
        if (input?.resumeNodeId === "approval-gate" && input?.resumeDecision === "approve") {
          return {
            runId: "run-approved-1",
            workflowId: "customer-support",
            status: "ok",
            suspendedNodeId: null,
            outputText: "Approved refund of 780 EUR and sent verified reply.",
            durationMs: 284,
            steps: [
              {
                nodeId: "start",
                label: "Manual run",
                kind: "start",
                status: "ok",
                durationMs: 4,
                outputPreview: '{"amountEur":780}',
              },
              {
                nodeId: "classify-ticket",
                label: "classify-ticket",
                kind: "tool",
                status: "ok",
                durationMs: 26,
                outputPreview: "category=refund · 780 EUR",
              },
              {
                nodeId: "fetch-order",
                label: "fetch-order",
                kind: "tool",
                status: "ok",
                durationMs: 44,
                outputPreview: "Order #ORD-8912 · paid",
              },
              {
                nodeId: "policy-lookup",
                label: "policy-advisor",
                kind: "agent",
                status: "ok",
                durationMs: 112,
                outputPreview: "Eligible (>500 EUR requires finance)",
              },
              {
                nodeId: "refund-branch",
                label: "Refund amount?",
                kind: "branch",
                status: "ok",
                durationMs: 8,
                outputPreview: "Routed → > 500 EUR",
              },
              {
                nodeId: "approval-gate",
                label: "Billing approval",
                kind: "suspend",
                status: "ok",
                durationMs: 14,
                outputPreview: "Approved: Verified by Finance",
              },
              {
                nodeId: "draft-reply",
                label: "draft-reply",
                kind: "agent",
                status: "skipped",
                outputPreview: "Branch not taken",
              },
              {
                nodeId: "end",
                label: "Resolved output",
                kind: "end",
                status: "ok",
                durationMs: 6,
                outputPreview: "Approved refund of 780 EUR",
              },
            ],
          };
        }
        return {
          runId: "run-suspended-1",
          workflowId: "customer-support",
          status: "suspended",
          suspendedNodeId: "approval-gate",
          outputText: "Paused for human approval.",
          durationMs: 210,
          steps: [
            {
              nodeId: "start",
              label: "Manual run",
              kind: "start",
              status: "ok",
              durationMs: 4,
              outputPreview: '{"amountEur":780}',
            },
            {
              nodeId: "classify-ticket",
              label: "classify-ticket",
              kind: "tool",
              status: "ok",
              durationMs: 26,
              outputPreview: "category=refund · 780 EUR",
            },
            {
              nodeId: "fetch-order",
              label: "fetch-order",
              kind: "tool",
              status: "ok",
              durationMs: 44,
              outputPreview: "Order #ORD-8912 · paid",
            },
            {
              nodeId: "policy-lookup",
              label: "policy-advisor",
              kind: "agent",
              status: "ok",
              durationMs: 112,
              outputPreview: "Eligible (>500 EUR requires finance)",
            },
            {
              nodeId: "refund-branch",
              label: "Refund amount?",
              kind: "branch",
              status: "ok",
              durationMs: 8,
              outputPreview: "Routed → > 500 EUR",
            },
            {
              nodeId: "approval-gate",
              label: "Billing approval",
              kind: "suspend",
              status: "suspended",
              durationMs: 12,
              suspendReason: "Wait for finance sign-off",
              outputPreview: "Paused at suspend() gate",
            },
            {
              nodeId: "draft-reply",
              label: "draft-reply",
              kind: "agent",
              status: "skipped",
              outputPreview: "Branch not taken",
            },
            { nodeId: "end", label: "Resolved output", kind: "end", status: "pending" },
          ],
        };
      },
    },
  });

  await page.goto(`/projects/${projectID}/agents`, { waitUntil: "domcontentloaded" });
  const nav = page.getByRole("navigation", { name: "Agents Studio" });
  await nav.getByRole("button", { name: /Customer Support Triage/i }).click();
  const draftNode = page.getByRole("button", { name: /^draft-reply · Agent/i });
  await expect(draftNode).toBeVisible();
  await draftNode.click();
  await expect(page.getByText(/Calls agent: support-assistant/i)).toBeVisible();
  await expect(draftNode).toHaveAttribute("data-selected", "true");
  await expect(page.getByRole("button", { name: /^classify-ticket · Function/i })).toHaveAttribute(
    "data-selected",
    "false",
  );
  await expect(page.locator('[data-line="12"]')).toHaveAttribute("data-highlighted", "true");
  await expect(page.locator('[data-line="4"]')).toHaveAttribute("data-highlighted", "false");
  await expect(page.getByText("> 500 EUR")).toBeVisible();
  // Wait for smooth scrollIntoView + selection ring transition to settle before capturing screenshot
  await page.waitForTimeout(250);
  await page.screenshot({ path: resolve(screenshotDir, "studio-workflow-desktop.png") });

  // Open Wonderful-style 2-column "+" step insertion menu on an edge + full-width canvas mode
  await page
    .getByRole("button", { name: /^Code$/i })
    .last()
    .click();
  await page
    .getByRole("button", { name: /Insert step between Manual run and classify-ticket/i })
    .click();
  await expect(page.getByText(/Insert between Manual run → classify-ticket/i)).toBeVisible();
  await expect(page.getByRole("button", { name: /Trigger an agent/i })).toBeVisible();
  await page.screenshot({ path: resolve(screenshotDir, "studio-workflow-wide-desktop.png") });

  // Verify keyboard ArrowRight navigation across connected workflow nodes
  await page.keyboard.press("ArrowRight");
  await expect(page.getByRole("button", { name: /^Resolved output · Output/i })).toHaveAttribute(
    "data-selected",
    "true",
  );

  // Live Interactive Workflow Runner: Run -> Pause at Suspend gate -> Approve & Resume -> Complete!
  await page
    .getByRole("button", { name: /^Test run$/i })
    .first()
    .click();
  await page.getByRole("button", { name: /Run workflow/i }).click();
  await expect(page.getByText(/Paused at approval gate/i)).toBeVisible();
  await expect(page.getByRole("button", { name: /^Billing approval · Approval/i })).toHaveAttribute(
    "data-run-status",
    "suspended",
  );
  await expect(page.getByRole("button", { name: /^draft-reply · Agent/i })).toHaveAttribute(
    "data-run-status",
    "skipped",
  );
  await page.waitForTimeout(200);
  await page.screenshot({ path: resolve(screenshotDir, "studio-workflow-suspended.png") });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.waitForTimeout(150);
  await page.screenshot({ path: resolve(screenshotDir, "studio-workflow-suspended-dark.png") });
  await page.emulateMedia({ colorScheme: "light" });

  await page.getByRole("button", { name: /Approve & resume/i }).click();
  await expect(page.getByRole("button", { name: /^Resolved output · Output/i })).toHaveAttribute(
    "data-run-status",
    "ok",
  );
  await page.waitForTimeout(200);
  await page.screenshot({ path: resolve(screenshotDir, "studio-workflow-completed.png") });

  // Trace-to-Workflow Replay: Traces -> Replay workflow -> lands in Workflows Run tab with pre-filled input (no auto-run)
  await page.getByRole("button", { name: "← Studio" }).click();
  await nav.getByRole("button", { name: /Tests & Traces/ }).click();
  await page.getByRole("button", { name: /^Traces \(1\)/ }).click();
  await page.getByRole("button", { name: /Replay workflow/i }).click();
  await expect(page.getByText(/Input loaded from trace/i)).toBeVisible();
  await expect(page.getByLabel(/Test input \(JSON\)/i)).toHaveValue(/Replay VIP refund/);
  await expect(page.getByRole("button", { name: /Run workflow/i })).toBeVisible();
});

test("System Studio deep-links into Agents Studio and low/no-code Mastra integrations (Dual Voice, Tools, Channels, Guardrails, Scorers) work end-to-end", async ({
  page,
}) => {
  const screenshotDir = resolve(process.cwd(), ".kabiro/test-results/project-agents");
  await mkdir(screenshotDir, { recursive: true });
  const projectID = await addProject("ADAC Astro", "adac-astro");
  const annaID = crypto.randomUUID();
  const now = new Date().toISOString();

  // Seed Anna into real PostgreSQL so System Studio AND updateProjectAgent run 100% live against the real backend!
  await database.client`INSERT INTO kabiro.project_agent(id,project_id,slug,name,description,instructions,model_id,temperature,memory_enabled,capabilities,created_by)
    VALUES(
      ${annaID},
      ${projectID},
      'anna',
      'Anna',
      'ADAC KI-Assistentin für Websitewissen, Spritpreise, Verkehr und Autosuche',
      'Du bist Anna, die KI-Assistentin des ADAC.',
      'gemini-3.1-flash-lite',
      0,
      true,
      ${JSON.stringify({
        tools: ["vertex-answer", "fuel-prices"],
        voice: null,
        channels: [],
        guardrails: { pii: [], promptInjection: false, customProcessors: ["pii-guardrail"] },
        scorers: ["adac-grounding"],
        schedules: [],
        a2a: { enabled: false },
      })}::jsonb,
      ${userID}
    )`;

  type DbCap = {
    tools: string[];
    voice: null | {
      mode: "off" | "composite" | "realtime";
      provider?: string;
      inputProvider?: string;
      outputProvider?: string;
      model?: string;
      speaker?: string;
      language?: string;
    };
    channels: Array<{ kind: "web" | "voice-ws" | "slack" | "teams" | "discord"; enabled: boolean }>;
    guardrails: {
      pii: Array<"iban" | "email" | "phone" | "secrets">;
      promptInjection: boolean;
      customProcessors: string[];
    };
    scorers: string[];
    schedules: Array<{ id: string; cron: string; prompt: string; enabled: boolean }>;
    a2a: { enabled: boolean };
  };

  async function readDbCapabilities(): Promise<{ capabilities: DbCap; updatedAt: string }> {
    const [row] = await database.client<Array<{ capabilities: DbCap; updated_at: Date | string }>>`
      SELECT capabilities, updated_at FROM kabiro.project_agent WHERE id = ${annaID}`;
    if (!row) throw new Error("Expected Anna row in PostgreSQL");
    return {
      capabilities: row.capabilities,
      updatedAt:
        row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at),
    };
  }

  await mockKabiroFunctions(page, {
    projectAgents: {
      snapshot: async () => {
        const dbRow = await readDbCapabilities();
        return {
          projectId: projectID,
          defaultModelId: "gemini-3.1-flash-lite",
          availableModels: ["gemini-3.1-flash-lite", "gpt-6.1-sol"],
          canPublishToRepo: true,
          hasMonitoringHook: true,
          workspaceAwake: true,
          installedMastraPackages: ["@mastra/core", "@mastra/pg"],
          configuredEnvKeys: ["GOOGLE_GENERATIVE_AI_API_KEY"],
          mastraRoots: ["apps/assistant-api/src/mastra"],
          repoTargetFolders: ["apps/assistant-api", "apps/web"],
          mcpConnections: [],
          evals: [],
          runs: [],
          agents: [
            {
              id: annaID,
              projectId: projectID,
              slug: "anna",
              name: "Anna",
              description:
                "ADAC KI-Assistentin für Websitewissen, Spritpreise, Verkehr und Autosuche",
              instructions: "Du bist Anna, die KI-Assistentin des ADAC.",
              modelId: "gemini-3.1-flash-lite",
              temperature: 0,
              memoryEnabled: true,
              mcpConnectionIds: [],
              subAgentIds: [],
              skills: [],
              knowledgeDocs: [],
              capabilities: dbRow.capabilities,
              revisions: [
                {
                  version: 1,
                  savedAt: now,
                  instructions: "Du bist Anna, die KI-Assistentin des ADAC.",
                  modelId: "gemini-3.1-flash-lite",
                },
              ],
              publishedBranch: null,
              publishedPrUrl: null,
              publishedAt: null,
              createdAt: now,
              updatedAt: dbRow.updatedAt,
            },
          ],
          repoAgents: [
            {
              id: "anna",
              name: "Anna",
              description:
                "ADAC KI-Assistentin für Websitewissen, Spritpreise, Verkehr und Autosuche",
              path: "apps/assistant-api/src/mastra/agents/anna/config.ts",
              mastraRoot: "apps/assistant-api/src/mastra",
              model: "google/gemini-3.1-flash-lite",
              temperature: 0,
              instructionsPreview: "Du bist Anna, die KI-Assistentin des ADAC.",
              instructions: "Du bist Anna, die KI-Assistentin des ADAC.",
              skills: [],
              knowledgeDocs: [],
              capabilities: {
                tools: ["vertex-answer", "fuel-prices"],
                voice: null,
                channels: [],
                guardrails: {
                  pii: [],
                  promptInjection: false,
                  customProcessors: ["pii-guardrail"],
                },
                scorers: ["adac-grounding"],
                schedules: [],
                a2a: { enabled: false },
              },
              evals: [],
              sourceCode: "",
            },
          ],
          repoTools: [
            {
              id: "vertex-answer",
              name: "vertex-answer",
              description: "ADAC Websitewissen",
              path: "apps/assistant-api/src/mastra/tools/vertex-answer.ts",
              mastraRoot: "apps/assistant-api/src/mastra",
              sourceCode: "",
            },
            {
              id: "fuel-prices",
              name: "fuel-prices",
              description: "Live Kraftstoffpreise",
              path: "apps/assistant-api/src/mastra/tools/fuel-prices.ts",
              mastraRoot: "apps/assistant-api/src/mastra",
              sourceCode: "",
            },
            {
              id: "traffic-news",
              name: "traffic-news",
              description: "Aktuelle Verkehrsmeldungen",
              path: "apps/assistant-api/src/mastra/tools/traffic-news.ts",
              mastraRoot: "apps/assistant-api/src/mastra",
              sourceCode: "",
            },
            {
              id: "vehicle-search",
              name: "vehicle-search",
              description: "ADAC Autokatalog",
              path: "apps/assistant-api/src/mastra/tools/vehicle-search.ts",
              mastraRoot: "apps/assistant-api/src/mastra",
              sourceCode: "",
            },
          ],
          repoWorkflows: [],
          repoProcessors: [
            {
              id: "pii-guardrail",
              name: "ADAC PII & Prompt-Injection Guardrail",
              description: "Redacts IBANs, phones, emails and blocks prompt injection.",
              path: "apps/assistant-api/src/mastra/processors/pii-guardrail.ts",
              mastraRoot: "apps/assistant-api/src/mastra",
              sourceCode: "",
            },
          ],
          repoScorers: [
            {
              id: "adac-grounding",
              name: "ADAC Grounding",
              description: "Verifies approved adac.de citations.",
              path: "apps/assistant-api/src/mastra/scorers/adac-grounding.ts",
              mastraRoot: "apps/assistant-api/src/mastra",
              sourceCode: "",
            },
          ],
        };
      },
    },
  });

  // 1. Start in System Studio -> click Anna -> click "Open in Agents Studio" -> deep-links straight into Anna!
  await page.goto(`/projects/${projectID}/system`, { waitUntil: "domcontentloaded" });
  const annaNode = page.locator('[data-system-node="agent:anna"]');
  await expect(annaNode).toBeVisible();
  await annaNode.click();
  await expect(page.getByRole("button", { name: "Open in Agents Studio" })).toBeVisible();
  await page.getByRole("button", { name: "Open in Agents Studio" }).click();

  // Deep-linked straight into Anna's Agent Detail (not the empty/list overview!)
  await expect(page.getByRole("heading", { name: "Anna", exact: true })).toBeVisible();
  await expect(page.getByText("Live Mastra (Workspace)")).toBeVisible();

  // 2. Toggle repo tool `traffic-news` on -> persisted to real PostgreSQL!
  const trafficBtn = page.getByRole("button", { name: "traffic-news", exact: true });
  await trafficBtn.scrollIntoViewIfNeeded();
  await trafficBtn.click();
  await expect
    .poll(async () => (await readDbCapabilities()).capabilities.tools)
    .toContain("traffic-news");

  // 3. Enable Realtime (Dual Voice) -> Google Gemini Live appears expanded, Speak replies toggle appears in Chat!
  await page.getByRole("button", { name: /Realtime \(Dual Voice\)/i }).click();
  await expect
    .poll(async () => (await readDbCapabilities()).capabilities.voice?.mode)
    .toBe("realtime");
  await expect(page.getByRole("button", { name: /Speak replies/i })).toBeVisible();
  await expect(page.getByRole("button", { name: /Install & wire/i }).first()).toBeVisible();

  // 4. Add Slack channel via the Linear "+ Add" menu
  await page.getByRole("button", { name: "Add", exact: true }).click();
  await page.getByRole("menuitem", { name: "Slack" }).click();
  await expect
    .poll(async () =>
      (await readDbCapabilities()).capabilities.channels.some((c) => c.kind === "slack"),
    )
    .toBe(true);

  // 5. Toggle Safety & Quality: prompt injection + IBAN redaction + verify repo processor & scorer pills active
  await page.getByLabel("Block prompt injection").check();
  await page.getByRole("button", { name: "IBAN", exact: true }).click();
  await expect
    .poll(async () => (await readDbCapabilities()).capabilities.guardrails.promptInjection)
    .toBe(true);
  await expect
    .poll(async () => (await readDbCapabilities()).capabilities.guardrails.pii)
    .toContain("iban");
  await expect(page.getByRole("button", { name: "pii-guardrail", exact: true })).toHaveAttribute(
    "data-active",
    "true",
  );
  await expect(page.getByRole("button", { name: "adac-grounding", exact: true })).toHaveAttribute(
    "data-active",
    "true",
  );

  // Capture light & dark screenshots scrolled to the Mastra Integrations + Safety & Quality sections
  await page.getByRole("heading", { name: /Safety & quality/i }).scrollIntoViewIfNeeded();
  await page.waitForTimeout(200);
  await page.screenshot({ path: resolve(screenshotDir, "studio-mastra-integrations-light.png") });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.waitForTimeout(150);
  await page.screenshot({ path: resolve(screenshotDir, "studio-mastra-integrations-dark.png") });
  await page.emulateMedia({ colorScheme: "light" });

  // 6. Clicking "Install & wire →" opens the Agents Studio Orchestrator focused on Anna with @mastra/voice-google-gemini-live pre-filled
  await page
    .getByRole("button", { name: /Install & wire/i })
    .first()
    .click();
  await expect(page.locator('textarea[name="message"]').first()).toHaveValue(
    /voice-google-gemini-live/,
  );

  // 7. Clicking "System" in Agent Detail header jumps back to System Studio
  await page.getByRole("button", { name: "System", exact: true }).last().click();
  await expect(page.locator('[data-system-node="agent:anna"]')).toBeVisible();
});
