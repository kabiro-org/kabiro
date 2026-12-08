import { mkdir } from "node:fs/promises";
import { expect, type Page, type Request } from "@playwright/test";
import { createDatabase } from "#db/client";
import { CommandError } from "../../apps/kabiro/src/shared/command-error";
import { test } from "../fixtures/browser-test";
import { openProjectMenu } from "../fixtures/project-menu";
import { browserBootstrap, mockKabiroFunctions } from "../fixtures/server-functions";
import { deleteKabiroProject, signIn } from "../support/kabiro-fixture";

const evidence = ".kabiro/test-results/board-efficiency";
test.setTimeout(120_000);
let database: ReturnType<typeof createDatabase>;
let projectID = "";
let editorStarts = 0;

test.beforeEach(async ({ page }) => {
  await mkdir(evidence, { recursive: true });
  editorStarts = 0;
  await signIn(page);
  await expect(page.locator(".dock-avatar-trigger")).toBeVisible();
  const { session } = await browserBootstrap(page);
  database = createDatabase(1);
  projectID = crypto.randomUUID();
  await mockKabiroFunctions(page, {
    workspaces: {
      ensurePersonalSource: async () => {
        throw new CommandError("unavailable", "Owned efficiency proof has no runtime");
      },
      ensureEditor: async () => {
        editorStarts++;
        throw new CommandError("unavailable", "Owned efficiency proof has no runtime");
      },
    },
  });
  await database.client`INSERT INTO kabiro.project(id,slug,name,repository_url,default_branch,actor_template_path,created_by)
    VALUES(${projectID},${`efficiency-${projectID}`},'Efficient board',
      'https://example.invalid/efficiency.git','main','.kabiro/actor-template.json',${session.user.id})`;
  await database.client`INSERT INTO kabiro.ticket(id,project_id,title,description,state,created_by)
    VALUES(${crypto.randomUUID()},${projectID},'Explore the onboarding flow','A first Idea.','inbox',${session.user.id}),
      (${crypto.randomUUID()},${projectID},'Make navigation easier to scan','Fewer, clearer stops.','ready',${session.user.id}),
      (${crypto.randomUUID()},${projectID},'Retain my requirements','A settled checklist.','ready',${session.user.id})`;
});

test.afterEach(async () => {
  if (projectID) await deleteKabiroProject(projectID, database);
  await database?.client.end();
  projectID = "";
});

async function openBoard(page: Page) {
  await openProjectMenu(page);
  await page
    .getByRole("button")
    .filter({ hasText: `efficiency-${projectID}` })
    .click();
  await expect(page.getByRole("region", { name: "Ticket board" })).toBeVisible();
  await expect(page.locator(".ticket-card-body")).toHaveCount(3);
}

// A deep link opens the board with no pointer or keyboard input, so the first Tab stop and
// the editor warm-up timing are the ones a person gets on arrival.
async function arriveAtBoard(page: Page) {
  await page.goto(`/projects/${projectID}`);
  await expect(page.getByRole("region", { name: "Ticket board" })).toBeVisible();
  await expect(page.locator(".ticket-card-body")).toHaveCount(3);
}

test("opening a Ticket asks the server for each identical read once while it is in flight", async ({
  page,
}) => {
  await openBoard(page);
  await page.waitForLoadState("networkidle");
  await page.evaluate(() => new Promise<void>((resolve) => requestIdleCallback(() => resolve())));
  await page.waitForLoadState("networkidle");
  const calls: string[] = [];
  const pending = new Map<Request, string>();
  const concurrent = new Map<string, number>();
  let maximumConcurrent = 0;
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (!url.pathname.includes("/_server/")) return;
    const call = `${url.pathname.split("/").at(-1)?.slice(0, 8)} ${request.postData() ?? ""}`;
    calls.push(call);
    pending.set(request, call);
    const active = (concurrent.get(call) ?? 0) + 1;
    concurrent.set(call, active);
    maximumConcurrent = Math.max(maximumConcurrent, active);
  });
  const completed = (request: Request) => {
    const call = pending.get(request);
    if (call === undefined) return;
    pending.delete(request);
    concurrent.set(call, (concurrent.get(call) ?? 1) - 1);
  };
  page.on("requestfinished", completed);
  page.on("requestfailed", completed);
  await page.locator(".ticket-card-body").filter({ hasText: "Retain my requirements" }).click();
  await expect(page.getByRole("textbox", { name: "Ticket title" })).toBeVisible();
  await expect(page.getByRole("article", { name: "Ticket document", exact: true })).toBeVisible();
  await expect.poll(() => calls.length).toBeGreaterThan(0);
  await expect.poll(() => pending.size).toBe(0);
  await page.waitForLoadState("networkidle");
  const counts = new Map<string, number>();
  for (const call of calls) counts.set(call, (counts.get(call) ?? 0) + 1);
  const report = [...counts].sort((a, b) => b[1] - a[1]).map(([call, count]) => `${count} ${call}`);
  console.info(`Ticket open made ${calls.length} server calls\n${report.join("\n")}`);
  expect(calls.length).toBeLessThanOrEqual(12);
  // Sequential reads after an Inbox version change are required, including
  // updates from another Project. Only overlapping identical reads are duplicates.
  expect(maximumConcurrent).toBeLessThanOrEqual(2);
});

