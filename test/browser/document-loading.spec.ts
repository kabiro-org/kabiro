import { mkdir, writeFile } from "node:fs/promises";
import { expect } from "@playwright/test";
import { createDatabase } from "#db/client";
import { CommandError } from "../../apps/kabiro/src/shared/command-error";
import { test } from "../fixtures/browser-test";
import { mockKabiroFunctions } from "../fixtures/server-functions";
import { deleteKabiroProject, signIn } from "../support/kabiro-fixture";

let database: ReturnType<typeof createDatabase>;
let projectID = "";
test.beforeEach(async () => {
  database = createDatabase(1);
  projectID = crypto.randomUUID();
  const [administrator] = await database.client<{ id: string }[]>`
    SELECT user_id AS id FROM kabiro.account_access WHERE administrator_since IS NOT NULL LIMIT 1`;
  if (!administrator) throw new Error("Owned browser administrator is missing");
  await database.client`INSERT INTO kabiro.project
    (id,slug,name,repository_url,default_branch,actor_template_path,created_by)
    VALUES(${projectID},${`document-loading-${projectID}`},'Document loading',
      'https://example.invalid/document-loading.git','main','.kabiro/actor-template.json',
      ${administrator.id})`;
});
test.afterEach(async ({ context }) => {
  try {
    await context.close();
  } finally {
    try {
      if (projectID) await deleteKabiroProject(projectID, database);
    } finally {
      await database?.client.end();
      projectID = "";
    }
  }
});

test("the Board defers the editor, which retains editing and drafts after its lazy load", async ({
  page,
}) => {
  test.setTimeout(60_000);
  // This proof owns a document draft, not IDE or source-access compute.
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
  const assets: Array<{ path: string; encoding: string; bytes: number; cache: string }> = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("response", (response) => {
    const path = new URL(response.url()).pathname;
    if (!path.startsWith("/assets/") || !path.endsWith(".js")) return;
    const headers = response.headers();
    assets.push({
      path,
      encoding: headers["content-encoding"] ?? "identity",
      bytes: Number(headers["content-length"] ?? 0),
      cache: headers["cache-control"] ?? "",
    });
  });
  await page.setViewportSize({ width: 1440, height: 960 });
  await signIn(page);
  await expect(page.locator(".dock-avatar-trigger")).toBeVisible();
  await page.goto(`/projects/${projectID}`);
  await expect(
    page.getByRole("button", { name: "Document loading, open project menu", exact: true }),
  ).toBeVisible();
  await expect(page.getByRole("region", { name: "Ticket board", exact: true })).toBeVisible();
  expect(assets.some((asset) => asset.path.includes("/document-engine-"))).toBe(false);
  const initial = [...assets];
  const initialTiming = await page.evaluate(() =>
    (performance.getEntriesByType("resource") as PerformanceResourceTiming[])
      .filter((entry) => new URL(entry.name).pathname.startsWith("/assets/"))
      .map((entry) => ({
        path: new URL(entry.name).pathname,
        transferBytes: entry.transferSize,
        encodedBytes: entry.encodedBodySize,
        decodedBytes: entry.decodedBodySize,
      })),
  );
  await page.getByRole("button", { name: "New ticket", exact: true }).click();
  const description = page.getByRole("textbox", { name: "Ticket description", exact: true });
  await expect(description).toBeVisible();
  await description.fill("Keep this draft after lazy loading.");
  await description.press("End");
  await description.press("Enter");
  await description.pressSequentially("/hea");
  await page
    .getByRole("menu", { name: "Specification blocks", exact: true })
    .getByRole("menuitem", { name: "Heading 2", exact: true })
    .click();
  await description.pressSequentially("A heading after lazy load");
  await expect(description.locator("h2")).toHaveText("A heading after lazy load");
  expect(assets.some((asset) => asset.path.includes("/document-engine-"))).toBe(true);
  const directory = ".kabiro/test-results/document-loading";
  await mkdir(directory, { recursive: true });
  await page.screenshot({ path: `${directory}/desktop.png`, fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(description).toContainText("Keep this draft after lazy loading.");
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await page.screenshot({ path: `${directory}/narrow.png`, fullPage: true });
  await page.getByRole("button", { name: "Home", exact: true }).click();
  await page.getByRole("button", { name: "New ticket", exact: true }).click();
  await expect(description).toContainText("A heading after lazy load");
  expect(
    assets.filter((asset) => asset.bytes > 1024).every((asset) => asset.encoding === "br"),
  ).toBe(true);
  expect(assets.every((asset) => asset.cache.includes("immutable"))).toBe(true);
  expect((await page.request.get("/server/entry.js")).status()).toBe(404);
  expect(errors).toEqual([]);
  await writeFile(
    `${directory}/assets.json`,
    JSON.stringify({ initial, initialTiming, afterEditing: assets }, null, 2),
  );
});
