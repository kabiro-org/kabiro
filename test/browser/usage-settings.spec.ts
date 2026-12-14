import { mkdir } from "node:fs/promises";
import { expect } from "@playwright/test";
import { createDatabase } from "#db/client";
import { defaultExecutionPolicy, type SpendingCapOverride } from "#domain/usage";
import type { KabiroFunctionContext } from "../../apps/kabiro/src/platform/server-functions/context";
import { chooseSettingsPage, test } from "../fixtures/browser-test";
import { mockUsageFunctions } from "../fixtures/server-functions";
import { fixtureValue } from "../fixtures/value";
import { deleteKabiroProject, signIn } from "../support/kabiro-fixture";
import {
  expectNoHorizontalOverflow,
  mockUnavailableWorkspaceRuntime,
  openSettingsFromDock,
  seedBrowserProject,
  selectProjectFromMenu,
} from "./support/browser-seed";

test.use({ trace: "off" });

let projectID = "";
let projectSlug = "";
let database: ReturnType<typeof createDatabase> | undefined;
test.beforeEach(async () => {
  database = createDatabase(1);
  const email = process.env["KABIRO_ADMIN_EMAIL"] ?? "admin@kabiro.local";
  const [actor] = await database.client<{ id: string }[]>`
    SELECT id FROM auth."user" WHERE email=${email}`;
  if (!actor) throw new Error("Owned Usage fixture administrator is unavailable");
  ({ projectId: projectID, projectSlug } = await seedBrowserProject(database.client, actor.id, {
    name: "Usage transport proof",
    slugPrefix: "usage-proof",
    repositoryUrl: "https://example.invalid/owned-usage.git",
  }));
});
test.afterEach(async ({ page }) => {
  await page.close();
  try {
    if (projectID) await deleteKabiroProject(projectID, database);
  } finally {
    await database?.client.end();
    database = undefined;
    projectID = "";
    projectSlug = "";
  }
});

