import { expect } from "@playwright/test";
import { test } from "../fixtures/browser-test";
import { createBrowserSession, waitTwoFrames } from "./support/browser-seed";

test.use({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
test.setTimeout(120_000);

let session: Awaited<ReturnType<typeof createBrowserSession>>;
let projectID = "";

test.beforeEach(async ({ page }) => {
  session = await createBrowserSession(page);
  await expect(page.locator(".dock-avatar-trigger")).toBeVisible();
  ({ projectId: projectID } = await session.addProject({
    name: "Cross cutting",
    slugPrefix: "cross",
    repositoryUrl: "https://example.invalid/cross.git",
    ticket: { title: "Cross cutting ticket", state: "ready" },
  }));
});

test.afterEach(async () => {
  await session?.dispose();
});

test("the tab title, icon and project selector name follow the open workspace", async ({
  page,
}) => {
  for (const [suffix, title] of [
    ["", "Cross cutting · Kabiro"],
    ["/settings", "Settings · Cross cutting · Kabiro"],
  ] as const) {
    await page.goto(`/projects/${projectID}${suffix}`);
    await expect(page).toHaveTitle(title);
  }
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  await expect(page.locator('link[rel="icon"]')).toHaveAttribute("href", "/favicon.svg");
  expect((await page.request.get("/favicon.svg")).ok()).toBe(true);
  const selector = page.getByRole("button", { name: /open project menu$/i });
  await expect(selector).toHaveAccessibleName("Cross cutting, open project menu");
  await expect(page.getByRole("button", { name: /choose settings page$/i })).toHaveCount(0);
});

test("choosing a settings page with the keyboard keeps focus on that page", async ({ page }) => {
  await page.goto(`/projects/${projectID}/settings`);
  await page.waitForSelector(".settings-layout");
  const members = page
    .locator(".settings-navigation-groups")
    .getByRole("button", { name: "Members", exact: true });
  await members.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { name: "Members", level: 2 })).toBeVisible();
  await expect(members).toBeFocused();
});

test("the account menu starts on its first action", async ({ page }) => {
  await page.goto(`/projects/${projectID}`);
  await page.locator(".dock-avatar-trigger").click();
  await expect(
    page.locator("#profile-popover").getByRole("button", { name: /^Settings/ }),
  ).toBeFocused();
});

test("loading and sync notices do not shift the layout", async ({ page }) => {
  await page.addInitScript(() => {
    const w = window as unknown as { __cls: number; __shifts: string[] };
    w.__cls = 0;
    w.__shifts = [];
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries() as unknown as {
        value: number;
        hadRecentInput: boolean;
        startTime: number;
        sources?: { node?: Element }[];
      }[])
        if (!entry.hadRecentInput) {
          w.__cls += entry.value;
          const nodes = (entry.sources ?? []).map((source) =>
            String(source.node?.className || source.node?.nodeName).slice(0, 40),
          );
          w.__shifts.push(
            `${entry.value.toFixed(4)}@${Math.round(entry.startTime)} ${nodes.join(",")}`,
          );
        }
    }).observe({ type: "layout-shift", buffered: true });
  });
  await page.goto(`/projects/${projectID}/wiki`);
  await expect(page.locator(".workspace-window:not([hidden])")).toBeVisible();
  await expect(
    page.locator(".knowledge-workspace .empty-workspace .workspace-action"),
  ).toBeVisible();
  await page.waitForLoadState("networkidle");
  await waitTwoFrames(page);
  const { cls, shifts } = await page.evaluate(() => {
    const w = window as unknown as { __cls: number; __shifts: string[] };
    return { cls: w.__cls, shifts: w.__shifts };
  });
  expect(cls, shifts.join("\n")).toBeLessThan(0.1);
});

test("forced colors keep a visible focus outline", async ({ page }) => {
  await page.emulateMedia({ forcedColors: "active" });
  await page.goto(`/projects/${projectID}`);
  const card = page.locator(".ticket-card-body").first();
  await card.focus();
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Tab");
  const outline = await card.evaluate((element) => {
    const style = getComputedStyle(element);
    return { style: style.outlineStyle, width: Number.parseFloat(style.outlineWidth) };
  });
  expect(outline.style).not.toBe("none");
  expect(outline.width).toBeGreaterThanOrEqual(2);
});

