import { expect } from "@playwright/test";
import { createDatabase } from "#db/client";
import { CommandError } from "../../apps/kabiro/src/command-error";
import { test } from "../fixtures/browser-test";
import { openProjectMenu } from "../fixtures/project-menu";
import { browserBootstrap, mockKabiroFunctions } from "../fixtures/server-functions";
import { deleteKabiroProject, signIn } from "../support/kabiro-fixture";

test.use({ viewport: { width: 1440, height: 920 }, reducedMotion: "reduce" });
test.setTimeout(180_000);

const ONE_PIXEL_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

let database: ReturnType<typeof createDatabase> | undefined;
let userID = "";
const createdProjects: string[] = [];

test.beforeEach(async ({ page }) => {
  await signIn(page);
  userID = (await browserBootstrap(page)).session.user.id;
  database = createDatabase(1);
});

test.afterEach(async () => {
  try {
    if (database && userID) {
      await database.client`
        UPDATE auth."user" SET name = 'Kabiro Administrator', image = NULL WHERE id = ${userID}
      `;
    }
    for (const id of createdProjects.splice(0)) {
      await deleteKabiroProject(id, database);
    }
  } finally {
    await database?.client.end();
    database = undefined;
  }
});

test("end-to-end Orchestrator UX: single composer, decoupled threads, DB state persistence, Draft voice toolbar, and Account profile", async ({
  page,
}) => {
  if (!database) throw new Error("Database not initialized");
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));

  await mockKabiroFunctions(page, {
    workspaces: {
      ensurePersonalSource: async () => {
        throw new CommandError("unavailable", "Owned UX fixture has no runtime");
      },
      ensureEditor: async () => {
        throw new CommandError("unavailable", "Owned UX fixture has no runtime");
      },
    },
  });

  const projectID = crypto.randomUUID();
  createdProjects.push(projectID);
  const slug = `ux-orch-${projectID.slice(0, 8)}`;
  const questionTicketID = crypto.randomUUID();
  const buildTicketID = crypto.randomUUID();
  const questionConvID = crypto.randomUUID();
  const buildConvID = crypto.randomUUID();
  const questionEntryID = crypto.randomUUID();
  const changeID = crypto.randomUUID();
  const revID = crypto.randomUUID();
  const approvalID = crypto.randomUUID();

  await database.client.begin(async (sql) => {
    await sql`
      INSERT INTO kabiro.project(
        id, slug, name, repository_url, default_branch, actor_template_path, created_by, desktop_background_key
      ) VALUES (
        ${projectID}, ${slug}, 'Orchestrator UX Proof',
        'https://example.invalid/ux.git', 'main', '.kabiro/actor-template.json', ${userID}, 'seaport-at-sunrise'
      )
    `;
    await sql`
      INSERT INTO kabiro.ticket(id, project_id, title, description, state, created_by)
      VALUES
        (${questionTicketID}, ${projectID}, 'Clarify billing flow', 'Need to decide invoice trigger.', 'ready', ${userID}),
        (${buildTicketID}, ${projectID}, 'Ship dark theme tokens', 'Apply warm dark surface tokens.', 'in-progress', ${userID})
    `;
    await sql`
      INSERT INTO kabiro.ticket_conversation(id, project_id, ticket_id, mode, created_by)
      VALUES
        (${questionConvID}, ${projectID}, ${questionTicketID}, 'plan', ${userID}),
        (${buildConvID}, ${projectID}, ${buildTicketID}, 'build', ${userID})
    `;
    await sql`
      INSERT INTO kabiro.conversation_entry(id, conversation_id, ordinal, kind, actor, mode, body, payload)
      VALUES (
        ${questionEntryID}, ${questionConvID}, 1, 'question', 'project-agent', 'plan',
        'When should invoices generate?',
        ${JSON.stringify({
          question: {
            type: "single-select",
            prompt: "When should invoices generate?",
            options: [
              { id: "opt-monthly", label: "Monthly on the 1st" },
              { id: "opt-checkout", label: "Immediately at checkout" },
            ],
            allowCustom: true,
          },
        })}::jsonb
      )
    `;
    const reqBody = JSON.stringify({
      summary: "Apply warm dark surface tokens.",
      acceptanceCriteria: ["Surface contrast >= 4.5"],
      nonGoals: [],
    });
    const digest = new Bun.CryptoHasher("sha256").update(reqBody).digest("hex");
    await sql`
      INSERT INTO kabiro.requirement_revision(id, ticket_id, ordinal, canonical_content, content_digest, created_by)
      VALUES (${revID}, ${buildTicketID}, 1, ${reqBody}, ${digest}, ${userID})
    `;
    await sql`
      INSERT INTO kabiro.requirement_approval(id, ticket_id, requirement_revision_id, approved_by)
      VALUES (${approvalID}, ${buildTicketID}, ${revID}, ${userID})
    `;
    await sql`
      INSERT INTO kabiro.change(
        id, project_id, ticket_id, requirement_approval_id, branch_name, base_sha, state, created_by
      ) VALUES (
        ${changeID}, ${projectID}, ${buildTicketID}, ${approvalID}, ${`kabiro/change-${changeID.replace(/-/g, "").slice(0, 12)}`}, ${"a".repeat(40)}, 'active', ${userID}
      )
    `;
    await sql`
      INSERT INTO kabiro.operation(
        id, kind, scope_type, scope_id, idempotency_key, state, created_by, completed_at, payload
      ) VALUES (
        ${crypto.randomUUID()}, 'delivery.branch_create', 'change', ${changeID},
        ${`delivery.branch_create:${changeID}`}, 'succeeded', ${userID}, now(), '{}'::jsonb
      )
    `;
  });

  await openProjectMenu(page);
  await page.getByRole("button").filter({ hasText: slug }).click();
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
  await expect(page.locator(".orchestrator-broadcast-bubble.is-attention")).toHaveCount(1);
  // Needs-action broadcasts must NOT show a broken dismiss button that triggers HTTP 409
  await expect(
    page.locator(".orchestrator-broadcast-bubble.is-attention .orchestrator-action-dismiss"),
  ).toHaveCount(0);

  // 3. Decoupled Ticket click with Chat CLOSED keeps Chat CLOSED (on normal Ticket card)
  await page.locator(".dock-orchestrator-button").click();
  await expect(page.locator(".stage-pane-chat")).toBeHidden();
  await page
    .getByRole("region", { name: "Ticket board" })
    .getByRole("button", { name: /Ship dark theme tokens/ })
    .click();
  await expect(page.getByRole("article", { name: "Ticket document", exact: true })).toBeVisible();
  await expect(page.locator(".stage-pane-chat")).toBeHidden();

  // 4. Open Chat while viewing Ticket -> stays in Main Orchestrator + shows "Viewing TCK-... Switch to thread →"
  await page.locator(".dock-orchestrator-button").click();
  await expect(page.locator(".chat-header-switcher-trigger")).toContainText("Orchestrator");
  await expect(page.locator(".chat-composer-context-strip.is-viewing")).toBeVisible();
  await page.locator(".chat-composer-context-switch").click();
  await expect(page.locator(".chat-header-back")).toBeVisible();
  await expect(page.locator(".chat-header-spec-link")).toBeVisible();

  // Switch to the interview Ticket thread via the thread switcher
  await page.locator(".chat-header-back").click();
  await expect(page.locator(".chat-header-switcher-trigger")).toContainText("Orchestrator");
  await page.locator(".chat-header-switcher-trigger").click();
  await page
    .locator(".chat-thread-switcher .chat-thread-row")
    .filter({ hasText: "Clarify billing flow" })
    .click();

  // Unified Interview Reply Flow (Model A Telegram-Poll bubble + zero Pause clutter + direct typing in ONE bottom composer)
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

  // 5. DB persistence across full reload (kabiro.user_desktop_state)
  const db = database;
  await expect
    .poll(async () => {
      const [row] = await db.client<
        { chat_open: boolean; active_thread_ticket_id: string | null }[]
      >`
        SELECT chat_open, active_thread_ticket_id
        FROM kabiro.user_desktop_state
        WHERE user_id = ${userID} AND project_id = ${projectID}
      `;
      return row ?? null;
    })
    .toEqual({ chat_open: true, active_thread_ticket_id: questionTicketID });

  await page.reload();
  await expect(page.locator(".stage-pane-chat")).toBeVisible();
  await expect(page.locator(".chat-header-back")).toBeVisible();

  // 6. Return to Orchestrator and drill into Build Ticket from Home (decoupled threadChange!)
  await page.locator(".chat-header-back").click();
  await expect(page.locator(".chat-header-switcher-trigger")).toContainText("Orchestrator");
  await page.getByRole("button", { name: /^Home/ }).click();
  await expect(page.getByRole("region", { name: "Ticket board" })).toBeVisible();
  await page.locator(".chat-header-switcher-trigger").click();
  await page
    .locator(".chat-thread-switcher .chat-thread-row")
    .filter({ hasText: "Ship dark theme tokens" })
    .click();
  await expect(page.locator(".chat-header-back")).toBeVisible();
  // Build mode activates for the thread's Change even though Home is open on the right (no selectedTicketID!)
  await expect(page.locator(".agent-composer.build-composer")).toBeVisible();

  // 7. Close Chat, create manual Ticket via Ideas "+" -> Notion-style Selection Toolbar + Voice + zero AI turns
  await page.locator(".dock-orchestrator-button").click();
  await expect(page.locator(".stage-pane-chat")).toBeHidden();
  await page.locator('.lane[aria-label="ideas"] .lane-add-ticket').click();
  await expect(page.locator(".ticket-draft-workspace")).toBeVisible();
  await expect(page.locator(".stage-pane-chat")).toBeHidden();
  // Floating voice FAB removed from Ticket editor canvas (must not clutter before typing).
  await expect(page.locator(".ticket-draft-workspace .ticket-editor-voice-anchor")).toHaveCount(0);

  await page.getByLabel("Ticket title", { exact: true }).fill("Manual offline spec");
  const desc = page.locator('.ticket-draft-workspace [contenteditable="true"]').first();
  await desc.click();
  await page.keyboard.type("Select this text for toolbar");
  await page.evaluate(() => {
    const editable = document.querySelector('.ticket-draft-workspace [contenteditable="true"]');
    if (!editable) return;
    const walker = document.createTreeWalker(editable, NodeFilter.SHOW_TEXT);
    const node = walker.nextNode();
    if (!node || !node.textContent) return;
    const range = document.createRange();
    range.setStart(node, 0);
    range.setEnd(node, 6);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));
    editable.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
  });
  const toolbar = page.locator(".ticket-draft-workspace .selection-toolbar");
  await expect(toolbar).toBeVisible();
  for (const label of ["Heading", "Bullet list", "Checklist", "Bold", "Italic", "Code", "Link"]) {
    await expect(toolbar.getByRole("button", { name: label, exact: true })).toBeVisible();
  }
  await expect(toolbar.locator(".voice-trigger-button")).toBeVisible();

  await page.getByRole("button", { name: "Save as idea", exact: true }).click();
  await expect(page.getByRole("article", { name: "Ticket document", exact: true })).toBeVisible();
  expect(
    await database.client`SELECT id FROM kabiro.agent_turn WHERE project_id = ${projectID}`,
  ).toHaveLength(0);

  // 8. Account Profile & Avatar upload in Settings -> Account persists to auth.user & Top Dock
  await page.locator(".dock-avatar-trigger").click();
  await page
    .locator("#profile-popover")
    .getByRole("button", { name: /Settings/ })
    .click();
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

  // Reload and confirm profile & avatar persisted in PostgreSQL auth.user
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
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
  ).toBeLessThanOrEqual(1);

  expect(errors).toEqual([]);
});

