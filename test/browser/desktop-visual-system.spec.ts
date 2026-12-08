import { mkdir } from "node:fs/promises";
import { expect, type Page } from "@playwright/test";
import { createDatabase } from "#db/client";
import { CommandError } from "../../apps/kabiro/src/shared/command-error";
import { test } from "../fixtures/browser-test";
import { openProjectMenu } from "../fixtures/project-menu";
import { mockKabiroFunctions } from "../fixtures/server-functions";
import { deleteKabiroProject } from "../support/kabiro-fixture";
import { luminance } from "../support/visual-contrast";

const email = process.env["KABIRO_ADMIN_EMAIL"] ?? "admin@kabiro.local";
const password = process.env["KABIRO_ADMIN_PASSWORD"] ?? "kabiro-local-password";
const userID = "01994a7d-0000-7000-8000-000000000001";
const evidenceDirectory = ".kabiro/test-results/desktop-system";
const coreFlowEvidenceDirectory = evidenceDirectory;

let database: ReturnType<typeof createDatabase> | undefined;
let projectID = "";
let projectSlug = "";

async function readProjectBackground() {
  if (!database) throw new Error("Database was not initialized");
  const [value] = await database.client<{ key: string }[]>`
    SELECT desktop_background_key AS key
    FROM kabiro.project WHERE id = ${projectID}
  `;
  return value;
}

async function selectBackground(page: Page, key: string, label: string) {
  if (!(await page.locator(".wallpaper-menu").isVisible())) {
    await page.keyboard.press("Control+k");
    await page.getByRole("option", { name: /Change wallpaper/ }).click();
  }
  if (!(await page.locator("button.background-option").filter({ hasText: label }).isVisible())) {
    await page.getByRole("button", { name: "Show all 6 backgrounds" }).click();
  }
  await page.getByRole("button").filter({ hasText: label }).click();
  await expect(page.locator("main.kabiro-desktop")).toHaveAttribute("data-background", key);
  await expect.poll(async () => (await readProjectBackground())?.key).toBe(key);
  await expect(page.locator(".background-picker")).toHaveAttribute("aria-busy", "false");
  const colors = await page.locator("main.kabiro-desktop").evaluate((element) => {
    const style = getComputedStyle(element);
    return {
      accent: style.getPropertyValue("--color-river-deep").trim(),
      inverse: style.getPropertyValue("--color-ink-inverse").trim(),
      surface: style.getPropertyValue("--surface-rgb").trim(),
      muted: style.getPropertyValue("--color-ink-muted").trim(),
      alpha: Number(style.getPropertyValue("--material-window").match(/\/\s*([\d.]+)%/)?.[1]) / 100,
    };
  });
  const hex = (value: string) =>
    [1, 3, 5].map((offset) => Number.parseInt(value.slice(offset, offset + 2), 16));
  expect(colors.accent).toBe(
    {
      "seaport-at-sunrise": "#3f5e63",
      "the-harvesters": "#70552e",
      "vesuvius-from-portici": "#59596e",
    }[key],
  );
  expect(
    (luminance(hex(colors.inverse)) + 0.05) / (luminance(hex(colors.accent)) + 0.05),
  ).toBeGreaterThanOrEqual(4.5);
  const darkestSurface = colors.surface.split(" ").map((value) => Number(value) * colors.alpha);
  expect(
    (luminance(darkestSurface) + 0.05) / (luminance(hex(colors.muted)) + 0.05),
  ).toBeGreaterThanOrEqual(4.5);
}

async function signIn(page: Page) {
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("region", { name: "Ticket board" })).toBeVisible();
}

test.beforeEach(async ({ page }) => {
  await mkdir(evidenceDirectory, { recursive: true });
  await mkdir(coreFlowEvidenceDirectory, { recursive: true });
  database = createDatabase(1);
  projectID = crypto.randomUUID();
  projectSlug = `visual-${projectID.slice(0, 8)}`;
  await mockKabiroFunctions(page, {
    workspaces: {
      ensurePersonalSource: async () => {
        throw new CommandError("unavailable", "Planning-only visual fixture");
      },
      ensureEditor: async () => {
        throw new CommandError("unavailable", "Planning-only visual fixture");
      },
    },
  });
  await database.client`
    INSERT INTO kabiro.project(
      id, slug, name, repository_url, default_branch, actor_template_path, created_by, desktop_background_key
    ) VALUES (
      ${projectID}, ${projectSlug}, 'Renaissance workspace',
      'https://example.invalid/visual.git', 'main', '.kabiro/actor-template.json', ${userID}, 'seaport-at-sunrise'
    )
  `;
  await database.client`
    INSERT INTO kabiro.ticket(id, project_id, title, description, state, created_by)
    VALUES (
      ${crypto.randomUUID()}, ${projectID}, 'Refine the project atlas',
      'Keep the workspace calm while the implementation stays inspectable.', 'in-progress', ${userID}
    )
  `;
});

test.afterEach(async () => {
  try {
    if (projectID) await deleteKabiroProject(projectID);
  } finally {
    await database?.client.end();
    database = undefined;
    projectID = "";
    projectSlug = "";
  }
});

