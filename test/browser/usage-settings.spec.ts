import { mkdir } from "node:fs/promises";
import { expect } from "@playwright/test";
import { createDatabase } from "#db/client";
import { defaultExecutionPolicy } from "#domain/conversation/execution-policy";
import { CommandError } from "../../apps/kabiro/src/shared/command-error";
import type { KabiroFunctionContext } from "../../apps/kabiro/src/platform/server-functions/context";
import { test } from "../fixtures/browser-test";
import { openProjectMenu } from "../fixtures/project-menu";
import { mockKabiroFunctions, mockUsageFunctions } from "../fixtures/server-functions";
import { chooseSettingsPage } from "../fixtures/settings-navigation";
import { fixtureValue } from "../fixtures/value";
import { deleteKabiroProject, signIn } from "../support/kabiro-fixture";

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
  projectID = crypto.randomUUID();
  projectSlug = `usage-proof-${projectID.slice(0, 8)}`;
  await database.client`INSERT INTO kabiro.project(id,slug,name,repository_url,default_branch,actor_template_path,created_by)
    VALUES(${projectID},${projectSlug},'Usage transport proof','https://example.invalid/owned-usage.git',
      'main','.kabiro/actor-template.json',${actor.id})`;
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

test("Usage settings retain exact saves and show truthful totals, prices and measurements at desktop and narrow widths", async ({
  page,
}) => {
  test.setTimeout(60_000);
  await mockKabiroFunctions(page, {
    workspaces: {
      ensurePersonalSource: async () => {
        throw new CommandError("unavailable", "Compute is outside this UI fixture.");
      },
      ensureEditor: async () => {
        throw new CommandError("unavailable", "Compute is outside this UI fixture.");
      },
    },
  });
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const policy = defaultExecutionPolicy();
  let version = 0,
    saved = policy,
    attempt = 0;
  const writes: unknown[] = [];
  let loseResponse = false;
  const rates: Awaited<ReturnType<KabiroFunctionContext["usage"]["rates"]>>["rates"] = [];
  const rateWrites: unknown[] = [];
  const fixtureUsage: KabiroFunctionContext["usage"] = {
    async set(_actor, _project, raw) {
      const input = raw as { policy: typeof policy };
      writes.push(raw);
      if (++attempt === 1) {
        loseResponse = true;
        return;
      }
      saved = input.policy;
      version++;
    },
    async get(_actor, scopeID) {
      if (scopeID) {
        expect(scopeID).toBe(projectID);
        return {
          kabiro: { ...policy, codingUSD: 5 },
          project: null,
          effective: { ...policy, codingUSD: 5 },
          version: 0,
          timezone: "UTC",
          canEdit: false,
          allowed: true,
          reason: null,
          detailScope: "own",
          scopes: [],
          allocation: { sandboxes: 0, cpuMilli: 0, memoryMiB: 0 },
          projectAgentTotal: { knownNanoUSD: "10000000", incomplete: false },
          summary: [
            {
              provider: "openai",
              model: "your-exact-model",
              purpose: "research",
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
      return {
        kabiro: saved,
        project: null,
        effective: saved,
        version,
        timezone: "UTC",
        canEdit: true,
        allowed: true,
        reason: null,
        scopes: [
          {
            scope: null,
            allowed: true,
            warning: true,
            reason: null,
            incomplete: true,
            knownNanoUSD: "800000000",
            reset: "2026-11-01T00:00:00.000Z",
          },
        ],
        projectAgentTotal: { knownNanoUSD: "10000000", incomplete: false },
        detailScope: "kabiro",
        allocation: { sandboxes: 1, cpuMilli: 500, memoryMiB: 1024 },
        summary: [
          {
            provider: "openai",
            model: "exact-coding",
            purpose: "coding",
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
    },
    async compute(_actor, scopeID) {
      return {
        hasMore: false,
        observations: scopeID
          ? []
          : [
              {
                id: crypto.randomUUID(),
                kind: "development",
                startedAt: new Date().toISOString(),
                timestamp: new Date().toISOString(),
                status: "stale",
                cpuMilli: 150,
                memoryMiB: 384,
              },
            ],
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
  await page.locator(".dock-avatar-trigger").click();
  await page
    .locator("#profile-popover")
    .getByRole("button", { name: /Settings/ })
    .click();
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
  await expect(usage.getByText("Stale ·", { exact: false })).toBeVisible();
  await expect(usage.getByText("1 active Sandbox · 0.5 vCPU", { exact: false })).toBeVisible();
  await expect(usage.locator(".usage-observations .usage-label")).toHaveText("development");
  await expect(usage.locator(".usage-observations .usage-label")).toHaveCSS(
    "text-transform",
    "capitalize",
  );
  await usage.getByRole("button", { name: "Custom", exact: true }).first().click();
  await expect(usage.getByLabel("Monthly Coding allowance")).toHaveValue("", { timeout: 5000 });
  await usage.getByLabel("Monthly Coding allowance").fill("1");
  await usage.getByRole("button", { name: /Standard/ }).click();
  await usage.getByRole("button", { name: /Balanced/ }).click();
  await usage.getByRole("button", { name: "Save changes", exact: true }).first().click();
  await expect(usage.getByRole("alert")).toBeVisible();
  await usage.getByRole("button", { name: "Retry exact save" }).first().click();
  await expect(usage.getByText("Saved. Existing work is retained.")).toBeVisible();
  expect(writes).toHaveLength(2);
  expect(writes[1]).toEqual(writes[0]);
  expect((writes[1] as { policy: typeof policy }).policy).toMatchObject({
    codingUSD: 1,
    computeTier: "medium",
    overcommitPercent: 150,
  });
  await expect(usage.getByRole("button", { name: /Standard/ })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(usage.getByRole("button", { name: /Balanced/ })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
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
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  for (const control of await usage.locator("dialog[open] input, dialog[open] button").all()) {
    const box = await control.boundingBox();
    if (!box) continue;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(390);
  }
  await expect(
    usage.getByRole("button", { name: "Save contract prices", exact: true }),
  ).toBeVisible();
  await page.screenshot({ path: ".kabiro/test-results/usage-limits/narrow.png" });
  await usage.getByRole("button", { name: "Close Contract prices", exact: true }).click();
  await openProjectMenu(page);
  await page
    .getByRole("region", { name: "Projects", exact: true })
    .getByRole("button")
    .filter({ hasText: projectSlug })
    .click();
  await page.locator(".dock-avatar-trigger").click();
  await page
    .locator("#profile-popover")
    .getByRole("button", { name: /Settings/ })
    .click();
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
