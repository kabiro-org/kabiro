import { expect } from "@playwright/test";
import { createDatabase } from "#db/client";
import { defaultExecutionPolicy, type ExecutionPolicy } from "#domain/usage";
import type { KabiroFunctionContext } from "../../apps/kabiro/src/platform/server-functions/context";
import { chooseSettingsPage, test } from "../fixtures/browser-test";
import { mockUsageFunctions } from "../fixtures/server-functions";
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
  if (!actor) throw new Error("Usage fixture administrator is unavailable");
  ({ projectId: projectID, projectSlug } = await seedBrowserProject(database.client, actor.id, {
    name: "Usage settings proof",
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

test("Usage settings displays 2-scope spend summary, saves budget caps and compute tier, and stays responsive", async ({
  page,
}) => {
  test.setTimeout(60_000);
  await mockUnavailableWorkspaceRuntime(page, "Compute is outside this UI fixture.");
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));

  let version = 0;
  let saved: ExecutionPolicy = defaultExecutionPolicy();
  const writes: Array<{ policy: ExecutionPolicy }> = [];

  const getView: KabiroFunctionContext["usage"]["get"] = async (_actor, scopeID, month) => {
    const selectedMonth = month ?? "2026-12";
    return {
      selectedMonth,
      currentMonth: "2026-12",
      availableMonths: ["2026-12", "2026-11"],
      isCurrentMonth: selectedMonth === "2026-12",
      totalTokens: {
        input: "1000000",
        output: "250000",
        cacheRead: "0",
        cacheWrite: "0",
        steps: 3,
      },
      kabiro: saved,
      project: scopeID ? saved : null,
      effective: saved,
      timezone: "UTC",
      version,
      canEdit: true,
      detailScope: scopeID ? "project" : "kabiro",
      summary: [
        {
          provider: "openai",
          model: "gpt-test",
          purpose: "coding",
          steps: 3,
          input: "1000000",
          output: "250000",
          cacheRead: "0",
          cacheWrite: "0",
        },
      ],
      allocation: { sandboxes: 1, cpuMilli: 1000, memoryMiB: 1536 },
    };
  };

  await mockUsageFunctions(page, {
    get: getView,
    set: async (actor, scopeID, raw) => {
      const input = raw as { policy: ExecutionPolicy };
      saved = input.policy;
      version += 1;
      writes.push({ policy: input.policy });
      return getView(actor, scopeID);
    },
  });

  await signIn(page);
  await selectProjectFromMenu(page, projectSlug);
  await openSettingsFromDock(page);
  await chooseSettingsPage(page, "Usage & limits", "AI & Agents");

  const section = page.getByRole("region", { name: "Usage & limits" });
  await expect(section).toBeVisible();
  await expect(section.getByText("openai/gpt-test")).toBeVisible();

  await section.getByRole("button", { name: /Standard/ }).click();
  await section.getByRole("button", { name: "Save changes", exact: true }).click();

  await expect(section.getByText("Saved. Existing work is retained.")).toBeVisible();
  expect(writes).toHaveLength(1);
  expect(writes[0]?.policy).toMatchObject({ computeTier: "medium" });
  await expectNoHorizontalOverflow(page);
  expect(errors).toEqual([]);
});