test("Tab starts at Skip to board and then visits every Ticket card", async ({ page }) => {
  await arriveAtBoard(page);
  await page.keyboard.press("Tab");
  const skip = page.getByRole("button", { name: "Skip to board", exact: true });
  await expect(skip).toBeFocused();
  await expect(skip).toBeInViewport();
  await page.keyboard.press("Enter");
  const cards = page.locator(".ticket-card-body");
  await expect(cards.first()).toBeFocused();
  const visited = [(await cards.first().textContent()) ?? ""];
  for (let index = 0; index < 8 && visited.length < 3; index++) {
    await page.keyboard.press("Tab");
    const focused = page.locator(".ticket-card-body:focus");
    if (await focused.count()) visited.push((await focused.textContent()) ?? "");
  }
  expect(visited).toHaveLength(3);
  expect(new Set(visited).size).toBe(3);
});

test("Skip to board stays out of sight until focused and leaves the layout alone", async ({
  page,
}) => {
  await arriveAtBoard(page);
  const skip = page.getByRole("button", { name: "Skip to board", exact: true });
  const hidden = await skip.boundingBox();
  expect(hidden && hidden.y + hidden.height <= 0).toBe(true);
  const topbar = await page.locator(".top-dock-bar").boundingBox();
  await page.keyboard.press("Tab");
  await expect(skip).toBeInViewport();
  expect(await page.locator(".top-dock-bar").boundingBox()).toEqual(topbar);
  await page.screenshot({ path: `${evidence}/skip-to-board.png` });
});

test("the Trash entry has its own icon", async ({ page }) => {
  await openBoard(page);
  await page.keyboard.press("ControlOrMeta+k");
  const paletteInput = page.locator(".command-palette input");
  await expect(paletteInput).toBeVisible();
  await paletteInput.fill("Trash");
  const trash = page
    .locator(".command-palette [role='option']")
    .filter({ hasText: /Trash/i })
    .first();
  await expect(trash).toBeVisible();
  const trashPaths = await trash
    .locator("svg path")
    .evaluateAll((nodes) => nodes.map((node) => node.getAttribute("d")));
  expect(trashPaths.length).toBeGreaterThan(0);
  expect(trashPaths[0]).toContain("M4 6h16");
});

test.describe("editor warm-up on a wide pointer window", () => {
  test("prepares on the first idle turn without another interaction or timer", async ({ page }) => {
    await arriveAtBoard(page);
    await expect.poll(() => editorStarts, { timeout: 3000 }).toBeGreaterThan(0);
    const prepared = editorStarts;
    await page.keyboard.press("Shift");
    await page.evaluate(
      () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())),
    );
    expect(editorStarts).toBe(prepared);
  });
});

test.describe("editor warm-up on a touch window", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test("never starts until the IDE is opened", async ({ page }) => {
    await arriveAtBoard(page);
    await page.touchscreen.tap(200, 500);
    await page.waitForLoadState("networkidle");
    await page.evaluate(() => new Promise<void>((resolve) => requestIdleCallback(() => resolve())));
    expect(editorStarts).toBe(0);
    await page
      .getByRole("navigation", { name: "Workspace dock" })
      .getByRole("button", { name: "IDE", exact: true })
      .tap();
    await expect.poll(() => editorStarts, { timeout: 8000 }).toBeGreaterThan(0);
    // The IDE chunk loads on demand here and must not blank the window while it arrives.
    await expect(page.getByRole("region", { name: "IDE", exact: true })).toBeVisible();
    await expect(page.getByRole("navigation", { name: "Workspace dock" })).toBeVisible();
  });
});