test("floating Top Dock, curated backgrounds, pure Orchestrator chat and tiled Ticket split", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 960 });
  await page.goto("/");
  await expect(page.locator(".signin")).toHaveAttribute("data-background", "seaport-at-sunrise");
  await page.screenshot({ path: `${evidenceDirectory}/sign-in.png`, fullPage: true });

  await signIn(page);

  // Zero competing Left Rail and zero inner window multi-tab bar
  await expect(page.locator(".desktop-rail")).toHaveCount(0);
  await expect(page.locator(".workspace-tabbar")).toHaveCount(0);

  // Floating glass Top Dock preserves perimeter wallpaper gutter
  const dock = page.getByRole("navigation", { name: "Workspace dock" });
  await expect(dock).toBeVisible();
  await expect.poll(async () => (await dock.boundingBox())?.y ?? 0).toBeGreaterThanOrEqual(4);

  // Home is highlighted initially
  await expect(dock.getByRole("button", { name: /^Home/ })).toHaveAttribute("data-active", "true");

  await openProjectMenu(page);
  await expect(page.locator(".popover-backdrop")).toBeVisible();
  await expect(page.locator("#project-popover")).toHaveCSS("padding", "12px");
  await expect(page.locator("#project-popover")).toHaveCSS("border-radius", "20px");
  await expect(page.getByRole("button").filter({ hasText: projectSlug })).toBeVisible();
  await page.screenshot({ path: `${evidenceDirectory}/project-menu.png`, fullPage: true });
  await page.getByRole("button").filter({ hasText: projectSlug }).click();

  // Liquid Glass pointer-tracking lift & gliding dock hover lens
  const projectTrigger = page.locator(".dock-project-trigger");
  const triggerBox = await projectTrigger.boundingBox();
  if (!triggerBox) throw new Error("Missing project trigger");
  await page.mouse.move(triggerBox.x + triggerBox.width - 6, triggerBox.y + triggerBox.height / 2);
  await expect(projectTrigger).toHaveAttribute("data-glass-hover", "true");
  await expect
    .poll(() =>
      projectTrigger.evaluate((element) =>
        Number.parseFloat(element.style.getPropertyValue("--glass-mx")),
      ),
    )
    .toBeGreaterThan(0);

  const wikiDockButton = dock.getByRole("button", { name: /^Wiki/ });
  const wikiBox = await wikiDockButton.boundingBox();
  if (!wikiBox) throw new Error("Missing Wiki dock button");
  await page.mouse.move(wikiBox.x + wikiBox.width / 2, wikiBox.y + wikiBox.height / 2);
  await expect(page.locator(".dock-hover-lens")).toHaveAttribute("data-visible", "true");

  // Reduced motion disables elastic hover magnetism
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.mouse.move(triggerBox.x + triggerBox.width - 6, triggerBox.y + triggerBox.height / 2);
  await expect(projectTrigger).not.toHaveAttribute("data-glass-hover", "true");
  await page.emulateMedia({ reducedMotion: "no-preference" });

  for (const lane of ["Ideas", "Specs", "Building", "Review"]) {
    await expect(page.getByText(lane, { exact: true })).toBeVisible();
  }
  await expect(
    page.getByRole("region", { name: "implementation" }).getByText("Refine the project atlas"),
  ).toBeVisible();
  await page.screenshot({
    path: `${coreFlowEvidenceDirectory}/four-stage-board.png`,
    fullPage: true,
  });

  // Curated public-domain wallpaper switching persists
  await selectBackground(page, "the-harvesters", "The Harvesters");
  await page.screenshot({
    path: `${evidenceDirectory}/desktop-the-harvesters.png`,
    fullPage: true,
  });
  await selectBackground(page, "vesuvius-from-portici", "Eruption of Vesuvius");
  await page.reload();
  await expect(page.locator("main.kabiro-desktop")).toHaveAttribute(
    "data-background",
    "vesuvius-from-portici",
  );
  await selectBackground(page, "seaport-at-sunrise", "A Seaport at Sunrise");
  await page.keyboard.press("Escape");
  await expect(page.locator(".wallpaper-menu")).toHaveCount(0);
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());

  // Left Orchestrator Chat Side Panel via top-left sparkle button
  await page.locator(".dock-orchestrator-button").click();
  await expect(page.getByRole("region", { name: "Orchestrator chat" })).toBeVisible();
  await expect(page.locator(".home-bottom-composer-dock")).toHaveCount(0);
  await page.screenshot({ path: `${evidenceDirectory}/pure-chat.png`, fullPage: true });
  await page.locator(".dock-orchestrator-button").click();
  await expect(page.locator(".stage-pane-chat")).toBeHidden();

  // Open Ticket Spec (decoupled: Chat stays closed when closed)
  await page
    .getByRole("region", { name: "Ticket board" })
    .getByRole("button", { name: /Refine the project atlas/ })
    .click();
  await expect(page.getByRole("article", { name: "Ticket document", exact: true })).toBeVisible();
  await expect(page.locator(".stage-pane-chat")).toBeHidden();

  // Open Chat while on Ticket -> shows Viewing strip, then Switch to thread -> tiled Chat | Ticket split
  await page.locator(".dock-orchestrator-button").click();
  await expect(page.locator(".chat-composer-context-strip.is-viewing")).toBeVisible();
  await page.locator(".chat-composer-context-switch").click();
  await expect(page.locator(".chat-header-back")).toBeVisible();
  await expect(page.getByRole("separator", { name: /Resize/i })).toBeVisible();
  await page.screenshot({ path: `${evidenceDirectory}/ticket-tiled-split.png`, fullPage: true });

  // Close Chat restores full-width Spec
  await page.locator(".dock-orchestrator-button").click();
  await expect(page.locator(".stage-pane-chat")).toBeHidden();

  // Close Ticket returns cleanly to Home Board
  await page.getByRole("button", { name: "Close Ticket", exact: true }).click();
  await expect(page.getByRole("region", { name: "Ticket board" })).toBeVisible();

  // Settings floating glass OS window via Avatar menu
  await page.locator(".dock-avatar-trigger").click();
  await page
    .locator("#profile-popover")
    .getByRole("button", { name: /Settings/ })
    .click();
  await expect(page.locator(".workspace-window-settings")).toBeVisible();
});

