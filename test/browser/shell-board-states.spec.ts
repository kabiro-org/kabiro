import { expect } from "@playwright/test";
import { openProjectMenu, test } from "../fixtures/browser-test";
import { createBrowserSession } from "./support/browser-seed";

test.use({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
test.setTimeout(120_000);

let session: Awaited<ReturnType<typeof createBrowserSession>>;

async function addProject(name: string, slugPrefix: string) {
  const { projectId } = await session.addProject({
    name,
    slugPrefix,
    repositoryUrl: "https://example.invalid/shell.git",
    desktopBackgroundKey: "the-harvesters",
  });
  return projectId;
}

test.beforeEach(async ({ page }) => {
  session = await createBrowserSession(page);
});

test.afterEach(async () => {
  await session?.dispose();
});

test("Wiki opens as a single floating glass window without multi-tab chrome and unavailable links leave no blank window", async ({
  page,
}) => {
  const id = await addProject("Tabs project", "shell-tabs");
  await session.addTicket(id, { title: "First shell ticket", state: "ready" });
  await page.goto(`/projects/${id}`);
  await page.getByRole("button", { name: "Wiki", exact: true }).click();
  await expect(page.locator(".workspace-tabbar")).toHaveCount(0);
  await expect(page.locator(".workspace-window-knowledge")).toBeVisible();
  await page.getByRole("button", { name: /^Home/ }).click();
  await expect(page.getByRole("region", { name: "Ticket board" })).toBeVisible();

  await page.goto(`/projects/${id}/tickets/${crypto.randomUUID()}`);
  await expect(
    page
      .locator(".desktop-notices")
      .getByText("This link is unavailable. You may not have access, or the item was removed.", {
        exact: true,
      }),
  ).toBeVisible();
  await expect(page.locator(".workspace-window-ticket")).toBeHidden();
});

test("Project search keeps arrow keys on results and explains an empty search", async ({
  page,
}) => {
  const ids: string[] = [];
  for (let index = 0; index < 7; index++)
    ids.push(await addProject(`Shell Project ${index + 1}`, `shell-search-${index}`));
  await page.goto(`/projects/${ids[0]}`);
  await expect(
    page.getByRole("button", { name: "Shell Project 1, open project menu" }),
  ).toBeVisible();
  await openProjectMenu(page);
  const search = page.getByRole("searchbox", { name: "Search projects" });
  await expect(search).toBeFocused();
  await search.fill("Project 3");
  await page.keyboard.press("ArrowDown");
  await expect(page.getByRole("button", { name: /Shell Project 3/ })).toBeFocused();
  await search.fill("zzz-nothing");
  await expect(
    page.getByRole("status").filter({ hasText: 'No Project matches "zzz-nothing".' }),
  ).toBeVisible();
});

test("an empty Project offers Ideas + for the first Ticket and surfaces Needs you in the Orchestrator", async ({
  page,
}) => {
  const id = await addProject("Empty board project", "shell-empty");
  const ticketID = crypto.randomUUID();
  const conversationID = crypto.randomUUID();
  await page.goto(`/projects/${id}`);
  await expect(page.locator('.lane[aria-label="ideas"] .lane-add-ticket')).toBeVisible();
  await expect(page.locator(".home-bottom-composer-dock .home-brain-dump")).toBeVisible();
  await session.addTicket(id, { id: ticketID, title: "Question ticket", state: "ready" });
  await expect(
    page.getByRole("region", { name: "Ticket board" }).getByText("Question ticket"),
  ).toBeVisible();
  await session.database
    .client`INSERT INTO kabiro.ticket_conversation(id,project_id,ticket_id,mode,created_by)
    VALUES(${conversationID},${id},${ticketID},'plan',${session.userID})`;
  await session.database
    .client`INSERT INTO kabiro.conversation_entry(id,conversation_id,ordinal,kind,actor,mode,body,payload)
    VALUES(${crypto.randomUUID()},${conversationID},1,'question','project-agent','plan','Which flow?',
      '{"question":{"type":"free-text","prompt":"Which flow?","placeholder":"Answer"}}'::jsonb)`;
  await expect(page.locator(".dock-orchestrator-badge")).toHaveText("1");
  await page.locator(".dock-orchestrator-button").click();
  await expect(
    page.locator(".orchestrator-broadcast-bubble").filter({ hasText: "Question ticket" }),
  ).toBeVisible();
});

test("the sign-in failure stays inside a short phone viewport", async ({ page }) => {
  await page.context().clearCookies();
  await page.setViewportSize({ width: 390, height: 520 });
  await page.goto("/");
  await page.getByLabel("Email", { exact: true }).fill("nobody@kabiro.local");
  await page.getByLabel("Password", { exact: true }).fill("not-the-right-password-1234");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("alert")).toBeInViewport();
});

test("a lasting notice overlays cleanly without shifting the stage or covering window controls", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const id = await addProject("Notice project", "shell-notice");
  await page.goto(`/projects/${id}/wiki/${crypto.randomUUID()}`);
  const notice = page
    .locator(".desktop-notices .sync-notice")
    .filter({ hasText: "This link is unavailable." });
  await expect(notice).toBeVisible();
  const header = page.locator(".workspace-window-knowledge .desktop-pane-header");
  await expect(header).toBeVisible();
  const [noticeBox, headerBox] = [await notice.boundingBox(), await header.boundingBox()];
  expect(noticeBox?.y ?? 0).toBeGreaterThanOrEqual((headerBox?.y ?? 0) + (headerBox?.height ?? 0));
});

