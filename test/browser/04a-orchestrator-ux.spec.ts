import { expect } from "@playwright/test";
import { z } from "zod";
import { test } from "../fixtures/browser-test";
import { browserRpc, unwrapRpc } from "../fixtures/rpc";
import {
  createBrowserSession,
  expectNoHorizontalOverflow,
  openSettingsFromDock,
  selectProjectFromMenu,
  signInAs,
} from "./support/browser-seed";
import {
  seedLinearCraftProject,
  seedOrchestratorUxProject,
  selectDraftEditorRange,
} from "./support/orchestrator-ux";

test.use({ viewport: { width: 1440, height: 920 }, reducedMotion: "reduce" });
test.setTimeout(180_000);

const ONE_PIXEL_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

let session: Awaited<ReturnType<typeof createBrowserSession>>;

test.beforeEach(async ({ page }) => {
  session = await createBrowserSession(page, {
    mockNoRuntime: "Owned UX fixture has no runtime",
  });
});

test.afterEach(async () => {
  await session?.dispose();
});

test("end-to-end Orchestrator UX: single composer, decoupled threads, DB state persistence, Draft voice toolbar, and Account profile", async ({
  page,
  browser,
}) => {
  const { projectID, slug, questionTicketID } = await seedOrchestratorUxProject(
    session.database,
    session.userID,
  );
  session.trackProject(projectID);

  await selectProjectFromMenu(page, slug);
  await expect(page.getByRole("region", { name: "Ticket board" })).toBeVisible();

  // 1. Slim Left Glass Rail + Floating Dynamic Island: Needs You surfaces directly in Satellite Pill above calm Thread Switcher
  await expect(page.locator(".top-dock-right .dock-needs-you-trigger")).toHaveCount(0);
  await expect(page.locator(".top-dock-right .dock-avatar-trigger")).toBeVisible();
  await expect(page.locator(".kabiro-island-live-activity")).toContainText("Clarify billing flow");
  await expect(page.locator(".kabiro-island-capsule")).toBeVisible();
  // Focusing the Island stays calm: no starter chips pop in and width does not jump
  const idleBox = await page.locator(".kabiro-island-shell").boundingBox();
  await page.locator('.kabiro-island-capsule textarea[name="island-message"]').click();
  await expect(page.getByRole("button", { name: "Shape a feature idea" })).toHaveCount(0);
  const focusedBox = await page.locator(".kabiro-island-shell").boundingBox();
  expect(Math.abs((focusedBox?.width ?? 0) - (idleBox?.width ?? 0))).toBeLessThan(2);

  // Clicking ✦ opens unified ThreadSwitcher with Needs You + New Session + Dock left
  await page.locator(".kabiro-island-trigger").click();
  await expect(page.locator(".chat-thread-switcher")).toBeVisible();
  await expect(page.locator(".chat-thread-switcher")).toContainText("Clarify billing flow");
  await expect(
    page.locator(".chat-thread-switcher").getByRole("button", { name: "New session", exact: true }),
  ).toBeVisible();

  // 2. Draft survives Island -> Docked Companion morph & Docking Left unmounts Island
  await page.keyboard.press("Escape");
  await page
    .locator('.kabiro-island-capsule textarea[name="island-message"]')
    .fill("Draft preserved across morph");
  await page.locator(".kabiro-island-trigger").click();
  await page.locator(".chat-thread-switcher").getByRole("button", { name: "Open sidebar" }).click();
  await expect(page.locator(".stage-pane-chat")).toBeVisible();
  await expect(page.locator(".kabiro-island-capsule")).toHaveCount(0);
  await expect(page.locator('.stage-pane-chat textarea[name="message"]')).toHaveValue(
    "Draft preserved across morph",
  );
  await page.locator('.stage-pane-chat textarea[name="message"]').fill("");
  // Visible '/' Quick Actions palette
  await page.locator('.stage-pane-chat textarea[name="message"]').click();
  await page.keyboard.type("/");
  await expect(page.locator(".chat-skill-picker")).toBeVisible();
  await expect(page.locator(".chat-skill-picker")).toContainText("/new");
  await expect(page.locator(".chat-skill-picker")).toContainText("/ticket");
  await page.keyboard.press("Escape");
  await page.locator('.stage-pane-chat textarea[name="message"]').fill("");
  await expect(page.locator(".chat-header-switcher-trigger")).toContainText("Kabiro Assistant");
  await page.locator(".chat-header-switcher-trigger").click();
  const attentionRow = page
    .locator(".chat-thread-switcher .chat-thread-row.is-attention")
    .filter({ hasText: "Clarify billing flow" });
  await expect(attentionRow).toBeVisible();
  await expect(
    page.locator(".chat-thread-switcher .chat-thread-row.is-attention ~ * .chat-thread-archive"),
  ).toHaveCount(0);
  await page.keyboard.press("Escape");

  // 3. Closing docked Chat restores floating Island; Ticket click keeps Chat collapsed to Island
  await page.keyboard.press("ControlOrMeta+j");
  await expect(page.locator(".stage-pane-chat")).toBeHidden();
  await expect(page.locator(".kabiro-island-capsule")).toBeVisible();
  await page
    .getByRole("region", { name: "Ticket board" })
    .getByRole("button", { name: /Ship dark theme tokens/ })
    .click();
  await expect(page.getByRole("article", { name: "Ticket document", exact: true })).toBeVisible();
  await expect(page.locator(".stage-pane-chat")).toBeHidden();
  await expect(
    page.locator('.kabiro-island-context-bubbles [data-context-kind="ticket"]'),
  ).toContainText("Ship dark theme tokens");

  // 4. Open Chat while viewing Ticket -> syncs to Ticket thread cleanly (no Viewing banner)
  await page.keyboard.press("ControlOrMeta+j");
  await expect(page.locator(".chat-composer-context-strip.is-viewing")).toHaveCount(0);
  await expect(page.locator(".chat-header-back")).toBeVisible();

  // Switch back to Kabiro Assistant, then switch to the interview Ticket thread via the switcher
  await page.locator(".chat-header-back").click();
  await expect(page.locator(".chat-header-switcher-trigger")).toContainText("Kabiro Assistant");
  await page.locator(".chat-header-switcher-trigger").click();
  await page
    .locator(".chat-thread-switcher .chat-thread-row")
    .filter({ hasText: "Clarify billing flow" })
    .click();
  await expect(
    page.locator(".agent-panel").getByRole("button", { name: "More actions" }),
  ).toBeVisible();

  // Unified Interview Reply Flow
  await expect(page.locator(".agent-message.assistant.conversation-question")).toContainText(
    "When should invoices generate?",
  );
  await expect(page.locator('.conversation-question textarea[name="custom"]')).toHaveCount(0);
  await expect(
    page.locator(".conversation-question").getByRole("button", { name: /^Pause$/i }),
  ).toHaveCount(0);
  await expect(page.locator('.agent-panel textarea[name="message"]')).toHaveAttribute(
    "placeholder",
    /(?:custom|own) answer or question/i,
  );
  await expect(page.locator(".agent-panel textarea:visible")).toHaveCount(1);

  // 5. Browser localStorage persistence across full reload
  await expect
    .poll(() =>
      page.evaluate(
        ([uid, pid]) => {
          const raw = localStorage.getItem(`kabiro:desktop-state:${uid}:${pid}`);
          if (!raw) return null;
          const parsed = JSON.parse(raw) as {
            chatOpen?: boolean;
            activeThreadTicketId?: string | null;
          };
          return {
            chatOpen: parsed.chatOpen ?? null,
            activeThreadTicketId: parsed.activeThreadTicketId ?? null,
          };
        },
        [session.userID, projectID] as const,
      ),
    )
    .toEqual({ chatOpen: true, activeThreadTicketId: questionTicketID });

  await page.reload();
  await expect(page.locator(".stage-pane-chat")).toBeVisible();
  await expect(page.locator(".chat-header-back")).toBeVisible();
  await expect(page.locator(".agent-message.assistant.conversation-question")).toContainText(
    "When should invoices generate?",
  );
  await expect(
    page.locator('.stage-pane-chat [data-testid="thread-visibility-badge"]'),
  ).toHaveAttribute("data-visibility", "shared");
  await expect(page.locator('.stage-pane-chat [data-tray-kind="attention"]')).toHaveCount(0);

  // 6. Return to Kabiro Assistant and drill into Build Ticket from Home
  await page.locator(".chat-header-back").click();
  await expect(page.locator(".chat-header-switcher-trigger")).toContainText("Kabiro Assistant");
  await expect(
    page.locator('.stage-pane-chat [data-testid="thread-visibility-badge"]'),
  ).toHaveAttribute("data-visibility", "private");
  await expect(page.locator('.stage-pane-chat [data-tray-kind="attention"]')).toContainText(
    "Clarify billing flow",
  );
  await page.getByRole("button", { name: /^Home/ }).click();
  await expect(page.getByRole("region", { name: "Ticket board" })).toBeVisible();
  await page.locator(".chat-header-switcher-trigger").click();
  await page
    .locator(".chat-thread-switcher .chat-thread-row")
    .filter({ hasText: "Ship dark theme tokens" })
    .click();
  await expect(page.locator(".chat-header-back")).toBeVisible();
  await expect(page.locator(".agent-composer.build-composer")).toBeVisible();

  // 7. Close Chat, create manual Ticket via Ideas "+" -> Notion-style Selection Toolbar + Voice + unified Create ticket
  await page.keyboard.press("ControlOrMeta+j");
  await expect(page.locator(".stage-pane-chat")).toBeHidden();
  await page
    .getByRole("region", { name: "Ideas" })
    .getByRole("button", { name: "New ticket" })
    .click();
  await expect(page.locator(".ticket-draft-workspace")).toBeVisible();
  await expect(page.locator(".stage-pane-chat")).toBeHidden();
  await expect(page.locator(".ticket-draft-workspace .ticket-editor-voice-anchor")).toHaveCount(0);
  await expect(page.locator('[data-context-kind="draft"]')).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Sharpen criteria" })).toHaveCount(0);

  await page.getByLabel("Ticket title", { exact: true }).fill("Manual offline spec");
  await expect(
    page.locator('.kabiro-island-context-bubbles [data-context-kind="draft"]'),
  ).toContainText("Manual offline spec");
  const desc = page.locator('.ticket-draft-workspace [contenteditable="true"]').first();
  await desc.click();
  await page.keyboard.type("Select this text for toolbar");
  await selectDraftEditorRange(page, 0, 6);
  const toolbar = page.getByRole("toolbar", { name: "Text formatting" });
  await expect(toolbar).toBeVisible();
  for (const label of "Text,Heading 1,Heading 2,Heading 3,Bold,Italic,Strikethrough,Code,Link".split(
    ",",
  )) {
    await expect(toolbar.getByRole("button", { name: label, exact: true })).toBeVisible();
  }
  await expect(toolbar.locator(".voice-trigger-button")).toBeVisible();

  await page.getByRole("button", { name: "Create ticket", exact: true }).click();
  await expect(page.getByRole("article", { name: "Ticket document", exact: true })).toBeVisible();

  // 8. Account Profile & Avatar upload in Settings -> Account persists to auth.user & Top Dock
  // Use a dedicated test user in an isolated browser context so parallel workers sharing the
  // default administrator account never race on auth.user display name or avatar.
  const profileEmail = `profile-${crypto.randomUUID().slice(0, 8)}@orchestrator-ux.test`;
  const profilePassword = "profile-ux-password-123";
  const profileUser = z.object({ id: z.uuid() }).parse(
    await unwrapRpc(
      browserRpc(page, "createAccount", {
        name: "Profile Tester",
        email: profileEmail,
        password: profilePassword,
      }),
    ),
  );
  session.trackUser(profileUser.id);
  await session.addMember(projectID, profileUser.id, "developer", false);

  const profileContext = await browser.newContext({
    viewport: { width: 1440, height: 920 },
    reducedMotion: "reduce",
  });
  try {
    const profilePage = await profileContext.newPage();
    await signInAs(profilePage, {
      email: profileEmail,
      password: profilePassword,
      waitFor: "dock",
    });
    await openSettingsFromDock(profilePage);
    await expect(
      profilePage.getByRole("region", { name: "Settings", exact: true }).first(),
    ).toBeVisible();
    await profilePage
      .getByRole("navigation", { name: "Settings navigation" })
      .getByRole("button", { name: "Profile & security", exact: true })
      .click();
    const profileSection = profilePage.locator(".access-profile-section");
    await expect(profileSection).toBeVisible();
    await profileSection.getByLabel("Display name").fill("Ada Lovelace");
    await profileSection.locator('input[type="file"]').setInputFiles({
      name: "avatar.png",
      mimeType: "image/png",
      buffer: Buffer.from(ONE_PIXEL_PNG_BASE64, "base64"),
    });
    await profileSection.getByRole("button", { name: "Save profile", exact: true }).click();
    await expect(profileSection.getByRole("status")).toHaveText("Profile saved.");
    await expect(profilePage.locator(".dock-avatar-image")).toBeVisible();
    await expect(profilePage.locator(".dock-avatar-trigger")).toHaveAttribute(
      "aria-label",
      /Account menu for Ada Lovelace/,
    );

    await profilePage.reload();
    await expect(profilePage.locator(".dock-avatar-image")).toBeVisible();
    await expect(profilePage.locator(".dock-avatar-trigger")).toHaveAttribute(
      "aria-label",
      /Account menu for Ada Lovelace/,
    );
  } finally {
    await profileContext.close();
  }

  // 9. Narrow viewport check: zero horizontal overflow on Home & Chat
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: /^Home/ }).click();
  await expect(page.getByRole("region", { name: "Ticket board" })).toBeVisible();
  await expectNoHorizontalOverflow(page);
});