test("window close actions are at least 24 px", async ({ page }) => {
  await page.goto(`/projects/${projectID}/settings`);
  const close = page.locator(".window-close-button").first();
  await expect(close).toBeVisible();
  const size = await close.evaluate((element) => ({
    width: (element as HTMLElement).offsetWidth,
    height: (element as HTMLElement).offsetHeight,
  }));
  expect(size.width).toBeGreaterThanOrEqual(24);
  expect(size.height).toBeGreaterThanOrEqual(24);
});

test("a failed start explains itself in plain words", async ({ page }) => {
  // With SSR root bootstrap, the HTML document already hydrates session data on the server;
  // aborting both client RPCs and the lazy authenticated desktop bundle exercises the
  // start-time Errored/OpeningFallback recovery screen without reloading in a loop.
  await page.addInitScript(() => {
    window.sessionStorage.setItem("kabiro:chunk-reload", String(Date.now()));
  });
  await page.route("**/*", (route) => {
    const request = route.request();
    const isDesktopChunk = /\/assets\/kabiro-[^/]+\.js$/.test(new URL(request.url()).pathname);
    return ["fetch", "xhr"].includes(request.resourceType()) || isDesktopChunk
      ? route.abort("failed")
      : route.continue();
  });
  await page.goto(`/projects/${projectID}`);
  await expect(page.getByRole("alert")).toContainText("could not reach the server");
  await expect(page.getByText(/failed to fetch/i)).toHaveCount(0);
  await expect(page.getByRole("status")).toContainText("Reconnecting automatically");
  await expect(page.getByRole("heading", { level: 1, name: "Kabiro" })).toBeAttached();
});

test("choosing a page from the compact settings menu leaves focus on the title button", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/projects/${projectID}/settings`);
  await page.waitForSelector(".settings-layout");
  const trigger = page.locator(".settings-content .workspace-navigation-trigger:visible").first();
  const onTitleButton = () =>
    page.evaluate(() =>
      Boolean(document.activeElement?.classList.contains("workspace-navigation-trigger")),
    );
  for (const [name, panelSelector] of [
    ["Environments", ".environment-settings"],
    ["Members", ".access-settings"],
  ] as const) {
    await trigger.focus();
    await page.keyboard.press("Enter");
    await page
      .locator(".settings-navigation-groups")
      .getByRole("button", { name, exact: true })
      .focus();
    await page.keyboard.press("Enter");
    await expect.poll(onTitleButton).toBe(true);
    await expect(page.locator(panelSelector)).toBeVisible();
    await expect(page.locator(".settings-content [aria-busy='true']")).toHaveCount(0);
    await expect(trigger).toContainText(name);
    await page.waitForLoadState("networkidle");
    await waitTwoFrames(page);
    await expect.poll(onTitleButton).toBe(true);
  }
});

test("routine loading progress overlays the Board without moving it", async ({ page }) => {
  await page.route("**/api/events/invalidation", () => {});
  await page.goto(`/projects/${projectID}`);
  const board = page.locator(".kanban-desktop");
  await expect(board).toBeVisible();
  const before = await board.boundingBox();
  const notice = page.locator(".desktop-notices .sync-notice");
  await expect(notice).toHaveText(/Loading shared work|Connecting to shared updates/, {
    timeout: 15_000,
  });
  await expect.poll(async () => (await notice.boundingBox())?.y ?? 0).toBeGreaterThan(450);
  await waitTwoFrames(page);
  expect((await board.boundingBox())?.y).toBe(before?.y);
  expect((await notice.boundingBox())?.y).toBeGreaterThan(450);
});

test("going offline on the Inbox says so and recovers", async ({ page, context }) => {
  await page.goto("/inbox");
  await expect(page.locator(".workspace-window:not([hidden])")).toBeVisible();
  await context.setOffline(true);
  const notice = page.getByRole("status", { name: "Shared work sync" });
  await expect(notice).toContainText("You're offline");
  await context.setOffline(false);
  await expect(notice).toBeHidden({ timeout: 30_000 });
});
