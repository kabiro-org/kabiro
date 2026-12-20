import { expect } from "@playwright/test";
import { test } from "../fixtures/browser-test";
import {
  createBrowserSession,
  expectNoHorizontalOverflow,
  openSettingsFromDock,
  selectProjectFromMenu,
} from "./support/browser-seed";
import {
  dispatchStageDockDrag,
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
  try {
    if (session) {
      await session.database.client`
        UPDATE auth."user" SET name = 'Kabiro Administrator', image = NULL WHERE id = ${session.userID}
      `;
    }
  } finally {
    await session?.dispose();
  }
});

test("end-to-end Orchestrator UX: single composer, decoupled threads, DB state persistence, Draft voice toolbar, and Account profile", async ({
  page,
}) => {
  const { projectID, slug, questionTicketID } = await seedOrchestratorUxProject(
    session.database,
    session.userID,
  );
  session.trackProject(projectID);

  await selectProjectFromMenu(page, slug);
  await expect(page.getByRole("region", { name: "Ticket board" })).toBeVisible();

  // 1. Home spatial continuity: calm Top-Right Avatar only, horizontal [✦ 1] pill, bottom-center composer
  await expect(page.locator(".top-dock-right .dock-needs-you-trigger")).toHaveCount(0);
  await expect(page.locator(".top-dock-right .dock-avatar-trigger")).toBeVisible();
  await expect(page.locator(".dock-orchestrator-badge")).toHaveText("1");
  await expect(page.locator(".home-bottom-composer-dock .home-brain-dump")).toBeVisible();

  // 2. Opening Left Chat unmounts Home composer -> never two visible textareas simultaneously
  await page.locator(".dock-orchestrator-button").click();
  await expect(page.locator(".stage-pane-chat")).toBeVisible();
  await expect(page.locator(".home-bottom-composer-dock")).toHaveCount(0);
  await page.locator(".chat-header-switcher-trigger").click();
  const attentionRow = page
    .locator(".chat-thread-switcher .chat-thread-row.is-attention")
    .filter({ hasText: "Clarify billing flow" });
  await expect(attentionRow).toBeVisible();
  await expect(page.locator(".chat-thread-switcher .chat-thread-archive")).toHaveCount(0);
  await page.keyboard.press("Escape");

  // 3. Decoupled Ticket click with Chat CLOSED keeps Chat CLOSED (on normal Ticket card)
  await page.locator(".dock-orchestrator-button").click();
  await expect(page.locator(".stage-pane-chat")).toBeHidden();
  await page
    .getByRole("region", { name: "Ticket board" })
    .getByRole("button", { name: /Ship dark theme tokens/ })
    .click();
  await expect(page.getByRole("article", { name: "Ticket document", exact: true })).toBeVisible();
  await expect(page.locator(".stage-pane-chat")).toBeHidden();

  // 4. Open Chat while viewing Ticket -> Smart Follow syncs to Ticket thread cleanly (no Viewing banner)
  await page.locator(".dock-orchestrator-button").click();
  await expect(page.locator(".chat-composer-context-strip.is-viewing")).toHaveCount(0);
  await expect(page.locator(".chat-header-back")).toBeVisible();
  await expect(page.locator(".chat-header-spec-link")).toHaveCount(0);

  // Switch back to Project Assistant, then switch to the interview Ticket thread via the switcher
  await page.locator(".chat-header-back").click();
  await expect(page.locator(".chat-header-switcher-trigger")).toContainText(
    "Orchestrator UX Proof",
  );
  await page.locator(".chat-header-switcher-trigger").click();
  await page
    .locator(".chat-thread-switcher .chat-thread-row")
    .filter({ hasText: "Clarify billing flow" })
    .click();
  await expect(page.locator(".chat-header-spec-link")).toBeVisible();
  await expect(page.locator(".chat-header-spec-link")).toContainText("Ticket");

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

  // 6. Return to Project Assistant and drill into Build Ticket from Home
  await page.locator(".chat-header-back").click();
  await expect(page.locator(".chat-header-switcher-trigger")).toContainText(
    "Orchestrator UX Proof",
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

  // 7. Close Chat, create manual Ticket via Ideas "+" -> Notion-style Selection Toolbar + Voice + zero AI turns
  await page.locator(".dock-orchestrator-button").click();
  await expect(page.locator(".stage-pane-chat")).toBeHidden();
  await page
    .getByRole("region", { name: "Ideas" })
    .getByRole("button", { name: "New ticket" })
    .click();
  await expect(page.locator(".ticket-draft-workspace")).toBeVisible();
  await expect(page.locator(".stage-pane-chat")).toBeHidden();
  await expect(page.locator(".ticket-draft-workspace .ticket-editor-voice-anchor")).toHaveCount(0);

  await page.getByLabel("Ticket title", { exact: true }).fill("Manual offline spec");
  const desc = page.locator('.ticket-draft-workspace [contenteditable="true"]').first();
  await desc.click();
  await page.keyboard.type("Select this text for toolbar");
  await selectDraftEditorRange(page, 0, 6);
  const toolbar = page.locator(".ticket-draft-workspace .selection-toolbar");
  await expect(toolbar).toBeVisible();
  for (const label of "Text,Heading 1,Heading 2,Heading 3,Bold,Italic,Strikethrough,Code,Link".split(
    ",",
  )) {
    await expect(toolbar.getByRole("button", { name: label, exact: true })).toBeVisible();
  }
  await expect(toolbar.locator(".voice-trigger-button")).toBeVisible();

  await page.getByRole("button", { name: "Park in Ideas", exact: true }).click();
  await expect(page.getByRole("article", { name: "Ticket document", exact: true })).toBeVisible();
  expect(
    await session.database.client`SELECT id FROM kabiro.agent_turn WHERE project_id = ${projectID}`,
  ).toHaveLength(0);

  // 8. Account Profile & Avatar upload in Settings -> Account persists to auth.user & Top Dock
  await openSettingsFromDock(page);
  await expect(page.getByRole("region", { name: "Settings", exact: true }).first()).toBeVisible();
  await page
    .getByRole("navigation", { name: "Settings navigation" })
    .getByRole("button", { name: "Profile & security", exact: true })
    .click();
  const profileSection = page.locator(".access-profile-section");
  await expect(profileSection).toBeVisible();
  await profileSection.getByLabel("Display name").fill("Ada Lovelace");
  await profileSection.locator('input[type="file"]').setInputFiles({
    name: "avatar.png",
    mimeType: "image/png",
    buffer: Buffer.from(ONE_PIXEL_PNG_BASE64, "base64"),
  });
  await profileSection.getByRole("button", { name: "Save profile", exact: true }).click();
  await expect(profileSection.getByRole("status")).toHaveText("Profile saved.");
  await expect(page.locator(".dock-avatar-image")).toBeVisible();
  await expect(page.locator(".dock-avatar-trigger")).toHaveAttribute(
    "aria-label",
    /Account menu for Ada Lovelace/,
  );

  await page.reload();
  await expect(page.locator(".dock-avatar-image")).toBeVisible();
  await expect(page.locator(".dock-avatar-trigger")).toHaveAttribute(
    "aria-label",
    /Account menu for Ada Lovelace/,
  );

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
  await page.locator(".dock-orchestrator-button").hover();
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

  // 3. Wiki 42px WindowChromeBar, Notion block gutter (+ & ⋮⋮), and Selection-to-Ticket
  await page.getByRole("button", { name: "Architecture Notes", exact: true }).click();
  await expect(page.locator(".workspace-window-knowledge .desktop-pane-header")).toContainText(
    "Architecture Notes",
  );
  await expect(page.locator(".knowledge-article")).toContainText("Improve retry jitter");
  const wikiEditable = page.locator('.markdown-editor [contenteditable="true"]').first();
  await expect(wikiEditable).toBeVisible();
  const wikiParagraph = wikiEditable.locator("p").first();
  await wikiParagraph.hover();
  const wikiGutter = page.locator(".workspace-window-knowledge .editor-block-gutter");
  await expect(wikiGutter).toBeVisible();
  const [wikiDocBox, wikiGutterBox] = await Promise.all([
    page.locator(".workspace-window-knowledge .knowledge-document").boundingBox(),
    wikiGutter.boundingBox(),
  ]);
  expect(wikiGutterBox?.x ?? 0).toBeGreaterThanOrEqual((wikiDocBox?.x ?? 0) - 2);
  const pickBlockAction = async (gutter: ReturnType<typeof page.locator>, name: string) => {
    await gutter.getByRole("button", { name: "Block actions" }).click();
    await page.getByRole("menuitem", { name }).click();
  };
  await pickBlockAction(wikiGutter, "Duplicate");
  await expect(wikiEditable.locator("p")).toHaveCount(2);
  await wikiEditable.locator("p").nth(1).hover();
  await pickBlockAction(wikiGutter, "Delete");
  await expect(wikiEditable.locator("p")).toHaveCount(1);
  await wikiParagraph.hover();
  await wikiGutter.getByRole("button", { name: "Add block", exact: true }).click();
  await expect(page.locator(".specification-command-menu")).toBeVisible();
  await page.keyboard.press("Escape");

  await wikiEditable.locator("p").first().click();
  await page.keyboard.press("ControlOrMeta+a");
  const createFromWiki = page.locator(".selection-toolbar").getByRole("button", {
    name: "Create ticket",
    exact: true,
  });
  await expect(createFromWiki).toBeVisible();
  await createFromWiki.click();
  await expect(page.locator(".ticket-draft-workspace")).toBeVisible();
  await expect(page.getByLabel("Ticket title", { exact: true })).toHaveValue(
    "Improve retry jitter for webhook delivery.",
  );

  // 4. Return to Home cleanly
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Home", exact: true }).click();
  await expect(page.getByRole("region", { name: "Ticket board" })).toBeVisible();

  // 5. Natural empty Project Assistant welcome + 3 starters + ⌘K button + Thread Switcher keyboard navigation
  await expect(page.locator(".dock-command-button")).toBeVisible();
  await page.locator(".dock-orchestrator-button").click();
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
  await page.locator(".dock-orchestrator-button").click();
  await page.reload();
  await expect(page.getByRole("region", { name: "Ticket board" })).toBeVisible();
  let releaseTicketRead: (() => void) | undefined;
  const ticketReadHeld = new Promise<void>((resolve) => {
    releaseTicketRead = resolve;
  });
  await page.route("**/_server/**", async (route) => {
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
  await ticketEditor.locator("p").first().hover();
  const ticketGutter = page.locator(".workspace-window-ticket .editor-block-gutter");
  await expect(ticketGutter).toBeVisible();
  await pickBlockAction(ticketGutter, "Heading 2");
  await expect(ticketEditor.locator("h2")).toContainText(
    "Rendered straight from local planning cache.",
  );
  await ticketEditor.locator("h2").first().hover();
  await pickBlockAction(ticketGutter, "Duplicate");
  await expect(ticketEditor.locator("h2")).toHaveCount(2);
  await ticketEditor.locator("h2").nth(1).hover();
  await pickBlockAction(ticketGutter, "Move up");
  await ticketEditor.locator("h2").first().hover();
  await pickBlockAction(ticketGutter, "Delete");
  await expect(ticketEditor.locator("h2")).toHaveCount(1);
  await expect(
    page.locator(".workspace-window-ticket .ticket-eyebrow-left > .ticket-meta-ref"),
  ).toBeHidden();
  await expect(
    page
      .locator(".workspace-window-ticket")
      .getByRole("button", { name: /Open Ticket chat|Close Ticket chat/ }),
  ).toHaveCount(0);

  // 7. Round Orchestrator icon, wallpaper cache, and Drag-to-Split Drop Left / Drop Right
  await page.getByRole("button", { name: "Home", exact: true }).click();
  await expect(page.getByRole("region", { name: "Ticket board" })).toBeVisible();
  await expect(page.locator(".home-dump-attention-pill")).toHaveCount(0);
  const orchBox = await page.locator(".dock-orchestrator-button").boundingBox();
  expect(orchBox).toBeTruthy();
  expect(Math.round(orchBox?.width ?? 0)).toBe(36);
  expect(Math.round(orchBox?.height ?? 0)).toBe(36);

  const cachedBg = await page.evaluate(() => localStorage.getItem("kabiro:bg:last"));
  expect(cachedBg).toBe("seaport-at-sunrise");

  await dispatchStageDockDrag(page, "wiki", 0.8, ["dragenter", "dragover"]);
  await expect(page.locator(".stage-drop-overlay")).toBeVisible();
  await expect(page.locator(".stage-drop-overlay")).toHaveCSS("position", "absolute");
  await expect(page.locator(".stage-drop-overlay")).toHaveCSS("pointer-events", "none");
  await dispatchStageDockDrag(page, "wiki", 0.8, ["drop"]);
  await expect(page.locator(".stage-drop-overlay")).toHaveCount(0);
  await expect(page.locator(".desktop-stage")).toHaveAttribute("data-split", "true");
  await expect(page.locator(".workspace-window-knowledge")).toHaveAttribute(
    "data-slot",
    "secondary",
  );
  await expect(page.locator(".workspace-window-knowledge .desktop-pane-header")).toHaveAttribute(
    "data-draggable-header",
    "true",
  );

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

  await page.locator(".top-dock-pill").getByRole("button", { name: "Wiki", exact: true }).click();
  await page.locator(".dock-orchestrator-button").click();
  await expect(page.locator(".chat-surface")).toBeVisible();
  await expect(page.locator(".workspace-window-knowledge .desktop-pane-header")).toHaveAttribute(
    "data-draggable-header",
    "false",
  );
  await expect(page.locator(".workspace-window-knowledge .window-swap-button")).toHaveCount(0);

  await page.getByRole("button", { name: "Home", exact: true }).click();
  await expect(page.locator(".chat-surface")).toBeVisible();
  await dispatchStageDockDrag(page, "wiki", 0.2, ["dragenter", "drop"]);
  await expect(page.locator(".desktop-stage")).toHaveAttribute("data-split", "true");
  await expect(page.locator(".workspace-window-knowledge")).toHaveAttribute("data-slot", "primary");
  await expect(page.locator(".stage-pane-chat")).toBeHidden();
});