test("keeps the Top Dock and Ticket window usable at a narrow viewport", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 820 });
  await page.goto("/");
  await signIn(page);

  await openProjectMenu(page);
  await page.getByRole("button").filter({ hasText: projectSlug }).click();

  const mobileBoard = await page.locator(".board").evaluate((element) => {
    const lane = element.querySelector(".lane")?.getBoundingClientRect();
    const board = element.getBoundingClientRect();
    return {
      snap: getComputedStyle(element).scrollSnapType,
      revealsNextLane: Boolean(lane && lane.width < board.width),
    };
  });
  expect(mobileBoard.snap).toContain("mandatory");
  expect(mobileBoard.revealsNextLane).toBe(true);
  await page.screenshot({
    path: `${coreFlowEvidenceDirectory}/narrow-four-stage-board.png`,
    fullPage: true,
  });

  await page
    .getByRole("region", { name: "Ticket board" })
    .getByRole("button", { name: /Refine the project atlas/ })
    .click();
  await page.locator(".dock-orchestrator-button").click();
  await expect(page.locator(".stage-pane-chat")).toBeVisible();
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth - innerWidth),
  ).toBeLessThanOrEqual(1);
  await page.screenshot({ path: `${evidenceDirectory}/narrow-agent.png`, fullPage: true });
});

test("switches Liquid Glass appearance between System, Light, and Dark across Top Dock, Board, Menus, and Chat", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  await signIn(page);

  await openProjectMenu(page);
  await page.getByRole("button").filter({ hasText: projectSlug }).click();
  await expect(page.locator("main.kabiro-desktop")).toHaveAttribute(
    "data-background",
    "seaport-at-sunrise",
  );

  // Open Avatar menu and switch to Dark Mode
  await page.locator(".dock-avatar-trigger").click();
  const profilePopover = page.locator("#profile-popover");
  await expect(profilePopover).toBeVisible();
  await expect(profilePopover).toHaveCSS("backdrop-filter", /blur\(32px\)/);

  const appearance = profilePopover.getByRole("group", { name: "Appearance" });
  await expect(appearance.getByRole("button", { name: "System", exact: true })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await appearance.getByRole("button", { name: "Dark", exact: true }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await expect(appearance.getByRole("button", { name: "Dark", exact: true })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(profilePopover.getByRole("button", { name: /Settings/ })).toHaveCSS(
    "color",
    "rgb(243, 245, 241)",
  );
  await expect(appearance.getByRole("button", { name: "Dark", exact: true })).toHaveCSS(
    "color",
    "rgb(243, 245, 241)",
  );
  await page.screenshot({
    path: `${evidenceDirectory}/desktop-dark-account-menu.png`,
    fullPage: true,
  });

  // Close menu and capture Dark Mode Board
  await page.keyboard.press("Escape");
  await expect(profilePopover).toBeHidden();
  await page.screenshot({ path: `${evidenceDirectory}/desktop-dark-board.png`, fullPage: true });

  // Open Chat Side Panel beside Board in Dark Mode
  await page.locator(".dock-orchestrator-button").click();
  await expect(page.locator(".stage-pane-chat")).toBeVisible();
  await page.screenshot({
    path: `${evidenceDirectory}/desktop-dark-chat-board.png`,
    fullPage: true,
  });

  // Switch back to Light Mode via Command Palette (Ctrl+K)
  await page.keyboard.press("Control+k");
  await page.getByRole("option", { name: /Appearance: Light/ }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await page.screenshot({
    path: `${evidenceDirectory}/desktop-light-chat-board.png`,
    fullPage: true,
  });

  // Return to System preference
  await page.keyboard.press("Control+k");
  await page.getByRole("option", { name: /Appearance: System/ }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme-preference", "system");
});
