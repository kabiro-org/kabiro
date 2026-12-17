import { expect } from "@playwright/test";
import { openProjectMenu, test } from "../fixtures/browser-test";
import { signIn } from "../fixtures/kabiro-fixture";
import {
  createBrowserSession,
  expectNoHorizontalOverflow,
  openSettingsFromDock,
} from "./support/browser-seed";

test.use({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
test.setTimeout(120_000);

let session: Awaited<ReturnType<typeof createBrowserSession>>;

test.beforeEach(async ({ page }) => {
  session = await createBrowserSession(page, {
    projectDefaults: {
      repositoryUrl: "https://example.invalid/desktop.git",
      desktopBackgroundKey: "seaport-at-sunrise",
    },
  });
});

test.afterEach(async () => {
  await session?.dispose();
});

test("Top Dock, curated backgrounds, Orchestrator chat, tiled Ticket split, and Settings", async ({
  page,
}) => {
  const { projectId, projectSlug } = await session.addProject({
    name: "Renaissance workspace",
    slugPrefix: "visual",
    ticket: {
      title: "Refine the project atlas",
      description: "Keep the workspace calm while implementation stays inspectable.",
      state: "in-progress",
    },
  });

  await page.goto(`/projects/${projectId}`);
  await expect(page.getByRole("region", { name: "Ticket board" })).toBeVisible();
  await expect(page).toHaveTitle("Renaissance workspace · Kabiro");

  const dock = page.getByRole("navigation", { name: "Workspace dock" });
  await expect(dock).toBeVisible();
  await expect(dock.getByRole("button", { name: /^Home/ })).toHaveAttribute("data-active", "true");

  // Project menu selection
  await openProjectMenu(page);
  await expect(page.getByRole("button").filter({ hasText: projectSlug })).toBeVisible();
  await page.getByRole("button").filter({ hasText: projectSlug }).click();

  // Four-stage board lanes and ticket card
  for (const lane of ["Ideas", "Specs", "Building", "Review"]) {
    await expect(page.getByText(lane, { exact: true })).toBeVisible();
  }
  await expect(
    page.getByRole("region", { name: "Building" }).getByText("Refine the project atlas"),
  ).toBeVisible();

  // Curated wallpaper switching via profile menu persists across reload
  await page.locator(".dock-avatar-trigger").click();
  await Promise.all([
    page.waitForResponse((res) => res.url().includes("/_server/") && res.status() === 200),
    page
      .locator("#profile-popover")
      .getByRole("button", { name: /The Harvesters/ })
      .click(),
  ]);
  await expect(page.locator("main.kabiro-desktop")).toHaveAttribute(
    "data-background",
    "the-harvesters",
  );
  await page.reload();
  await expect(page.locator("main.kabiro-desktop")).toHaveAttribute(
    "data-background",
    "the-harvesters",
  );

  // Orchestrator chat toggle hides floating home composer
  await page.locator(".dock-orchestrator-button").click();
  await expect(page.getByRole("region", { name: "Orchestrator chat" })).toBeVisible();
  await expect(page.locator(".home-bottom-composer-dock")).toHaveCount(0);
  await page.locator(".dock-orchestrator-button").click();
  await expect(page.locator(".stage-pane-chat")).toBeHidden();

  // Open Ticket spec, then split with Chat and switch to Ticket thread
  await page
    .getByRole("region", { name: "Ticket board" })
    .getByRole("button", { name: /Refine the project atlas/ })
    .click();
  await expect(page.getByRole("article", { name: "Ticket document", exact: true })).toBeVisible();
  await page.locator(".dock-orchestrator-button").click();
  await expect(page.locator(".chat-composer-context-strip.is-viewing")).toBeVisible();
  await page.locator(".chat-composer-context-switch").click();
  await expect(page.locator(".chat-header-back")).toBeVisible();
  await expect(page.getByRole("separator", { name: /Resize/i })).toBeVisible();

  // Close Chat and Ticket back to Home board
  await page.locator(".dock-orchestrator-button").click();
  await expect(page.locator(".stage-pane-chat")).toBeHidden();
  await page.getByRole("button", { name: "Close Ticket", exact: true }).click();
  await expect(page.getByRole("region", { name: "Ticket board" })).toBeVisible();

  // Settings window and route title
  await openSettingsFromDock(page);
  await expect(page.locator(".workspace-window-settings")).toBeVisible();
  await expect(page).toHaveTitle("Settings · Kabiro");
});

test("unavailable links show a notice without leaving a blank window, and narrow viewports stay overflow-free", async ({
  page,
}) => {
  const { projectId } = await session.addProject({
    name: "Shell states",
    slugPrefix: "shell-states",
    ticket: { title: "Narrow check ticket", state: "ready" },
  });

  await page.goto(`/projects/${projectId}/tickets/${crypto.randomUUID()}`);
  await expect(
    page
      .locator(".desktop-notices")
      .getByText("This link is unavailable. You may not have access, or the item was removed.", {
        exact: true,
      }),
  ).toBeVisible();
  await expect(page.locator(".workspace-window-ticket")).toBeHidden();

  // Narrow viewport board & Wiki without horizontal overflow
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/projects/${projectId}`);
  await expect(page.getByRole("region", { name: "Ticket board" })).toBeVisible();
  await expectNoHorizontalOverflow(page);

  await page.getByRole("button", { name: "Wiki", exact: true }).click();
  await expect(page.locator(".workspace-window-knowledge")).toBeVisible();
  await expectNoHorizontalOverflow(page);
});

test("sign-in failure stays visible inside a compact viewport", async ({ page }) => {
  await page.context().clearCookies();
  await page.setViewportSize({ width: 390, height: 520 });
  await page.goto("/");
  await page.getByLabel("Email", { exact: true }).fill("nobody@kabiro.local");
  await page.getByLabel("Password", { exact: true }).fill("not-the-right-password-1234");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("alert")).toBeInViewport();
  await signIn(page);
  await expect(page.getByRole("region", { name: "Ticket board" })).toBeVisible();
});
