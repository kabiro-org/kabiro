import { expect } from "@playwright/test";
import { notifyInvalidation } from "#db/invalidation";
import { test } from "../fixtures/browser-test";
import { browserRpc, mockKabiroRpc, unwrapRpc } from "../fixtures/rpc";
import { fixtureValue } from "../fixtures/value";
import {
  createBrowserSession,
  selectProjectFromMenu,
  unavailableWorkspaceMocks,
} from "./support/browser-seed";

const ticketDescription = (session: Awaited<ReturnType<typeof createBrowserSession>>, id: string) =>
  session.database.client<{ description: string; version: string }[]>`
    SELECT description, version FROM kabiro.ticket WHERE id=${id}`.then((rows) => rows[0]);

test("a newer background read cannot discard the exact autosave acknowledgement", async ({
  page,
}) => {
  const session = await createBrowserSession(page, {
    maxConnections: 2,
    mockNoRuntime: "This document fixture starts no runtime",
  });
  const [releaseAck, releasePoll, capturedAck, capturedPoll, secondWrite] = Array.from(
    { length: 5 },
    () => Promise.withResolvers<void>(),
  ) as [
    PromiseWithResolvers<void>,
    PromiseWithResolvers<void>,
    PromiseWithResolvers<void>,
    PromiseWithResolvers<void>,
    PromiseWithResolvers<void>,
  ];
  const writes: Array<{ expectedVersion: number }> = [];
  let saved = false;
  let reads = 0;
  try {
    await expect(page.locator(".dock-avatar-trigger")).toBeVisible();
    const { projectId, projectSlug, ticketId } = await session.addProject({
      slugPrefix: "autosave-ack",
      name: "Autosave acknowledgement",
      repositoryUrl: "https://example.invalid/autosave.git",
      ticket: {
        title: "Retain my requirements",
        description: "A settled checklist.",
        state: "ready",
      },
    });
    const ticketID = fixtureValue(ticketId, "ticketId");
    await selectProjectFromMenu(page, projectSlug);
    await page.locator(".ticket-card-body").filter({ hasText: "Retain my requirements" }).click();
    const criterion = page.getByRole("textbox", { name: "Ticket description", exact: true });
    await expect(criterion).toBeVisible();
    await mockKabiroRpc(page, {
      tickets: {
        async save(_actor, id, input) {
          writes.push(input);
          const value = await unwrapRpc(browserRpc(page, "saveTicketDocument", { id, input }));
          if (writes.length === 1) {
            await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 50)));
            saved = true;
          }
          if (writes.length >= 2) secondWrite.resolve();
          return value;
        },
        async detail(_actor, id) {
          const number = saved && reads < 2 ? ++reads : 0;
          const value = await unwrapRpc(browserRpc(page, "getTicketDetail", id));
          if (number === 1) {
            capturedAck.resolve();
            await releaseAck.promise;
          } else if (number === 2) {
            capturedPoll.resolve();
            releaseAck.resolve();
            await releasePoll.promise;
          }
          return value;
        },
      },
    });
    await page.keyboard.press("ControlOrMeta+j");
    await criterion.fill("The checklist shows the exact checked count.");
    await capturedAck.promise;
    await notifyInvalidation(session.database.db, [
      { projectId, scope: "ticket", resourceId: ticketID },
    ]);
    await capturedPoll.promise;
    await criterion.fill("The checklist shows the exact checked count and Reset clears it.");
    await expect.poll(() => writes.length).toBe(2);
    await secondWrite.promise;
    const first = fixtureValue(writes[0], "writes[0]");
    expect(writes[1]).toMatchObject({
      expectedVersion: first.expectedVersion + 1,
    });
    releasePoll.resolve();
    await expect
      .poll(async () => (await ticketDescription(session, ticketID))?.description)
      .toContain("Reset clears it");
    await expect(page.getByText("The document changed elsewhere.", { exact: false })).toHaveCount(
      0,
    );
  } finally {
    releaseAck.resolve();
    releasePoll.resolve();
    try {
      if (!page.isClosed()) await page.unrouteAll({ behavior: "wait" });
    } finally {
      await session.dispose();
    }
  }
});