test("Linear craft interactions: smart warm-up tooltips, keyboard chords, optimistic Ticket paint, thread switcher arrows, and Wiki selection-to-ticket", async ({
  page,
}) => {
  const { projectID, slug, ticketID } = await seedLinearCraftProject(
    session.database,
    session.userID,
  );
  session.trackProject(projectID);

  await selectProjectFromMenu(page, slug);
  await expect(page.getByRole("region", { name: "Ticket board" })).toBeVisible();

  // 1. OS-grade Smart Tooltip with warm-up intent transfer
  await page.locator(".kabiro-island-trigger").hover();
  const tooltip = page.locator(".kabiro-smart-tooltip");
  await expect(tooltip).toBeVisible();
  await expect(tooltip).toContainText("⌘J");

  await page.getByRole("button", { name: "Home", exact: true }).hover();
  await expect(tooltip).toBeVisible();
  await expect(tooltip).toHaveAttribute("data-instant", "true");
  await expect(tooltip).toContainText("Home board");
  await page.keyboard.press("Escape");
  await expect(tooltip).toHaveCount(0);

  // 2. Keyboard shortcuts dialog (?) & Board J/K triage
  await page.keyboard.press("?");
  const shortcutsDialog = page.getByRole("dialog", { name: "Keyboard shortcuts" });
  await expect(shortcutsDialog).toBeVisible();
  await expect(shortcutsDialog).toContainText("Move across Board cards");
  await page.keyboard.press("Escape");
  await expect(shortcutsDialog).toHaveCount(0);

  const triageCard = page
    .getByRole("region", { name: "Ticket board" })
    .getByRole("button", { name: /Instant optimistic ticket paint/ });
  await expect(triageCard).toBeVisible();
  await page.keyboard.press("j");
  await expect(triageCard).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(triageCard).not.toBeFocused();

  // G -> W navigates directly to Wiki
  await page.keyboard.press("g");
  await page.keyboard.press("w");
  await expect(page.locator(".workspace-window-knowledge")).toBeVisible();

  // 3. Wiki 42px WindowChromeBar & clean reading/editing (no misplaced Create ticket button in Wiki)
  await page.getByRole("button", { name: "Architecture Notes", exact: true }).click();
  await expect(page.locator(".workspace-window-knowledge .desktop-pane-header")).toContainText(
    "Architecture Notes",
  );
  await expect(page.locator(".knowledge-article")).toContainText("Improve retry jitter");
  const wikiEditable = page.locator('.markdown-editor [contenteditable="true"]').first();
  await expect(wikiEditable).toBeVisible();
  const wikiParagraph = wikiEditable.locator("p").first();
  await expect(wikiParagraph).toBeVisible();
  await wikiParagraph.click();
  await page.keyboard.press("ControlOrMeta+a");
  await expect(
    page.locator(".selection-toolbar").getByRole("button", { name: "Create ticket", exact: true }),
  ).toHaveCount(0);

  // 4. Return to Home cleanly
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Home", exact: true }).click();
  await expect(page.getByRole("region", { name: "Ticket board" })).toBeVisible();

  // 5. Natural empty Project Assistant welcome + 3 starters + Thread Switcher keyboard navigation
  await page.keyboard.press("ControlOrMeta+j");
  await expect(
    page.getByText("Ask about the project, or describe what you want to build next."),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Shape a feature idea" })).toBeVisible();
  await page.locator(".chat-header-switcher-trigger").click();
  await expect(page.locator(".chat-thread-switcher")).toBeVisible();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Escape");
  await expect(page.locator(".chat-thread-switcher")).toHaveCount(0);
  await expect(page.locator(".chat-header-switcher-trigger")).toBeFocused();

  // 6. Zero-latency optimistic Ticket canvas while getTicketDetail is slow + Ticket block gutter interactions
  await page.keyboard.press("ControlOrMeta+j");
  await page.reload();
  await expect(page.getByRole("region", { name: "Ticket board" })).toBeVisible();
  let releaseTicketRead: (() => void) | undefined;
  const ticketReadHeld = new Promise<void>((resolve) => {
    releaseTicketRead = resolve;
  });
  await page.route("**/_rpc/**", async (route) => {
    const body = route.request().postData() ?? "";
    if (body.includes(ticketID)) {
      await ticketReadHeld;
    }
    await route.continue();
  });
  await page
    .getByRole("region", { name: "Ticket board" })
    .getByRole("button", { name: /Instant optimistic ticket paint/ })
    .click();
  await expect(page.locator(".ticket-optimistic-shell")).toContainText(
    "Instant optimistic ticket paint",
  );
  await expect(page.locator(".ticket-optimistic-shell")).toContainText(
    "Rendered straight from local planning cache.",
  );
  releaseTicketRead?.();
  await expect(page.locator(".ticket-optimistic-shell")).toHaveCount(0);
  await expect(page.getByRole("article", { name: "Ticket document", exact: true })).toBeVisible();
  const ticketEditor = page.locator('.workspace-window-ticket [contenteditable="true"]').first();
  await expect(ticketEditor.locator("p").first()).toContainText(
    "Rendered straight from local planning cache.",
  );
  await expect(
    page.locator(".workspace-window-ticket .ticket-eyebrow-left > .ticket-meta-ref"),
  ).toBeHidden();
  await expect(
    page
      .locator(".workspace-window-ticket")
      .getByRole("button", { name: /Open Ticket chat|Close Ticket chat/ }),
  ).toHaveCount(0);

  // 7. Slim Left Glass Rail, Dynamic Island, wallpaper cache, and left-docked Companion resize divider
  await page.getByRole("button", { name: "Home", exact: true }).click();
  await expect(page.getByRole("region", { name: "Ticket board" })).toBeVisible();
  await expect(page.locator(".kabiro-island-capsule")).toBeVisible();
  const railBox = await page.locator(".top-dock-bar").boundingBox();
  expect(railBox).toBeTruthy();
  expect(Math.round(railBox?.width ?? 0)).toBeGreaterThanOrEqual(48);

  const cachedBg = await page.evaluate(() => localStorage.getItem("kabiro:bg:last"));
  expect(cachedBg).toBe("seaport-at-sunrise");

  await page.locator(".top-dock-pill").getByRole("button", { name: "Wiki", exact: true }).click();
  await page.keyboard.press("ControlOrMeta+j");
  await expect(page.locator(".chat-surface")).toBeVisible();
  await expect(page.locator(".desktop-stage")).toHaveAttribute("data-split", "true");
  await expect(page.locator(".workspace-window-knowledge")).toBeVisible();
  await expect(page.locator(".workspace-window-knowledge .window-swap-button")).toHaveCount(0);

  const divider = page.locator(".tiled-split-divider");
  const dividerBox = await divider.boundingBox();
  expect(dividerBox).toBeTruthy();
  const hoverY = Math.round((dividerBox?.y ?? 0) + (dividerBox?.height ?? 0) * 0.5);
  await page.mouse.move(Math.round((dividerBox?.x ?? 0) + (dividerBox?.width ?? 0) * 0.5), hoverY);
  const dividerTip = page.locator(".kabiro-smart-tooltip");
  await expect(dividerTip).toContainText("Drag to resize");
  const tipBox = await dividerTip.boundingBox();
  expect(tipBox).toBeTruthy();
  expect(tipBox?.y ?? 0).toBeGreaterThan((dividerBox?.y ?? 0) + 100);
  expect(Math.abs((tipBox?.y ?? 0) - hoverY)).toBeLessThan(80);

  // URL-driven 2-pane stage split via TanStack Router ?beside=board (Alt+Click on Home)
  await page
    .locator(".top-dock-bar")
    .getByRole("button", { name: "Home", exact: true })
    .click({ modifiers: ["Alt"] });
  await expect(page).toHaveURL(/[?&]beside=board/);
  await expect(page.locator('[data-stage-split="true"]')).toBeVisible();
  await expect(page.locator(".stage-pane-board")).toBeVisible();
  await expect(page.locator(".workspace-window-knowledge")).toBeVisible();

  // Window header drag-and-drop: drag Wiki header to right half to swap sides, then back to top-center fullwidth
  const wikiHeader = page.locator(".workspace-window-knowledge .desktop-pane-header");
  await expect(wikiHeader).toHaveAttribute("data-window-draggable", "true");
  const dispatchStageDrag = async (
    headerSelector: string,
    targetSide: "left" | "right" | "full",
  ) => {
    await page.evaluate((sel) => {
      const header = document.querySelector<HTMLElement>(sel);
      if (!header) throw new Error(`Missing window header: ${sel}`);
      const dt = new DataTransfer();
      header.dispatchEvent(
        new DragEvent("dragstart", { bubbles: true, cancelable: true, dataTransfer: dt }),
      );
    }, headerSelector);
    const zone = page.locator(`[data-split-drop-side="${targetSide}"]`);
    await expect(zone).toBeVisible();
    await page.evaluate(
      ([sel, side]) => {
        const header = document.querySelector<HTMLElement>(sel);
        const dropZone = document.querySelector<HTMLElement>(`[data-split-drop-side="${side}"]`);
        if (!header || !dropZone) throw new Error(`Missing drop zone: ${side}`);
        const dt = new DataTransfer();
        dropZone.dispatchEvent(
          new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer: dt }),
        );
        dropZone.dispatchEvent(
          new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }),
        );
        header.dispatchEvent(new DragEvent("dragend", { bubbles: true, dataTransfer: dt }));
      },
      [headerSelector, targetSide] as const,
    );
  };
  await dispatchStageDrag(".workspace-window-knowledge .desktop-pane-header", "right");
  await expect(page).toHaveURL(/[?&]besideSide=left/);
  await expect(page.locator(".workspace-window-knowledge")).toHaveClass(/order-2/);
  await dispatchStageDrag(".workspace-window-knowledge .desktop-pane-header", "full");
  await expect(page.locator('[data-stage-split="false"]')).toBeVisible();
  await expect(page).not.toHaveURL(/[?&]beside=/);
  // Dragging a fullwidth window header to right splits it with Board on the left
  await dispatchStageDrag(".workspace-window-knowledge .desktop-pane-header", "right");
  await expect(page).toHaveURL(/[?&]beside=board/);
  await expect(page).toHaveURL(/[?&]besideSide=left/);
  // Dragging an unrelated Dock app (IDE) into the Full width zone clears the existing beside=board split
  await dispatchStageDrag('.top-dock-bar button[aria-label="IDE"]', "full");
  await expect(page).toHaveURL(/[?&]pane=ide/);
  await expect(page).not.toHaveURL(/[?&]beside=/);
  await expect(page.locator('[data-stage-split="false"]')).toBeVisible();
  // Return to Wiki & verify Alt+Click collapses cleanly
  await page.locator(".top-dock-bar").getByRole("button", { name: "Wiki", exact: true }).click();
  await page
    .locator(".top-dock-bar")
    .getByRole("button", { name: "Home", exact: true })
    .click({ modifiers: ["Alt"] });
  await expect(page.locator('[data-stage-split="true"]')).toBeVisible();
  await page
    .locator(".top-dock-bar")
    .getByRole("button", { name: "Home", exact: true })
    .click({ modifiers: ["Alt"] });
  await expect(page.locator('[data-stage-split="false"]')).toBeVisible();

  // Splitting IDE beside Board suppresses the floating Island (no center straddling) and shows the rail assistant button
  await page.keyboard.press("ControlOrMeta+j");
  await expect(page.locator(".chat-surface")).toHaveCount(0);
  await page.locator(".top-dock-pill").getByRole("button", { name: "Home", exact: true }).click();
  await expect(page.locator(".kabiro-island-capsule")).toBeVisible();
  await page
    .locator(".top-dock-pill")
    .getByRole("button", { name: "IDE", exact: true })
    .click({ modifiers: ["Alt"] });
  await expect(page).toHaveURL(/[?&]beside=ide/);
  await expect(page.locator(".kabiro-island-capsule")).toHaveCount(0);
  await expect(page.locator(".dock-rail-assistant")).toBeVisible();
  const ideHeader = page.locator(".workspace-window-ide .desktop-pane-header");
  await expect(ideHeader).toBeVisible();
  const pillBox = await ideHeader.getByRole("button", { name: "Kabiro Assistant" }).boundingBox();
  const headerBox = await ideHeader.boundingBox();
  expect(pillBox).toBeTruthy();
  expect(headerBox).toBeTruthy();
  // Ensure the assistant pill stays inside the right side of the IDE header and never overflows into center/start
  expect(pillBox?.x ?? 0).toBeGreaterThan((headerBox?.x ?? 0) + (headerBox?.width ?? 0) * 0.45);
  expect((pillBox?.y ?? 0) + (pillBox?.height ?? 0)).toBeLessThanOrEqual(
    (headerBox?.y ?? 0) + (headerBox?.height ?? 0) + 1,
  );
  // Drag IDE header to top-center fullwidth zone to expand IDE to full width
  await dispatchStageDrag(".workspace-window-ide .desktop-pane-header", "full");
  await expect(page).toHaveURL(/[?&]pane=ide/);
  await expect(page).not.toHaveURL(/[?&]beside=/);
  await expect(page.locator('[data-stage-split="false"]')).toBeVisible();
});