test("Usage settings retain exact saves, inline developer caps, breakdowns, export and responsive layout", async ({
  page,
}) => {
  test.setTimeout(60_000);
  await mockUnavailableWorkspaceRuntime(page, "Compute is outside this UI fixture.");
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const policy = defaultExecutionPolicy();
  const devID = crypto.randomUUID();
  let version = 0,
    saved = policy,
    attempt = 0,
    devCapVersion = 0;
  let devCap: SpendingCapOverride = null;
  const writes: unknown[] = [];
  const capWrites: unknown[] = [];
  const exportRequests: unknown[] = [];
  let loseResponse = false;
  const rates: Awaited<ReturnType<KabiroFunctionContext["usage"]["rates"]>>["rates"] = [];
  const rateWrites: unknown[] = [];

  const buildView: KabiroFunctionContext["usage"]["get"] = async (_actor, scopeID, month) => {
    const selectedMonth = month ?? "2026-12";
    const base = {
      selectedMonth,
      currentMonth: "2026-12",
      availableMonths: ["2026-12", "2026-11"],
      isCurrentMonth: selectedMonth === "2026-12",
      project: null,
      timezone: "UTC",
      allowed: true,
      reason: null,
      blockingKind: null,
      canExport: true,
    };
    if (scopeID) {
      expect(scopeID).toBe(projectID);
      const scopedPolicy = { ...policy, spendingUSD: 5 };
      return {
        ...base,
        totalSpend: {
          knownNanoUSD: "10000000",
          codingNanoUSD: "0",
          agentNanoUSD: "10000000",
          incomplete: false,
        },
        kabiro: scopedPolicy,
        effective: scopedPolicy,
        version: 0,
        canEdit: false,
        detailScope: "own" as const,
        scopes: [],
        projects: [],
        developers: [
          {
            kind: "user" as const,
            userID: devID,
            name: "Alice Dev",
            email: "alice@example.invalid",
            active: true,
            formerMember: false,
            knownNanoUSD: "10000000",
            codingNanoUSD: "0",
            agentNanoUSD: "10000000",
            incomplete: false,
            capOverride: null,
            capVersion: 0,
            effectiveCapUSD: 5,
            warning: false,
            blocked: false,
            steps: 1,
            input: "100",
            output: "20",
            cacheRead: "0",
            cacheWrite: "0",
          },
        ],
        allocation: { sandboxes: 0, cpuMilli: 0, memoryMiB: 0 },
        summary: [
          {
            provider: "openai",
            model: "your-exact-model",
            purpose: "research" as const,
            knownNanoUSD: "10000000",
            incomplete: false,
            steps: 1,
            input: "100",
            output: "20",
            cacheRead: "0",
            cacheWrite: "0",
          },
        ],
      };
    }
    const effectiveDevCap =
      devCap === null ? saved.defaultUserUSD : devCap.mode === "unlimited" ? null : devCap.usd;
    return {
      ...base,
      totalSpend: {
        knownNanoUSD: "810000000",
        codingNanoUSD: "800000000",
        agentNanoUSD: "10000000",
        incomplete: true,
      },
      kabiro: saved,
      effective: saved,
      version,
      canEdit: true,
      detailScope: "kabiro" as const,
      scopes: [
        {
          kind: "installation" as const,
          scope: null,
          allowed: true,
          warning: true,
          reason: null,
          capUSD: saved.spendingUSD,
          incomplete: true,
          knownNanoUSD: "810000000",
          reset: "2027-01-01T00:00:00.000Z",
        },
      ],
      projects: [
        {
          projectID,
          projectName: "Usage transport proof",
          projectSlug,
          knownNanoUSD: "810000000",
          codingNanoUSD: "800000000",
          agentNanoUSD: "10000000",
          incomplete: true,
          effectiveCapUSD: saved.spendingUSD,
          warning: false,
          blocked: false,
          steps: 3,
          input: "10100",
          output: "2020",
          cacheRead: "500",
          cacheWrite: "0",
        },
      ],
      developers: [
        {
          kind: "user" as const,
          userID: devID,
          name: "Alice Dev",
          email: "alice@example.invalid",
          active: true,
          formerMember: false,
          knownNanoUSD: "800000000",
          codingNanoUSD: "800000000",
          agentNanoUSD: "0",
          incomplete: false,
          capOverride: devCap,
          capVersion: devCapVersion,
          effectiveCapUSD: effectiveDevCap,
          warning: false,
          blocked: false,
          steps: 2,
          input: "10000",
          output: "2000",
          cacheRead: "500",
          cacheWrite: "0",
        },
        {
          kind: "automated" as const,
          userID: null,
          name: "Automated / System",
          email: null,
          active: true,
          formerMember: false,
          knownNanoUSD: "10000000",
          codingNanoUSD: "0",
          agentNanoUSD: "10000000",
          incomplete: false,
          capOverride: null,
          capVersion: 0,
          effectiveCapUSD: null,
          warning: false,
          blocked: false,
          steps: 1,
          input: "100",
          output: "20",
          cacheRead: "0",
          cacheWrite: "0",
        },
      ],
      allocation: { sandboxes: 1, cpuMilli: 500, memoryMiB: 1024 },
      summary: [
        {
          provider: "openai",
          model: "exact-coding",
          purpose: "coding" as const,
          knownNanoUSD: "800000000",
          incomplete: true,
          steps: 2,
          input: "10000",
          output: "2000",
          cacheRead: "500",
          cacheWrite: "0",
        },
      ],
    };
  };

  const fixtureUsage: KabiroFunctionContext["usage"] = {
    get: buildView,
    async set(_actor, _project, raw) {
      const input = raw as { policy: typeof policy };
      writes.push(raw);
      if (++attempt === 1) {
        loseResponse = true;
        return buildView(_actor, _project);
      }
      saved = input.policy;
      version++;
      return buildView(_actor, _project);
    },
    async setMemberCap(_actor, _project, raw) {
      const input = raw as { userID: string; cap: SpendingCapOverride };
      capWrites.push(input);
      devCap = input.cap;
      devCapVersion++;
      return buildView(_actor, _project);
    },
    async status() {
      return {
        allowed: true,
        warning: false,
        blockingKind: null,
        warningKind: null,
        reset: "2027-01-01T00:00:00.000Z",
        personal: null,
        projectMember: null,
        project: null,
        installationBlocked: false,
        installationWarning: false,
      };
    },
    async export(_actor, raw) {
      exportRequests.push(raw);
      return {
        filename: "kabiro-usage-installation-summary-2026-12.csv",
        mimeType: "text/csv;charset=utf-8",
        content: "project_id,estimated_usd\r\nproj,0.81\r\n",
        rowCount: 1,
        truncated: false,
      };
    },
    async setRate(_actor, raw) {
      const input = raw as {
        provider: string;
        model: string;
        tiers: NonNullable<(typeof rates)[number]["rate"]>["tiers"];
      };
      rateWrites.push(input);
      rates.push({
        ...input,
        version: 1,
        rate: {
          provider: input.provider,
          model: input.model,
          source: "contract",
          fetchedAt: new Date().toISOString(),
          tiers: input.tiers,
        },
      });
      return fixtureValue(rates.at(-1), "rates.at(-1)");
    },
    async rates() {
      return { rates };
    },
  };
  await mockUsageFunctions(page, fixtureUsage, () => {
    const lost = loseResponse;
    loseResponse = false;
    return lost;
  });
  await page.setViewportSize({ width: 1440, height: 960 });
  await signIn(page);
  await page.goto(`/projects/${projectID}`, { waitUntil: "domcontentloaded" });
  await expect(
    page.getByRole("button", { name: /Usage transport proof, open project menu/i }),
  ).toBeVisible();
  const navigations: string[] = [];
  page.on("framenavigated", (frame) => {
    if (frame === page.mainFrame()) navigations.push(frame.url());
  });
  await openSettingsFromDock(page);
  await chooseSettingsPage(page, "Usage & limits", "AI & Agents");
  const usage = page.getByRole("region", { name: "Usage & limits" });
  await expect(usage).toBeVisible();
  const kabiroScope = usage
    .getByRole("group", { name: "Usage scope", exact: true })
    .getByRole("button", { name: "Kabiro", exact: true });
  if (await kabiroScope.isVisible()) await kabiroScope.click();
  await expect(usage.getByText("Partial estimate.", { exact: false })).toBeVisible({
    timeout: 5000,
  });
  await expect(usage.locator("details")).toHaveCount(0);
  navigations.length = 0;
  await expect(usage.getByText("1 active Sandbox · 0.5 vCPU", { exact: false })).toBeVisible();
  await expect(usage.getByRole("region", { name: "Project usage table" })).toBeVisible();
  await expect(usage.getByRole("region", { name: "Developer usage table" })).toBeVisible();
  await expect(usage.getByText("Automated / System")).toBeVisible();

  await usage.getByRole("button", { name: "Custom", exact: true }).first().click();
  await expect(usage.getByLabel("Monthly spending cap")).toHaveValue("", { timeout: 5000 });
  await usage.getByLabel("Monthly spending cap").fill("10");
  await usage.getByRole("button", { name: /Standard/ }).click();
  await usage.getByRole("button", { name: /Balanced/ }).click();
  await usage.getByRole("button", { name: "Save changes", exact: true }).first().click();
  await expect(usage.getByRole("alert")).toBeVisible();
  await usage.getByRole("button", { name: "Retry exact save" }).first().click();
  await expect(usage.getByText("Saved. Existing work is retained.")).toBeVisible();
  expect(writes).toHaveLength(2);
  expect(writes[1]).toEqual(writes[0]);
  expect((writes[1] as { policy: typeof policy }).policy).toMatchObject({
    spendingUSD: 10,
    computeTier: "medium",
    overcommitPercent: 150,
  });

  // Inline per-developer cap edit
  await usage.getByRole("button", { name: "Edit monthly cap for Alice Dev" }).click();
  await usage.getByRole("button", { name: "Custom", exact: true }).nth(2).click();
  await usage.getByLabel("Edit monthly cap for Alice Dev").fill("7");
  await usage.getByRole("button", { name: "Save changes", exact: true }).click();
  await expect(usage.getByText("Developer spending cap saved.")).toBeVisible();
  expect(capWrites).toEqual([
    { commandID: expect.any(String), version: 0, userID: devID, cap: { mode: "usd", usd: 7 } },
  ]);

  // Export dialog
  await usage.getByRole("button", { name: "Export", exact: true }).click();
  await usage.getByText("Anonymize developers", { exact: false }).click();
  await usage.getByRole("button", { name: "Download export", exact: true }).click();
  await expect(usage.getByText("Exported 1 row(s).")).toBeVisible();
  expect(exportRequests).toEqual([
    {
      projectID: null,
      format: "csv",
      granularity: "summary",
      range: { kind: "month", month: "2026-12" },
      anonymizeDevelopers: true,
    },
  ]);
  await usage.getByRole("button", { name: "Close Export usage data", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);

  await expect(usage.getByRole("cell").filter({ hasText: "exact-coding" })).toBeVisible();
  const usageTable = usage.getByRole("region", { name: "Model usage table" });
  await usageTable.focus();
  await expect(usageTable).toBeFocused();
  expect(navigations).toEqual([]);
  await mkdir(".kabiro/test-results/usage-limits", { recursive: true });
  await page.screenshot({ path: ".kabiro/test-results/usage-limits/desktop.png" });

  await usage.getByRole("button", { name: "Contract prices", exact: true }).click();
  await usage.getByLabel("Model", { exact: true }).fill("exact-coding");
  await usage.getByLabel("Input", { exact: true }).fill("2");
  await usage.getByLabel("Output", { exact: true }).fill("10");
  await usage.getByLabel("Cache read", { exact: true }).fill("0.2");
  await usage.getByLabel("Cache write", { exact: true }).fill("0");
  await usage.getByRole("button", { name: "Add context tier" }).click();
  await usage.getByRole("button", { name: "Remove context tier" }).click();
  await usage.getByRole("button", { name: "Save contract prices", exact: true }).click();
  await expect(usage.getByText("Saved for future work.", { exact: false })).toBeVisible();
  expect(rateWrites).toHaveLength(1);

  await page.setViewportSize({ width: 390, height: 844 });
  await expect
    .poll(async () => {
      const box = await usage.getByLabel("Model", { exact: true }).boundingBox();
      return box ? box.x + box.width : Infinity;
    })
    .toBeLessThanOrEqual(390);
  await expectNoHorizontalOverflow(page, 390);
  await page.screenshot({ path: ".kabiro/test-results/usage-limits/narrow.png" });
  await usage.getByRole("button", { name: "Close Contract prices", exact: true }).click();

  await selectProjectFromMenu(page, projectSlug);
  await openSettingsFromDock(page);
  await chooseSettingsPage(page, "Usage & limits", "AI & Agents");
  const projectScope = usage
    .getByRole("group", { name: "Usage scope", exact: true })
    .getByRole("button", { name: /^Project ·/ });
  if (await projectScope.isVisible()) await projectScope.click();
  await expect(usage.getByText("Your usage · View only", { exact: false })).toBeVisible();
  await expect(usage.getByRole("button", { name: "No limit", exact: true }).first()).toBeDisabled();
  await expect(usage.getByRole("button", { name: "Save changes", exact: true })).toHaveCount(0);
  await expect(usage.getByRole("button", { name: "Contract prices", exact: true })).toHaveCount(0);
  await expect(usage.getByRole("cell", { name: "your-exact-model openai" })).toBeVisible();
  await page.screenshot({ path: ".kabiro/test-results/usage-limits/project-readonly-narrow.png" });
  await page.setViewportSize({ width: 1440, height: 960 });
  await page.screenshot({ path: ".kabiro/test-results/usage-limits/project-readonly.png" });
  expect(writes).toHaveLength(2);
  expect(rateWrites).toHaveLength(1);
  expect(errors).toEqual([]);
});
