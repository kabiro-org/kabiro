import { expect } from "@playwright/test";
import { createDatabase } from "#db/client";
import {
  defaultExecutionPolicy,
  type ExecutionPolicy,
} from "#domain/conversation/execution-policy";
import type { EnvironmentSettingsView, EnvironmentWrite } from "#domain/project/environment";
import type { ReleaseSettingsView } from "#domain/project/release";
import { CommandError } from "../../apps/kabiro/src/shared/command-error";
import type { KabiroFunctionContext } from "../../apps/kabiro/src/platform/server-functions/context";
import { test } from "../fixtures/browser-test";
import { openProjectMenu } from "../fixtures/project-menu";
import { browserBootstrap, mockKabiroFunctions } from "../fixtures/server-functions";
import { chooseSettingsPage } from "../fixtures/settings-navigation";
import { deleteKabiroProject, signIn } from "../support/kabiro-fixture";

test.use({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
test.setTimeout(120_000);

let database: ReturnType<typeof createDatabase> | undefined;
let userID = "";
const createdProjects: string[] = [];

async function addProject(name: string, slug: string) {
  if (!database) throw new Error("Database not initialized");
  const id = crypto.randomUUID();
  createdProjects.push(id);
  await database.client`
    INSERT INTO kabiro.project(
      id, slug, name, repository_url, default_branch, actor_template_path, created_by, desktop_background_key
    ) VALUES (
      ${id}, ${`${slug}-${id.slice(0, 8)}`}, ${name},
      'https://example.invalid/inline-devex.git', 'main', '.kabiro/actor-template.json',
      ${userID}, 'seaport-at-sunrise'
    )
  `;
  return id;
}

test.beforeEach(async ({ page }) => {
  await signIn(page);
  userID = (await browserBootstrap(page)).session.user.id;
  database = createDatabase(1);
});

test.afterEach(async ({ page }) => {
  await page.close();
  try {
    for (const projectID of createdProjects.splice(0)) {
      await deleteKabiroProject(projectID, database);
    }
  } finally {
    await database?.client.end();
    database = undefined;
  }
});

test("Environments, Usage compute tiers, and Releases settings use inline controls without blocking modal popups", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));

  const projectName = "Inline DevEx Proof";
  const projectID = await addProject(projectName, "inline-devex");
  const slugPrefix = `inline-devex-${projectID.slice(0, 8)}`;

  // Mutable state for mocked Environments, Usage, and Releases server functions.
  let envVersion = 0;
  let savedEnvVars: EnvironmentSettingsView["variables"] = [];
  const envWrites: EnvironmentWrite[] = [];

  let usageVersion = 0;
  let savedPolicy: ExecutionPolicy = defaultExecutionPolicy();
  const usageWrites: Array<{ policy: ExecutionPolicy }> = [];

  const candidateSHA = "c".repeat(40);
  const releaseWrites: Array<{ version: string; commitSHA: string; notes: string }> = [];
  let releaseView: ReleaseSettingsView = {
    canPublish: true,
    canManageAccess: false,
    configured: true,
    candidateSHA,
    lastVersion: "1.0.0",
    suggestions: { patch: "1.0.1", minor: "1.1.0", major: "2.0.0" },
    repositoryURL: "https://forge.test/org/inline-devex.git",
    registryURL: "https://registry.test",
    packageOwner: "org",
    contract: null,
    configurationError: null,
    releases: [],
    access: [],
  };

  const usageFixture: KabiroFunctionContext["usage"] = {
    async get() {
      return {
        kabiro: savedPolicy,
        project: savedPolicy,
        effective: savedPolicy,
        version: usageVersion,
        timezone: "UTC",
        canEdit: true,
        allowed: true,
        reason: null,
        detailScope: "project",
        scopes: [
          {
            scope: projectID,
            allowed: true,
            warning: false,
            reason: null,
            incomplete: false,
            knownNanoUSD: "0",
            reset: "2026-12-31T00:00:00.000Z",
          },
        ],
        allocation: { sandboxes: 0, cpuMilli: 0, memoryMiB: 0 },
        projectAgentTotal: { knownNanoUSD: "0", incomplete: false },
        summary: [],
      };
    },
    async compute() {
      return { hasMore: false, observations: [] };
    },
    async set(_actor, _scope, raw) {
      const input = raw as { policy: ExecutionPolicy };
      usageWrites.push({ policy: input.policy });
      savedPolicy = input.policy;
      usageVersion += 1;
    },
    async rates() {
      return { rates: [] };
    },
    async setRate() {
      throw new CommandError("unavailable", "Unused in inline devex spec");
    },
  };

  await mockKabiroFunctions(page, {
    workspaces: {
      ensurePersonalSource: async () => {
        throw new CommandError("unavailable", "Compute is outside this UI fixture.");
      },
      ensureEditor: async () => {
        throw new CommandError("unavailable", "Compute is outside this UI fixture.");
      },
    },
    environments: {
      get: async (targetProjectID, _actor, scope) => {
        expect(targetProjectID).toBe(projectID);
        return {
          environment: scope,
          version: envVersion,
          canManage: true,
          storeConfigured: true,
          pending: false,
          pendingCommandID: null,
          variables: savedEnvVars,
        };
      },
      save: async (targetProjectID, _actor, scope, input) => {
        expect(targetProjectID).toBe(projectID);
        envWrites.push(input);
        savedEnvVars = input.variables.map(({ value: _value, ...meta }) => meta);
        envVersion += 1;
        return {
          environment: scope,
          version: envVersion,
          canManage: true,
          storeConfigured: true,
          pending: false,
          pendingCommandID: null,
          variables: savedEnvVars,
        };
      },
    },
    usage: usageFixture,
    releases: {
      view: async (_actor, targetProjectID) => {
        expect(targetProjectID).toBe(projectID);
        return structuredClone(releaseView);
      },
      publish: async (_actor, targetProjectID, input) => {
        expect(targetProjectID).toBe(projectID);
        const releaseID = crypto.randomUUID();
        releaseWrites.push({
          version: input.version,
          commitSHA: input.commitSHA,
          notes: input.notes,
        });
        releaseView = {
          ...releaseView,
          lastVersion: input.version,
          releases: [
            {
              id: releaseID,
              version: input.version,
              commitSHA: input.commitSHA,
              state: "pending",
              notes: input.notes,
              createdAt: new Date().toISOString(),
              publishedAt: null,
              endedAt: null,
              runURL: null,
              releaseURL: null,
              failure: null,
              artifacts: [],
            },
          ],
        };
        return { id: releaseID };
      },
    },
  });

  await openProjectMenu(page);
  await page
    .getByRole("region", { name: "Projects", exact: true })
    .getByRole("button")
    .filter({ hasText: slugPrefix })
    .click();
  await expect(page.getByRole("region", { name: "Ticket board" })).toBeVisible();

  // Open Settings workspace.
  await page.locator(".dock-avatar-trigger").click();
  await page
    .locator("#profile-popover")
    .getByRole("button", { name: /Settings/ })
    .click();

  // 1. Environments settings: inline quick-add, inline row editing, and inline .env import panel.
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

  await envSection.getByRole("button", { name: "Import .env", exact: true }).click();
  const importPanel = envSection.getByRole("group", { name: "Import environment variables" });
  await expect(importPanel).toBeVisible();
  await expect(page.locator('[role="dialog"]')).toHaveCount(0);
  await importPanel
    .getByLabel("Paste environment variables")
    .fill("LOG_LEVEL=debug\nFEATURE_FLAG=on");
  await importPanel.getByRole("button", { name: "Preview import", exact: true }).click();
  await expect(importPanel.getByText("LOG_LEVEL, FEATURE_FLAG · values hidden")).toBeVisible();
  await importPanel.getByRole("button", { name: "Apply to draft", exact: true }).click();
  await expect(envSection.getByRole("article", { name: "LOG_LEVEL" })).toBeVisible();
  await expect(envSection.getByRole("article", { name: "FEATURE_FLAG" })).toBeVisible();

  await envSection.getByRole("button", { name: "Save environment", exact: true }).click();
  await expect(
    envSection.getByText("Saved. Restart running workspaces to apply runtime variable changes."),
  ).toBeVisible();
  expect(envWrites).toHaveLength(1);
  expect(envWrites[0]?.variables.map((item) => item.name).sort()).toEqual([
    "FEATURE_FLAG",
    "LOG_LEVEL",
    "STRIPE_KEY",
  ]);

  // 2. Usage settings: inline spending cap presets & Project Compute Tier selector (zero modals).
  await chooseSettingsPage(page, "Usage & limits", "AI & Agents");
  const usageSection = page.getByRole("region", { name: "Usage & limits" });
  await expect(usageSection).toBeVisible();

  await usageSection.getByRole("button", { name: "$200", exact: true }).click();
  await expect(usageSection.getByRole("button", { name: "$200", exact: true })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await usageSection.getByRole("button", { name: "Custom", exact: true }).first().click();
  await expect(usageSection.getByLabel("Monthly Coding allowance")).toBeVisible();
  await usageSection.getByRole("button", { name: "$500", exact: true }).click();

  const tierGroup = usageSection.getByRole("group", { name: "Workspace size" });
  await expect(tierGroup.getByRole("button", { name: /Lean/ })).toBeVisible();
  await expect(tierGroup.getByRole("button", { name: /Standard/ })).toBeVisible();
  await expect(tierGroup.getByRole("button", { name: /Performance/ })).toBeVisible();
  await tierGroup.getByRole("button", { name: /Performance/ }).click();
  await expect(tierGroup.getByRole("button", { name: /Performance/ })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await usageSection.getByRole("button", { name: /High density/ }).click();
  await usageSection.getByRole("button", { name: "5", exact: true }).click();
  await expect(page.locator('[role="dialog"]')).toHaveCount(0);

  await usageSection.getByRole("button", { name: "Save changes", exact: true }).first().click();
  await expect(usageSection.getByText("Saved. Existing work is retained.")).toBeVisible();
  expect(usageWrites).toHaveLength(1);
  expect(usageWrites[0]?.policy).toMatchObject({
    codingUSD: 500,
    computeTier: "large",
    overcommitPercent: 200,
    sandboxes: 5,
  });

  // 3. Releases settings inside System Studio: inline publish form & inline confirmation (zero modals).
  await page.goto(`/projects/${projectID}/system`, { waitUntil: "domcontentloaded" });
  await page
    .getByRole("navigation", { name: "System studio navigation" })
    .getByRole("button", { name: /Releases/ })
    .click();

  const releaseSection = page.getByRole("region", { name: "Project releases" });
  await expect(releaseSection).toBeVisible();
  await releaseSection.getByRole("button", { name: "Publish release", exact: true }).click();
  await expect(page.locator('[role="dialog"]')).toHaveCount(0);

  await releaseSection.getByRole("button", { name: "Minor 1.1.0", exact: true }).click();
  await expect(releaseSection.getByLabel("Version", { exact: true })).toHaveValue("1.1.0");
  await releaseSection.getByLabel(/Release notes/).fill("Inline release controls proof.");
  await releaseSection.getByRole("button", { name: "Review publication", exact: true }).click();

  await expect(releaseSection.getByText("Publish 1.1.0?")).toBeVisible();
  await expect(page.locator('[role="dialog"]')).toHaveCount(0);
  await releaseSection.getByRole("button", { name: "Publish version 1.1.0", exact: true }).click();

  await expect(releaseSection.getByText(/Publication requested\./)).toBeVisible();
  expect(releaseWrites).toEqual([
    {
      version: "1.1.0",
      commitSHA: candidateSHA,
      notes: "Inline release controls proof.",
    },
  ]);
  expect(errors).toEqual([]);
});