for (const touch of [false, true]) {
  test.describe(touch ? "touch" : "narrow", () => {
    test.use({ viewport: { width: 390, height: 844 }, hasTouch: touch, isMobile: touch });
    test("an error toast overlays cleanly without covering the Trash window header", async ({
      page,
    }) => {
      const id = await addProject("Toast project", "shell-toast");
      await session.addTicket(id, {
        title: "Removed shell ticket",
        state: "ready",
        trashedAt: new Date(),
        trashedBy: session.userID,
      });
      await openProjectMenu(page);
      await page
        .locator("#project-popover")
        .getByRole("button")
        .filter({ hasText: "Toast project" })
        .click();
      await expect(
        page.getByRole("button", { name: "Toast project, open project menu" }),
      ).toBeVisible();
      await page.keyboard.press("Control+k");
      await page.getByRole("option", { name: /Open Trash/ }).click();
      await expect(page.getByRole("button", { name: "Restore", exact: true })).toBeVisible();
      const header = page.locator(".workspace-window-trash .desktop-pane-header");
      await expect(header).toBeVisible();
      const headerBefore = await header.boundingBox();
      await page.route("**/_server/**", (route) =>
        route.request().method() === "POST" ? route.abort() : route.continue(),
      );
      await page.getByRole("button", { name: "Restore", exact: true }).click();
      const toast = page.locator(".error-toast, .desktop-notices .sync-notice").first();
      await expect(toast).toBeVisible();
      await expect
        .poll(async () => {
          const [toastBox, headerBox] = [await toast.boundingBox(), await header.boundingBox()];
          if (!toastBox || !headerBox) return false;
          const headerBottom = headerBox.y + headerBox.height;
          const toastBottom = toastBox.y + toastBox.height;
          const noOverlap = toastBox.y >= headerBottom - 1 || toastBottom <= headerBox.y + 1;
          const noShift = Math.abs(headerBox.y - (headerBefore?.y ?? headerBox.y)) <= 1;
          return noOverlap && noShift;
        })
        .toBe(true);
    });
  });
}

test("Create project opens a native SettingsDialog modal without hijacking Chat", async ({
  page,
}) => {
  await addProject("Entry project", "shell-entry");
  await openProjectMenu(page);
  await expect(page.getByRole("button", { name: "Add project" })).toHaveCount(0);
  await page.getByRole("button", { name: /^(Create project|Continue setup)$/ }).click();
  await expect(page.getByRole("dialog", { name: /^(New project|Project setup)$/ })).toBeVisible();
  await expect(page.getByRole("region", { name: /Project (setup|configuration)/ })).toBeVisible();
  await expect(page.getByRole("region", { name: "Project chat" })).toHaveCount(0);
});

test.describe("touch dock", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  test("mobile Top Dock keeps clean touch targets and zero horizontal overflow", async ({
    page,
  }) => {
    const id = await addProject("Dock project", "shell-dock");
    await page.goto(`/projects/${id}`);
    const assistant = page.getByRole("button", { name: /^Kabiro Assistant/ });
    await expect(assistant).toBeVisible();
    const box = await assistant.boundingBox();
    expect(box?.width ?? 0).toBeGreaterThanOrEqual(36);
    expect(box?.height ?? 0).toBeGreaterThanOrEqual(36);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth - innerWidth),
    ).toBeLessThanOrEqual(1);
  });
});