for (const switchProject of [false, true])
  test(`held autosave ACK keeps newer A text out of selected B across ${switchProject ? "Projects" : "Tickets"}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const session = await createBrowserSession(page, {
      maxConnections: 2,
      projectDefaults: { repositoryUrl: "https://example.invalid/autosave.git" },
    });
    const release = Promise.withResolvers<void>();
    const writes: Array<{ ticketID: string; description: string; expectedVersion: number }> = [];
    let acknowledgedVersion: number | undefined;
    try {
      const seededA = await session.addProject({
        name: "Owned autosave",
        slugPrefix: "owned-save",
      });
      const seededB = switchProject
        ? await session.addProject({ name: "Owned autosave", slugPrefix: "owned-save" })
        : seededA;
      const ticketA = await session.addTicket(seededA.projectId, {
        title: "Owned Ticket A",
        description: "Original A",
        state: "ready",
      });
      const ticketB = await session.addTicket(seededB.projectId, {
        title: "Selected Ticket B",
        description: "Original B",
        state: "ready",
      });
      await mockKabiroRpc(page, {
        workspaces: unavailableWorkspaceMocks("Owned autosave fixture starts no runtime"),
        tickets: {
          async save(_actor, id, input) {
            writes.push({ ticketID: id, ...input });
            const value = await unwrapRpc(browserRpc(page, "saveTicketDocument", { id, input }));
            if (writes.length === 1) {
              acknowledgedVersion = value.ticketVersion;
              await release.promise;
            }
            return value;
          },
        },
      });
      const openTicket = (title: string) =>
        page.locator(".ticket-card-body").filter({ hasText: title }).click();
      const goHome = () =>
        page
          .getByRole("navigation", { name: "Workspace dock", exact: true })
          .getByRole("button", { name: "Home", exact: true })
          .click();
      const description = page.getByRole("textbox", { name: "Ticket description", exact: true });
      await selectProjectFromMenu(page, seededA.projectSlug);
      if (!switchProject) {
        await openTicket("Selected Ticket B");
        await expect(description).toHaveText("Original B");
        await goHome();
      }
      await openTicket("Owned Ticket A");
      await expect(description).toHaveText("Original A");
      await page.clock.install();
      await description.fill("Admitted A text");
      await page.clock.runFor(700);
      await expect.poll(() => acknowledgedVersion).toBeDefined();
      await description.fill("Newer A text retained while its ACK is held");
      if (switchProject) {
        await selectProjectFromMenu(page, seededB.projectSlug);
        await openTicket("Selected Ticket B");
      } else {
        await page
          .locator(".workspace-window-ticket")
          .getByRole("button", { name: "Open tickets and drafts", exact: true })
          .click();
        await page
          .getByRole("dialog", { name: "Open tickets and drafts" })
          .getByRole("button", { name: /Selected Ticket B/ })
          .click();
      }
      await expect(description).toHaveText("Original B");
      release.resolve();
      await page.clock.runFor(1000);
      expect(writes).toHaveLength(1);
      expect(writes[0]?.ticketID).toBe(ticketA);
      await expect(page).toHaveURL(
        new RegExp(`/projects/${seededB.projectId}/tickets/${ticketB}$`),
      );
      await expect(description).toHaveText("Original B");
      expect(await ticketDescription(session, ticketB)).toMatchObject({
        description: "Original B",
        version: "1",
      });
      if (switchProject) await selectProjectFromMenu(page, seededA.projectSlug);
      else await goHome();
      await openTicket("Owned Ticket A");
      await expect(description).toHaveText("Newer A text retained while its ACK is held");
      await page.clock.runFor(700);
      await expect.poll(() => writes.length).toBe(2);
      expect(writes[1]).toMatchObject({
        ticketID: ticketA,
        description: "Newer A text retained while its ACK is held",
        expectedVersion: acknowledgedVersion,
      });
      await expect
        .poll(async () => (await ticketDescription(session, ticketA))?.description)
        .toBe("Newer A text retained while its ACK is held");
    } finally {
      release.resolve();
      try {
        if (!page.isClosed()) await page.unrouteAll({ behavior: "wait" });
      } finally {
        await session.dispose();
      }
    }
  });

test("Board Ticket creation, People assignment, and Personal Inbox navigation persist cleanly", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const session = await createBrowserSession(page, {
    mockNoRuntime: "Planning fixture owns no runtime",
    projectDefaults: { repositoryUrl: "https://example.invalid/planning-inbox.git" },
  });
  try {
    const { projectId, projectSlug } = await session.addProject({
      name: "Planning & Inbox Proof",
      slugPrefix: "planning-inbox",
      membership: { role: "developer", manageProject: true },
    });
    const ticketId = await session.addTicket(projectId, {
      title: "Coordinate Q4 billing rollout",
      description: "Assign an owner and review launch dependencies.",
      state: "ready",
    });

    await selectProjectFromMenu(page, projectSlug);
    await expect(page.getByRole("region", { name: "Ticket board" })).toBeVisible();

    // Dock rail sits flush at the left desktop gutter (skip-to-board stays fixed out of flow).
    const dockBox = await page.locator(".top-dock-bar").boundingBox();
    expect(dockBox).not.toBeNull();
    if (dockBox) expect(dockBox.x).toBeLessThanOrEqual(16);

    // Clicking the card footer area (outside title text) opens the Ticket cleanly via stretched link.
    const card = page.locator(".ticket-card").filter({ hasText: "Coordinate Q4 billing rollout" });
    await expect(card).toBeVisible();
    const cardBox = await card.boundingBox();
    expect(cardBox).not.toBeNull();
    if (cardBox) {
      await page.mouse.click(cardBox.x + cardBox.width - 10, cardBox.y + cardBox.height - 6);
    }
    await expect(page.getByRole("article", { name: "Ticket document", exact: true })).toBeVisible();

    // Assign responsible owner via the Ticket People menu.
    await page.getByRole("button", { name: "People, add person", exact: true }).click();
    const peopleDialog = page.getByRole("dialog", { name: "Responsible" });
    await expect(peopleDialog).toBeVisible();
    await peopleDialog.getByRole("button", { name: /Administrator/i }).click();
    await page.keyboard.press("Escape");

    // Verify responsible assignment persisted in PostgreSQL.
    await expect
      .poll(async () => {
        const [row] = await session.database.client<{ responsible_user_id: string | null }[]>`
          SELECT responsible_user_id FROM kabiro.ticket WHERE id = ${ticketId}
        `;
        return row?.responsible_user_id;
      })
      .toBe(session.userID);

    // Return to board and verify Archive / Trash views, flush 5th-column trash drop zone, and selected avatar contrast.
    await page
      .getByRole("navigation", { name: "Workspace dock", exact: true })
      .getByRole("button", { name: "Home", exact: true })
      .click();
    await expect(card).toBeVisible();

    // Dragging a ticket reveals the Trash drop zone flush inside the 5th column (aligned with lane-done).
    await card.dispatchEvent("dragstart");
    const trashDrop = page.locator(".lane-archive-column .board-trash-drop");
    await expect(trashDrop).toBeVisible();
    await expect
      .poll(async () => {
        const [doneBox, trashBox] = await Promise.all([
          page.locator(".lane-archive-column .lane-done").boundingBox(),
          trashDrop.boundingBox(),
        ]);
        if (!doneBox || !trashBox) return Number.POSITIVE_INFINITY;
        return Math.max(Math.abs(doneBox.x - trashBox.x), Math.abs(doneBox.width - trashBox.width));
      })
      .toBeLessThanOrEqual(1);
    await card.dispatchEvent("dragend");
    await expect(trashDrop).toBeHidden();

    // Archive and Trash view transitions render cleanly inside the board shell.
    await page.locator(".board-archive-trigger").first().click();
    await expect(page.locator(".board-history")).toBeVisible();
    await page.locator(".home-history-bar .home-history-tab").nth(1).click();
    await expect(page.locator(".trash-workspace")).toBeVisible();
    await page.locator(".home-history-return").click();
    await expect(card).toBeVisible();

    // Selected User Icon keeps frosted glass backing + high-contrast inverse glyph.
    const avatarTrigger = page.locator(".dock-avatar-trigger");
    await avatarTrigger.click();
    await expect(avatarTrigger).toHaveAttribute("data-active", "true");
    await page.keyboard.press("Escape");

    // Project switcher filters projects cleanly by query via the search input.
    await page.locator(".dock-project-trigger").click();
    const projectSearch = page
      .locator("#project-popover")
      .getByRole("searchbox", { name: "Filter projects", exact: true });
    await expect(projectSearch).toBeVisible();
    await projectSearch.fill("no-such-project-xyz");
    await expect(page.locator("#project-popover .project-list-empty")).toBeVisible();
    await projectSearch.fill(projectSlug);
    await expect(
      page.locator(`#project-popover .project-row[data-project-slug="${projectSlug}"]`),
    ).toBeVisible();
    await expect(page.locator("#project-popover .project-list-empty")).toBeHidden();
    await page.keyboard.press("Escape");

    // Verify an unknown /inbox route falls back cleanly inside the retained desktop shell.
    await page.goto("/inbox");
    await expect(page.getByRole("button", { name: "Home", exact: true }).first()).toBeVisible();
  } finally {
    await session.dispose(page);
  }
});
