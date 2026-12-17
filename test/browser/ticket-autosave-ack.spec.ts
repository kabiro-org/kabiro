import { mkdir } from "node:fs/promises";
import { expect } from "@playwright/test";
import { notifyInvalidation } from "#db/invalidation";
import { serverCall } from "../../apps/kabiro/src/platform/server-functions/result";
import { test } from "../fixtures/browser-test";
import { browserFunction, mockKabiroFunctions } from "../fixtures/server-functions";
import { fixtureValue } from "../fixtures/value";
import {
  createBrowserSession,
  selectProjectFromMenu,
  unavailableWorkspaceMocks,
} from "./support/browser-seed";

test("a newer background read cannot discard the exact autosave acknowledgement", async ({
  page,
}) => {
  const session = await createBrowserSession(page, {
    maxConnections: 2,
    mockNoRuntime: "This document fixture starts no runtime",
  });
  const releaseAck = Promise.withResolvers<void>();
  const releasePoll = Promise.withResolvers<void>();
  const capturedAck = Promise.withResolvers<void>();
  const capturedPoll = Promise.withResolvers<void>();
  const secondWrite = Promise.withResolvers<void>();
  const writes: Array<{
    commandId: string;
    expectedVersion: number;
    expectedDocumentId: string | null;
    requirementRevisionId: string | null;
  }> = [];
  let saved = false;
  let reads = 0;
  try {
    await expect(page.locator(".dock-avatar-trigger")).toBeVisible();
    const {
      projectId,
      projectSlug: slug,
      ticketId,
    } = await session.addProject({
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
    await selectProjectFromMenu(page, slug);
    await page.locator(".ticket-card-body").filter({ hasText: "Retain my requirements" }).click();
    const criterion = page.getByRole("textbox", { name: "Ticket description", exact: true });
    await expect(criterion).toBeVisible();
    await mockKabiroFunctions(page, {
      tickets: {
        async save(_actor, id, input) {
          writes.push(input);
          const value = await serverCall(browserFunction(page, "saveTicketDocument", [id, input]));
          if (writes.length === 1) {
            await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 50)));
            saved = true;
          }
          if (writes.length >= 2) secondWrite.resolve();
          return value;
        },
        async detail(_actor, id) {
          const number = saved && reads < 2 ? ++reads : 0;
          const value = await serverCall(browserFunction(page, "getTicketDetail", [id]));
          if (!number) return value;
          if (number === 1) {
            capturedAck.resolve();
            await releaseAck.promise;
          } else {
            capturedPoll.resolve();
            releaseAck.resolve();
            await releasePoll.promise;
          }
          return value;
        },
      },
    });
    await page.locator(".dock-orchestrator-button").click();
    await criterion.fill("The checklist shows the exact checked count.");
    await capturedAck.promise;
    await notifyInvalidation(session.database.client, [
      { projectId, scope: "ticket", resourceId: ticketID },
    ]);
    await capturedPoll.promise;
    await criterion.fill("The checklist shows the exact checked count and Reset clears it.");
    await expect.poll(() => writes.length).toBe(2);
    await secondWrite.promise;
    expect(writes[1]).toMatchObject({
      expectedVersion: fixtureValue(writes[0], "writes[0]").expectedVersion + 1,
      expectedDocumentId: fixtureValue(writes[0], "writes[0]").commandId,
    });
    releasePoll.resolve();
    await expect
      .poll(async () => {
        const [row] = await session.database.client<{ description: string }[]>`
          SELECT description FROM kabiro.ticket WHERE id=${ticketID}`;
        return row?.description;
      })
      .toContain("Reset clears it");
    await expect(page.getByText("The document changed elsewhere.", { exact: false })).toHaveCount(
      0,
    );
    await mkdir(".kabiro/test-results/ticket-autosave-ack", { recursive: true });
    await page.screenshot({
      path: ".kabiro/test-results/ticket-autosave-ack/retained-criteria.png",
    });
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
      const projectB = seededB.projectId;
      const ticketA = await session.addTicket(seededA.projectId, {
        title: "Owned Ticket A",
        description: "Original A",
        state: "ready",
      });
      const ticketB = await session.addTicket(projectB, {
        title: "Selected Ticket B",
        description: "Original B",
        state: "ready",
      });
      await mockKabiroFunctions(page, {
        workspaces: unavailableWorkspaceMocks("Owned autosave fixture starts no runtime"),
        tickets: {
          async save(_actor, id, input) {
            writes.push({ ticketID: id, ...input });
            const value = await serverCall(
              browserFunction(page, "saveTicketDocument", [id, input]),
            );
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
      await selectProjectFromMenu(page, seededA.projectSlug);
      if (!switchProject) {
        await openTicket("Selected Ticket B");
        await expect(
          page.getByRole("textbox", { name: "Ticket description", exact: true }),
        ).toHaveText("Original B");
        await goHome();
      }
      await openTicket("Owned Ticket A");
      const description = page.getByRole("textbox", { name: "Ticket description", exact: true });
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
        await page.locator('.dock-ticket-pill-open[data-tip*="Selected Ticket B"]').click();
      }
      await expect(description).toHaveText("Original B");
      release.resolve();
      await page.clock.runFor(1000);
      expect(writes).toHaveLength(1);
      expect(writes[0]?.ticketID).toBe(ticketA);
      await expect(page).toHaveURL(new RegExp(`/projects/${projectB}/tickets/${ticketB}$`));
      await expect(description).toHaveText("Original B");
      const [other] = await session.database.client<{ description: string; version: string }[]>`
        SELECT description,version FROM kabiro.ticket WHERE id=${ticketB}`;
      expect(other).toMatchObject({ description: "Original B", version: "1" });
      await mkdir(".kabiro/test-results/ticket-autosave-ack", { recursive: true });
      const capture = `.kabiro/test-results/ticket-autosave-ack/held-${switchProject ? "project" : "ticket"}`;
      await page.screenshot({ path: `${capture}-b-desktop.png` });
      await page.setViewportSize({ width: 390, height: 844 });
      await expect(description).toHaveText("Original B");
      await page.screenshot({ path: `${capture}-b-narrow.png` });
      await page.setViewportSize({ width: 1440, height: 900 });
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
        .poll(
          async () =>
            (
              await session.database.client<{ description: string }[]>`
          SELECT description FROM kabiro.ticket WHERE id=${ticketA}`
            )[0]?.description,
        )
        .toBe("Newer A text retained while its ACK is held");
      await page.screenshot({ path: `${capture}-returned-a.png` });
    } finally {
      release.resolve();
      try {
        if (!page.isClosed()) await page.unrouteAll({ behavior: "wait" });
      } finally {
        await session.dispose();
      }
    }
  });