test("an empty Board is keyboard reachable because it scrolls sideways on phones", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const id = await addProject("Empty scroll project", "shell-scroll");
  await page.goto(`/projects/${id}`);
  const board = page.getByRole("group", { name: "Ticket stages" });
  await expect(board).toHaveAttribute("tabindex", "0");
  await session.addTicket(id, { title: "First scroll ticket", state: "ready" });
  await expect(board).toHaveCount(0);
  await expect(page.locator(".board")).not.toHaveAttribute("tabindex", /.*/);
});

test("a Project link never flashes the choose-a-Project prompt while Projects load", async ({
  page,
}, testInfo) => {
  const id = await addProject("Deep link project", "shell-deeplink");
  await page.addInitScript(() => {
    const prompt = "Choose a Project to open its Ticket board.";
    const seen = () => {
      if (document.body?.textContent?.includes(prompt)) {
        (window as unknown as { promptSeen: boolean }).promptSeen = true;
      }
    };
    new MutationObserver(seen).observe(document, {
      childList: true,
      subtree: true,
      characterData: true,
    });
  });
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    for (const visit of ["initial", "reload"]) {
      if (visit === "initial") await page.goto(`/projects/${id}`);
      else await page.reload();
      if (width === 1440)
        await expect(page.getByRole("button", { name: /Deep link project/ })).toBeVisible();
      await expect(page).toHaveTitle("Deep link project · Kabiro");
      await expect(page.getByRole("group", { name: "Ticket stages" })).toBeVisible();
      expect(
        await page.evaluate(() => (window as unknown as { promptSeen?: boolean }).promptSeen),
      ).toBeFalsy();
      await page.screenshot({
        path: testInfo.outputPath(`project-link-${width}-${visit}.png`),
        fullPage: true,
      });
    }
  }
});

test("an unknown Project link keeps its unavailable notice and retry without choosing a Project", async ({
  page,
}, testInfo) => {
  await addProject("Accessible project", "shell-accessible");
  const path = `/projects/${crypto.randomUUID()}`;
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    await page.goto(path);
    const notice = page.getByRole("alert").filter({ hasText: "This link is unavailable." });
    await expect(notice).toBeVisible();
    const retry = notice.getByRole("button", { name: "Retry link", exact: true });
    await expect(retry).toBeEnabled();
    await retry.click();
    await expect(notice).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`${path}$`));
    await expect(page.locator(".desktop-empty")).toBeHidden();
    await expect(page.getByRole("group", { name: "Ticket stages" })).toHaveCount(0);
    await expect(page).toHaveTitle("Kabiro");
    await page.screenshot({
      path: testInfo.outputPath(`unavailable-project-link-${width}.png`),
      fullPage: true,
    });
  }
});

test("Connect local agent stays out of the primary Ticket bar and opens cleanly from the menu and Cmd+K", async ({
  page,
}, testInfo) => {
  const id = await addProject("Local agent project", "shell-local-agent");
  const ticketID = await session.addTicket(id, {
    title: "Ship zero-CLI local MCP agent flow",
    state: "ready",
  });

  await page.goto(`/projects/${id}/tickets/${ticketID}`);
  // Primary Ticket bar stays uncluttered; no browser IDE mounts.
  await expect(page.getByRole("button", { name: "Work locally" })).toHaveCount(0);
  await expect(page.locator("iframe")).toHaveCount(0);

  // Open from Ticket ··· secondary menu.
  await page.locator(".ticket-secondary-actions .workspace-menu-trigger").click();
  await page.getByRole("menuitem", { name: "Connect local agent", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Connect local agent" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText(ticketID)).toBeVisible();
  await expect(dialog.getByText(/\/api\/mcp$/)).toBeVisible();
  await expect(dialog.getByText("kabiro login")).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath("local-agent-dialog-light.png") });

  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();

  // Switch to dark mode and open via Cmd+K.
  await page.keyboard.press("Control+k");
  await page.getByRole("option", { name: /Dark/ }).click();
  await page.keyboard.press("Control+k");
  await page.getByRole("combobox").fill("mcp");
  await expect(page.getByRole("option", { name: /Connect local coding agent/ })).toBeVisible();
  await page.getByRole("option", { name: /Connect local coding agent/ }).click();
  await expect(dialog).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("local-agent-dialog-dark.png") });
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();

  // Verify the 1-line MCP endpoint copy row inside the Account popover.
  await page.locator(".dock-avatar-trigger").click();
  const profilePopover = page.locator("#profile-popover");
  await expect(profilePopover).toBeVisible();
  await expect(profilePopover.locator(".dock-mcp-section code")).toHaveText(/\/api\/mcp$/);
  await page.screenshot({ path: testInfo.outputPath("profile-popover-mcp-dark.png") });
});
