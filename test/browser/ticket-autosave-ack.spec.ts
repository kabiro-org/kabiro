import { mkdir } from "node:fs/promises";
import { expect } from "@playwright/test";
import { serverCall } from "../../apps/kabiro/src/platform/server-functions/result";
import { test } from "../fixtures/browser-test";
import { browserFunction, mockKabiroFunctions } from "../fixtures/server-functions";
import { fixtureValue } from "../fixtures/value";
import {
  createBrowserSession,
  selectProjectFromMenu,
  unavailableWorkspaceMocks,
} from "./support/browser-seed";
import {
  HYDRATION_TICKET_STORAGE_KEY,
  seedRetainedTicketDraft,
  startTicketHydrationServer,
} from "./support/ticket-hydration-fixture";

test.describe("local Ticket hydration", () => {
  const FRESH_SUMMARY = "Fresh manual specification without fixture directives.";
  const UNSAVED_SUMMARY = "My genuinely unsaved specification.";
  let hydrationServer: Awaited<ReturnType<typeof startTicketHydrationServer>>;
  test.beforeAll(async () => {
    hydrationServer = await startTicketHydrationServer();
  });
  test.afterAll(async () => {
    await hydrationServer?.dispose();
  });
  test.use({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });

  test("an unchanged editor survives outer reload and stale-to-fresh hydration without autosaving", async ({
    page,
  }) => {
    const summary = page.getByRole("textbox", { name: "Summary", exact: true });
    await page.goto(`${hydrationServer.origin}/ticket-hydration.html`);
    await page.getByRole("button", { name: "Open Ticket", exact: true }).click();
    await expect(summary).toContainText("Do not implement this fixture");
    await summary.focus();
    await page.getByRole("button", { name: "Close Ticket", exact: true }).click();
    await seedRetainedTicketDraft(page, false);
    await page.reload();
    await page.clock.install();
    await page.getByRole("button", { name: "Open Ticket", exact: true }).click();
    await expect(summary).toContainText("Do not implement this fixture");
    await page.getByRole("button", { name: "Receive authenticated v4", exact: true }).click();
    await expect(summary).toContainText(FRESH_SUMMARY);
    await page.clock.runFor(800);
    const evidence = ".kabiro/test-results/ticket-hydration";
    await mkdir(evidence, { recursive: true });
    await page.screenshot({ path: `${evidence}/hydration-observed.png` });
    await expect(page.getByLabel("Hydration writes", { exact: true })).toHaveText("[]");
    await expect(summary).toContainText(FRESH_SUMMARY);
    await expect(page.getByLabel("Commissioned work", { exact: true })).toHaveText("0");
    await expect(page.getByRole("button", { name: "Discard my changes", exact: true })).toHaveCount(
      0,
    );
    await expect(page.getByText("Not saved.", { exact: false })).toHaveCount(0);
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await summary.scrollIntoViewIfNeeded();
      await expect(summary).toContainText(FRESH_SUMMARY);
      await page.screenshot({ path: `${evidence}/fresh-read-${width}.png` });
    }
    await page.getByRole("button", { name: "Close Ticket", exact: true }).click();
    expect(
      await page.evaluate((key) => localStorage.getItem(key), HYDRATION_TICKET_STORAGE_KEY),
    ).toBeNull();
  });

  for (const edited of [false, true])
    test(`a ${edited ? "genuinely edited" : "unchanged"} retained snapshot handles a fresh revision already present on reopen`, async ({
      page,
    }) => {
      await page.clock.install();
      await page.goto(`${hydrationServer.origin}/ticket-hydration.html`);
      await seedRetainedTicketDraft(page, edited);
      await page.getByRole("button", { name: "Receive authenticated v4", exact: true }).click();
      await page.getByRole("button", { name: "Open Ticket", exact: true }).click();
      await expect(page.getByRole("textbox", { name: "Summary", exact: true })).toContainText(
        edited ? UNSAVED_SUMMARY : FRESH_SUMMARY,
      );
      await page.clock.runFor(800);
      const writesOutput = page.getByLabel("Hydration writes", { exact: true });
      if (edited) await expect(writesOutput).not.toHaveText("[]");
      else await expect(writesOutput).toHaveText("[]");
      const writes = JSON.parse((await writesOutput.textContent()) ?? "[]");
      expect(writes).toHaveLength(edited ? 1 : 0);
      if (edited)
        expect(writes[0]).toMatchObject({
          expectedVersion: 3,
          expectedDocumentId: "10000000-0000-4000-8000-000000000003",
          requirement: { summary: UNSAVED_SUMMARY },
        });
      await expect(page.getByLabel("Commissioned work", { exact: true })).toHaveText("0");
      await expect(
        page.getByRole("button", { name: "Discard my changes", exact: true }),
      ).toHaveCount(edited ? 1 : 0);
      await page.screenshot({
        path: `.kabiro/test-results/ticket-hydration/fresh-reopen-${edited ? "edited" : "unchanged"}.png`,
      });
    });

  test("fresh hydration keeps genuinely unsaved specification text and conflict recovery", async ({
    page,
  }) => {
    await page.goto(`${hydrationServer.origin}/ticket-hydration.html`);
    await page.getByRole("button", { name: "Open Ticket", exact: true }).click();
    const summary = page.getByRole("textbox", { name: "Summary", exact: true });
    await summary.fill(UNSAVED_SUMMARY);
    await page.getByRole("button", { name: "Receive authenticated v4", exact: true }).click();
    await expect(summary).toHaveText(UNSAVED_SUMMARY);
    for (const label of ["Discard my changes", "Save as a new version"])
      await expect(page.getByRole("button", { name: label, exact: true })).toBeVisible();
    const writes = JSON.parse(
      (await page.getByLabel("Hydration writes", { exact: true }).textContent()) ?? "[]",
    );
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({
      expectedVersion: 3,
      expectedDocumentId: "10000000-0000-4000-8000-000000000003",
      requirementRevisionId: "10000000-0000-4000-8000-000000000003",
      requirement: { summary: UNSAVED_SUMMARY },
    });
    await expect(page.getByLabel("Commissioned work", { exact: true })).toHaveText("0");
  });
});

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
    const { projectSlug: slug, ticketId } = await session.addProject({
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
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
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
      const storageKey = `ticket-edit:${session.userID}:${ticketA}`;
      await expect
        .poll(() =>
          page.evaluate((key) => {
            const draft = JSON.parse(localStorage.getItem(key) ?? "null");
            return draft?.expectedVersion;
          }, storageKey),
        )
        .toBe(fixtureValue(acknowledgedVersion, "held autosave version"));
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
