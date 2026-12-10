import { expect } from "@playwright/test";
import { createDatabase } from "#db/client";
import type {
  ProjectAgentCapabilities,
  ProjectAgentWorkflowRunInput,
  ProjectAgentWorkflowRunResult,
  ProjectAgentWorkflowStepState,
} from "#domain/project-agents";
import {
  buildMastraClaraSnapshot,
  buildWorkflowCanvasSnapshot,
  insertStudioProject,
} from "../fixtures/agents-studio-fixtures";
import { test } from "../fixtures/browser-test";
import { browserBootstrap, mockKabiroFunctions } from "../fixtures/server-functions";
import { deleteKabiroProject, signIn } from "../support/kabiro-fixture";

test.use({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
test.setTimeout(120_000);

let database: ReturnType<typeof createDatabase>;
let userID = "";
const projects: string[] = [];

async function addProject(name: string, slug: string) {
  return insertStudioProject(database, userID, name, slug, projects);
}

type StepSpec = [
  string,
  string,
  ProjectAgentWorkflowStepState["kind"],
  ProjectAgentWorkflowStepState["status"],
  string?,
  number?,
  string?,
];

function createWorkflowRunMock() {
  const toStep = ([
    nodeId,
    label,
    kind,
    status,
    outputPreview,
    durationMs,
    suspendReason,
  ]: StepSpec): ProjectAgentWorkflowStepState => ({
    nodeId,
    label,
    kind,
    status,
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(outputPreview !== undefined ? { outputPreview } : {}),
    ...(suspendReason !== undefined ? { suspendReason } : {}),
  });
  const base: StepSpec[] = [
    ["start", "Manual run", "start", "ok", '{"amountEur":780}', 4],
    ["classify-ticket", "classify-ticket", "tool", "ok", "category=refund · 780 EUR", 26],
    ["fetch-order", "fetch-order", "tool", "ok", "Order #ORD-8912 · paid", 44],
    ["policy-lookup", "policy-advisor", "agent", "ok", "Eligible (>500 EUR requires finance)", 112],
    ["refund-branch", "Refund amount?", "branch", "ok", "Routed → > 500 EUR", 8],
  ];
  return async (
    _actorID: string,
    _projectID: string,
    input: ProjectAgentWorkflowRunInput,
  ): Promise<ProjectAgentWorkflowRunResult> => {
    const approved = input.resumeNodeId === "approval-gate" && input.resumeDecision === "approve";
    const tail: StepSpec[] = [
      approved
        ? [
            "approval-gate",
            "Billing approval",
            "suspend",
            "ok",
            "Approved: Verified by Finance",
            14,
          ]
        : [
            "approval-gate",
            "Billing approval",
            "suspend",
            "suspended",
            "Paused at suspend() gate",
            12,
            "Wait for finance sign-off",
          ],
      ["draft-reply", "draft-reply", "agent", "skipped", "Branch not taken"],
      approved
        ? ["end", "Resolved output", "end", "ok", "Approved refund of 780 EUR", 6]
        : ["end", "Resolved output", "end", "pending"],
    ];
    return {
      runId: approved ? "run-approved-1" : "run-suspended-1",
      workflowId: "customer-support",
      status: approved ? "ok" : "suspended",
      suspendedNodeId: approved ? null : "approval-gate",
      outputText: approved
        ? "Approved refund of 780 EUR and sent verified reply."
        : "Paused for human approval.",
      durationMs: approved ? 284 : 210,
      steps: [...base, ...tail].map(toStep),
    };
  };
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

test("Workflow Canvas supports tactile pill nodes, code highlighting, edge insert menu, keyboard navigation, suspend/resume run, and Trace-to-Workflow replay", async ({
  page,
}) => {
  const projectID = await addProject("Workflow Visual Project", "wf-visual");

  await mockKabiroFunctions(page, {
    projectAgents: {
      snapshot: async () => buildWorkflowCanvasSnapshot(projectID),
      runWorkflow: createWorkflowRunMock(),
    },
  });

  await page.goto(`/projects/${projectID}/agents`, { waitUntil: "domcontentloaded" });
  const nav = page.getByRole("navigation", { name: "Agents Studio" });
  await nav.getByRole("button", { name: /Workflows/i }).click();

  // 1. Node selection, agent reference badge & source code line highlighting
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

  // 2. Full-width canvas toggle + edge "+" step insertion menu
  await page
    .getByRole("button", { name: /^Code$/i })
    .last()
    .click();
  await page
    .getByRole("button", { name: /Insert step between Manual run and classify-ticket/i })
    .click();
  await expect(page.getByText(/Insert between Manual run → classify-ticket/i)).toBeVisible();
  await expect(page.getByRole("button", { name: /Trigger an agent/i })).toBeVisible();

  // 3. Keyboard ArrowRight navigation across connected workflow nodes
  await page.keyboard.press("ArrowRight");
  await expect(page.getByRole("button", { name: /^Resolved output · Output/i })).toHaveAttribute(
    "data-selected",
    "true",
  );

  // 4. Live Interactive Workflow Runner: Run -> Suspend gate -> Approve & resume -> Complete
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

  await page.getByRole("button", { name: /Approve & resume/i }).click();
  await expect(page.getByRole("button", { name: /^Resolved output · Output/i })).toHaveAttribute(
    "data-run-status",
    "ok",
  );

  // 5. Trace-to-Workflow Replay loads pre-filled input without auto-running
  await page.getByRole("button", { name: "← Studio" }).click();
  await nav.getByRole("button", { name: /Tests & Traces/ }).click();
  await page.getByRole("button", { name: /^Traces \(1\)/ }).click();
  await page.getByRole("button", { name: /Replay workflow/i }).click();
  await expect(page.getByText(/Input loaded from trace/i)).toBeVisible();
  await expect(page.getByLabel(/Test input \(JSON\)/i)).toHaveValue(/Replay VIP refund/);
  await expect(page.getByRole("button", { name: /Run workflow/i })).toBeVisible();
});

test("System Studio deep-links into Agents Studio and low/no-code Mastra integrations persist to real PostgreSQL", async ({
  page,
}) => {
  const projectID = await addProject("Mobility Portal", "mobility-portal");
  const claraID = crypto.randomUUID();
  const now = new Date().toISOString();

  await database.client`INSERT INTO kabiro.project_agent(id,project_id,slug,name,description,instructions,model_id,reasoning_effort,memory_enabled,capabilities,created_by)
    VALUES(
      ${claraID},
      ${projectID},
      'clara',
      'Clara',
      'Mobility AI assistant for site knowledge, fuel prices, traffic, and vehicle search',
      'You are Clara, the mobility portal AI assistant.',
      'gemini-3.1-flash-lite',
      'low',
      true,
      ${JSON.stringify({
        tools: ["site-knowledge", "fuel-prices"],
        voice: null,
        channels: [],
        guardrails: { pii: [], promptInjection: false, customProcessors: ["pii-guardrail"] },
        scorers: ["citation-grounding"],
        schedules: [],
        a2a: { enabled: false },
      })}::jsonb,
      ${userID}
    )`;

  async function readDbCapabilities(): Promise<{
    capabilities: ProjectAgentCapabilities;
    updatedAt: string;
  }> {
    const [row] = await database.client<
      Array<{ capabilities: ProjectAgentCapabilities; updated_at: Date | string }>
    >`SELECT capabilities, updated_at FROM kabiro.project_agent WHERE id = ${claraID}`;
    if (!row) throw new Error("Expected Clara row in PostgreSQL");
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
        return buildMastraClaraSnapshot(
          projectID,
          claraID,
          now,
          dbRow.capabilities,
          dbRow.updatedAt,
        );
      },
    },
  });

  // 1. Start in System Studio -> click Clara -> deep-link straight into Clara in Agents Studio
  await page.goto(`/projects/${projectID}/system`, { waitUntil: "domcontentloaded" });
  const claraNode = page.locator('[data-system-node="agent:clara"]');
  await expect(claraNode).toBeVisible();
  await claraNode.click();
  await expect(page.getByRole("button", { name: "Open in Agents Studio" })).toBeVisible();
  await page.getByRole("button", { name: "Open in Agents Studio" }).click();

  await expect(page.getByRole("heading", { name: "Clara", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Flow", exact: true }).click();
  await expect(page.locator('[data-agent-flow-canvas="true"]')).toBeVisible();

  // 2. Add repo tool `traffic-news` via unified "+ Add" Capabilities menu -> persisted to PostgreSQL
  await page.getByRole("button", { name: "Add", exact: true }).click();
  await page.getByRole("button", { name: /traffic-news/i }).click();
  await expect
    .poll(async () => (await readDbCapabilities()).capabilities.tools)
    .toContain("traffic-news");

  // 3. Enable Realtime (Dual Voice) via "+ Add" -> persisted & Speak replies toggle appears in Playground
  await page.getByRole("button", { name: "Add", exact: true }).click();
  await page.getByRole("button", { name: /Realtime \(Dual Voice\)/i }).click();
  await expect
    .poll(async () => (await readDbCapabilities()).capabilities.voice?.mode)
    .toBe("realtime");
  await expect(page.getByRole("button", { name: /Needs sync/i }).first()).toBeVisible();
  await page.getByRole("button", { name: "Playground", exact: true }).click();
  await expect(page.getByRole("button", { name: /Speak replies/i })).toBeVisible();
  await page.getByRole("button", { name: "Configure", exact: true }).click();

  // 4. Add Slack channel via the "+ Add" menu
  await page.getByRole("button", { name: "Add", exact: true }).click();
  await page.getByRole("button", { name: /^Slack/ }).click();
  await expect
    .poll(async () =>
      (await readDbCapabilities()).capabilities.channels.some((c) => c.kind === "slack"),
    )
    .toBe(true);

  // 5. Expand Guardrails row: toggle prompt injection + IBAN redaction & verify repo processor/scorer active
  await page.getByRole("button", { name: /Guardrails pii-guardrail/i }).click();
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
  await expect(
    page.getByRole("button", { name: "citation-grounding", exact: true }),
  ).toHaveAttribute("data-active", "true");

  // 6. "Needs sync" hands off to Orchestrator focused on Clara with @mastra/voice-google-gemini-live
  await page
    .getByRole("button", { name: /Needs sync/i })
    .first()
    .click();
  await expect(page.locator('textarea[name="message"]').first()).toHaveValue(
    /voice-google-gemini-live/,
  );

  // 7. "System" action in More menu jumps back to System Studio
  await page.getByRole("button", { name: "More agent actions", exact: true }).click();
  await page
    .getByRole("dialog", { name: "More agent actions" })
    .getByRole("button", { name: "System", exact: true })
    .click();
  await expect(page.locator('[data-system-node="agent:clara"]')).toBeVisible();
});