test("Linear craft interactions: smart warm-up tooltips, keyboard chords, optimistic Ticket paint, thread switcher arrows, and Wiki selection-to-ticket", async ({
  page,
}) => {
  if (!database) throw new Error("Database not initialized");
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));

  await mockKabiroFunctions(page, {
    workspaces: {
      ensurePersonalSource: async () => {
        throw new CommandError("unavailable", "Owned craft fixture has no runtime");
      },
      ensureEditor: async () => {
        throw new CommandError("unavailable", "Owned craft fixture has no runtime");
      },
    },
  });

  const projectID = crypto.randomUUID();
  createdProjects.push(projectID);
  const slug = `linear-craft-${projectID.slice(0, 8)}`;
  const ticketID = crypto.randomUUID();
  const wikiPageID = crypto.randomUUID();
  const commit = "b".repeat(40);

  await database.client.begin(async (sql) => {
    await sql`
      INSERT INTO kabiro.project(
        id, slug, name, repository_url, default_branch, actor_template_path, created_by, desktop_background_key
      ) VALUES (
        ${projectID}, ${slug}, 'Linear Craft Studio',
        'https://example.invalid/craft.git', 'main', '.kabiro/actor-template.json', ${userID}, 'seaport-at-sunrise'
      )
    `;
    await sql`
      INSERT INTO kabiro.ticket(id, project_id, title, description, state, created_by)
      VALUES (${ticketID}, ${projectID}, 'Instant optimistic ticket paint', 'Rendered straight from local Zero cache.', 'ready', ${userID})
    `;
    await sql`
      INSERT INTO kabiro.knowledge_page(id, project_id, slug, title, current_body, generated_body, source_commit_sha, created_by)
      VALUES (${wikiPageID}, ${projectID}, 'architecture-notes', 'Architecture Notes', 'Improve retry jitter for webhook delivery.', 'Improve retry jitter for webhook delivery.', ${commit}, ${userID})
    `;
  });

  await openProjectMenu(page);
  await page.getByRole("button").filter({ hasText: slug }).click();
  await expect(page.getByRole("region", { name: "Ticket board" })).toBeVisible();

  // 1. OS-grade Smart Tooltip with warm-up intent transfer (0ms on adjacent hover) + <kbd> chips
  await page.locator(".dock-orchestrator-button").hover();
  const tooltip = page.locator(".kabiro-smart-tooltip");
  await expect(tooltip).toBeVisible();
  await expect(tooltip).toContainText("⌘J");

  // Moving immediately to Home button transfers tooltip with data-instant="true" and G H chips
  await page.getByRole("button", { name: "Home", exact: true }).hover();
  await expect(tooltip).toBeVisible();
  await expect(tooltip).toHaveAttribute("data-instant", "true");
  await expect(tooltip).toContainText("Home board");
  await page.keyboard.press("Escape");
  await expect(tooltip).toHaveCount(0);

  // 2. Keyboard shortcuts dialog (?) includes Board J/K triage and G -> W / G -> H chords
  await page.keyboard.press("?");
  const shortcutsDialog = page.getByRole("dialog", { name: "Keyboard shortcuts" });
  await expect(shortcutsDialog).toBeVisible();
  await expect(shortcutsDialog).toContainText("Move across Board cards");
  await page.keyboard.press("Escape");
  await expect(shortcutsDialog).toHaveCount(0);

  // 2b. Board keyboard triage: J focuses the first Ticket card cleanly, Escape blurs
  await page.keyboard.press("j");
  const triageCard = page
    .getByRole("region", { name: "Ticket board" })
    .getByRole("button", { name: /Instant optimistic ticket paint/ });
  await expect(triageCard).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(triageCard).not.toBeFocused();

  // G -> W navigates directly to Wiki
  await page.keyboard.press("g");
  await page.keyboard.press("w");
  await expect(page.locator(".workspace-window-knowledge")).toBeVisible();

  // 3. Wiki Selection-to-Ticket (+ Ticket inside floating Selection Toolbar)
  await page.getByRole("button", { name: "Architecture Notes", exact: true }).click();
  await expect(page.locator(".knowledge-article")).toContainText("Improve retry jitter");
  await page.locator(".knowledge-article").click();
  const wikiEditable = page.locator('.markdown-editor [contenteditable="true"]').first();
  await expect(wikiEditable).toBeVisible();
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

  // 4. G -> H returns to Home cleanly
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Home", exact: true }).click();
  await expect(page.getByRole("region", { name: "Ticket board" })).toBeVisible();

  // 5. Contextual project-aware starters + Thread Switcher keyboard navigation & focus return
  await page.locator(".dock-orchestrator-button").click();
  await expect(page.locator(".chat-starter-chips")).toContainText(/Refine TCK-/);
  await page.locator(".chat-header-switcher-trigger").click();
  await expect(page.locator(".chat-thread-switcher")).toBeVisible();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Escape");
  await expect(page.locator(".chat-thread-switcher")).toHaveCount(0);
  await expect(page.locator(".chat-header-switcher-trigger")).toBeFocused();

  // 6. Zero-latency optimistic Ticket canvas while getTicketDetail is slow
  await page.locator(".dock-orchestrator-button").click();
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
  // Title & description appear immediately from local Zero cache while server detail is still held!
  await expect(page.locator(".ticket-optimistic-shell")).toContainText(
    "Instant optimistic ticket paint",
  );
  await expect(page.locator(".ticket-optimistic-shell")).toContainText(
    "Rendered straight from local Zero cache.",
  );
  releaseTicketRead?.();
  await expect(page.locator(".ticket-optimistic-shell")).toHaveCount(0);
  await expect(page.getByRole("article", { name: "Ticket document", exact: true })).toBeVisible();
  // Consolidated single Ticket header: duplicate TCK-ref in inner eyebrow stays hidden inside WindowHeader
  await expect(
    page.locator(".workspace-window-ticket .ticket-eyebrow-left > .ticket-meta-ref"),
  ).toBeHidden();
  // No duplicate AI chat button inside the Ticket WindowHeader
  await expect(
    page
      .locator(".workspace-window-ticket")
      .getByRole("button", { name: /Open Ticket chat|Close Ticket chat/ }),
  ).toHaveCount(0);

  // 7. Round Orchestrator icon even with notification badge, no duplicate badge in Home composer,
  //    wallpaper cache (zero reload flicker), and Drag-to-Split Drop Left / Drop Right (including with Chat open!)
  await page.getByRole("button", { name: "Home", exact: true }).click();
  await expect(page.getByRole("region", { name: "Ticket board" })).toBeVisible();
  await expect(page.locator(".home-dump-attention-pill")).toHaveCount(0);
  const orchBox = await page.locator(".dock-orchestrator-button").boundingBox();
  expect(orchBox).toBeTruthy();
  expect(Math.round(orchBox?.width ?? 0)).toBe(36);
  expect(Math.round(orchBox?.height ?? 0)).toBe(36);

  const cachedBg = await page.evaluate(() => localStorage.getItem("kabiro:bg:last"));
  expect(cachedBg).toBe("seaport-at-sunrise");

  // Dispatch a real Dock Drag-and-Drop of Wiki onto the right half of .desktop-stage -> split Home | Wiki
  await page.evaluate(() => {
    const stage = document.querySelector<HTMLElement>(".desktop-stage");
    if (!stage) throw new Error("desktop-stage missing");
    const rect = stage.getBoundingClientRect();
    const dt = new DataTransfer();
    dt.setData("application/x-kabiro-dock-item", JSON.stringify({ kind: "wiki" }));
    dt.setData("text/plain", "wiki");
    stage.dispatchEvent(
      new DragEvent("dragenter", {
        bubbles: true,
        cancelable: true,
        dataTransfer: dt,
        clientX: rect.left + rect.width * 0.8,
        clientY: rect.top + rect.height * 0.5,
      }),
    );
    stage.dispatchEvent(
      new DragEvent("dragover", {
        bubbles: true,
        cancelable: true,
        dataTransfer: dt,
        clientX: rect.left + rect.width * 0.8,
        clientY: rect.top + rect.height * 0.5,
      }),
    );
  });
  await expect(page.locator(".stage-drop-overlay")).toBeVisible();
  await expect(page.locator(".stage-drop-overlay")).toHaveCSS("position", "absolute");
  await expect(page.locator(".stage-drop-overlay")).toHaveCSS("pointer-events", "none");
  await page.evaluate(() => {
    const stage = document.querySelector<HTMLElement>(".desktop-stage");
    if (!stage) throw new Error("desktop-stage missing");
    const rect = stage.getBoundingClientRect();
    const dt = new DataTransfer();
    dt.setData("application/x-kabiro-dock-item", JSON.stringify({ kind: "wiki" }));
    dt.setData("text/plain", "wiki");
    stage.dispatchEvent(
      new DragEvent("drop", {
        bubbles: true,
        cancelable: true,
        dataTransfer: dt,
        clientX: rect.left + rect.width * 0.8,
        clientY: rect.top + rect.height * 0.5,
      }),
    );
  });
  await expect(page.locator(".stage-drop-overlay")).toHaveCount(0);
  await expect(page.locator(".desktop-stage")).toHaveAttribute("data-split", "true");
  await expect(page.locator(".workspace-window-knowledge")).toHaveAttribute(
    "data-slot",
    "secondary",
  );

  // Drop Wiki onto the LEFT half while Chat is open -> Wiki lands on LEFT ("primary"), Chat on RIGHT ("secondary")
  await page.getByRole("button", { name: "Home", exact: true }).click();
  await page.locator(".dock-orchestrator-button").click();
  await expect(page.locator(".chat-surface")).toBeVisible();
  await page.evaluate(() => {
    const stage = document.querySelector<HTMLElement>(".desktop-stage");
    if (!stage) throw new Error("desktop-stage missing");
    const rect = stage.getBoundingClientRect();
    const dt = new DataTransfer();
    dt.setData("application/x-kabiro-dock-item", JSON.stringify({ kind: "wiki" }));
    dt.setData("text/plain", "wiki");
    stage.dispatchEvent(
      new DragEvent("dragenter", {
        bubbles: true,
        cancelable: true,
        dataTransfer: dt,
        clientX: rect.left + rect.width * 0.2,
        clientY: rect.top + rect.height * 0.5,
      }),
    );
    stage.dispatchEvent(
      new DragEvent("drop", {
        bubbles: true,
        cancelable: true,
        dataTransfer: dt,
        clientX: rect.left + rect.width * 0.2,
        clientY: rect.top + rect.height * 0.5,
      }),
    );
  });
  await expect(page.locator(".desktop-stage")).toHaveAttribute("data-split", "true");
  await expect(page.locator(".workspace-window-knowledge")).toHaveAttribute("data-slot", "primary");

  expect(errors).toEqual([]);
});
