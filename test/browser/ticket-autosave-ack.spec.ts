import { mkdir } from "node:fs/promises";
import { expect } from "@playwright/test";
import { createDatabase } from "#db/client";
import { serverCall } from "../../apps/kabiro/src/platform/server-functions/result";
import { test } from "../fixtures/browser-test";
import { openProjectMenu } from "../fixtures/project-menu";
import {
  browserBootstrap,
  browserFunction,
  mockKabiroFunctions,
} from "../fixtures/server-functions";
import { fixtureValue } from "../fixtures/value";
import { deleteKabiroProject, signIn } from "../support/kabiro-fixture";
import {
  HYDRATION_TICKET_STORAGE_KEY,
  noRuntimeWorkspaceMocks,
  seedRetainedTicketDraft,
  startTicketHydrationServer,
} from "./support/ticket-hydration-fixture";

test.describe("local Ticket hydration", () => {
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
    await page.goto(`${hydrationServer.origin}/ticket-hydration.html`);
    await page.getByRole("button", { name: "Open Ticket", exact: true }).click();
    const summary = page.getByRole("textbox", { name: "Summary", exact: true });
    await expect(summary).toContainText("Do not implement this fixture");
    await summary.focus();
    await page.getByRole("button", { name: "Close Ticket", exact: true }).click();
    // An already-open installation can have retained this unchanged snapshot before
    // the fix. Hydration must handle it too, not merely stop retaining on focus.
    await seedRetainedTicketDraft(page, false);
    await page.reload();
    await page.clock.install();
    await page.getByRole("button", { name: "Open Ticket", exact: true }).click();
    await expect(summary).toContainText("Do not implement this fixture");
    await page.getByRole("button", { name: "Receive authenticated v4", exact: true }).click();
    await expect(summary).toContainText("Fresh manual specification without fixture directives.");
    // Cross the 650ms autosave interval deterministically after the server revision settles.
    await page.clock.runFor(800);
    const evidence = ".kabiro/test-results/ticket-hydration";
    await mkdir(evidence, { recursive: true });
    await page.screenshot({ path: `${evidence}/hydration-observed.png` });
    await expect(page.getByLabel("Hydration writes", { exact: true })).toHaveText("[]");
    await expect(summary).toContainText("Fresh manual specification without fixture directives.");
    await expect(page.getByLabel("Commissioned work", { exact: true })).toHaveText("0");
    await expect(page.getByRole("button", { name: "Discard my changes", exact: true })).toHaveCount(
      0,
    );
    await expect(page.getByText("Not saved.", { exact: false })).toHaveCount(0);
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await summary.scrollIntoViewIfNeeded();
      await expect(summary).toContainText("Fresh manual specification without fixture directives.");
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
        edited
          ? "My genuinely unsaved specification."
          : "Fresh manual specification without fixture directives.",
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
          requirement: { summary: "My genuinely unsaved specification." },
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
    await summary.fill("My genuinely unsaved specification.");
    await page.getByRole("button", { name: "Receive authenticated v4", exact: true }).click();
    await expect(summary).toHaveText("My genuinely unsaved specification.");
    await expect(
      page.getByRole("button", { name: "Discard my changes", exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Save as a new version", exact: true }),
    ).toBeVisible();
    const writes = JSON.parse(
      (await page.getByLabel("Hydration writes", { exact: true }).textContent()) ?? "[]",
    );
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({
      expectedVersion: 3,
      expectedDocumentId: "10000000-0000-4000-8000-000000000003",
      requirementRevisionId: "10000000-0000-4000-8000-000000000003",
      requirement: { summary: "My genuinely unsaved specification." },
    });
    await expect(page.getByLabel("Commissioned work", { exact: true })).toHaveText("0");
  });
});

test("a newer background read cannot discard the exact autosave acknowledgement", async ({
  page,
}) => {
  const database = createDatabase(2);
  const projectID = crypto.randomUUID();
  const ticketID = crypto.randomUUID();
  const slug = `autosave-ack-${projectID.slice(0, 8)}`;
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
  let projectCreated = false;
  try {
    await signIn(page);
    await expect(page.locator(".dock-avatar-trigger")).toBeVisible();
    const { session } = await browserBootstrap(page);
    await database.client`INSERT INTO kabiro.project(id,slug,name,repository_url,default_branch,actor_template_path,created_by)
      VALUES(${projectID},${slug},'Autosave acknowledgement','https://example.invalid/autosave.git','main','.kabiro/actor-template.json',${session.user.id})`;
    projectCreated = true;
    await database.client`INSERT INTO kabiro.ticket(id,project_id,title,description,state,created_by)
      VALUES(${ticketID},${projectID},'Retain my requirements','A settled checklist.','ready',${session.user.id})`;
    await mockKabiroFunctions(page, {
      workspaces: noRuntimeWorkspaceMocks("This document fixture starts no runtime"),
    });
    await openProjectMenu(page);
    await page.getByRole("button").filter({ hasText: slug }).click();
    await page.locator(".ticket-card-body").filter({ hasText: "Retain my requirements" }).click();
    const criterion = page.getByRole("textbox", { name: "Ticket description", exact: true });
    await expect(criterion).toBeVisible();
    await mockKabiroFunctions(page, {
      tickets: {
        async save(_actor, id, input) {
          writes.push(input);
          const value = await serverCall(browserFunction(page, "saveTicketDocument", [id, input]));
          if (writes.length === 1) {
            // Allow the sub-ms SSE invalidation triggered by the write to
            // complete before arming the write-refresh vs newer-read race.
            await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 50)));
            saved = true;
          }
          if (writes.length >= 2) secondWrite.resolve();
          return value;
        },
        async detail(_actor, id) {
          // The write refresh starts before the newer background read, but their
          // real responses can arrive out of order. Own gates by request order.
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
    // Trigger a newer background read while the write refresh is still in flight
    // (SSE invalidation can arrive before the write HTTP response returns).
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
        const [row] = await database.client<{ description: string }[]>`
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
      try {
        if (projectCreated) await deleteKabiroProject(projectID, database);
      } finally {
        await database.client.end();
      }
    }
  }
});

for (const switchProject of [false, true])
  test(`held autosave ACK keeps newer A text out of selected B across ${switchProject ? "Projects" : "Tickets"}`, async ({
    page,
  }) => {
    const database = createDatabase(2);
    const projectA = crypto.randomUUID();
    const projectB = switchProject ? crypto.randomUUID() : projectA;
    const ticketA = crypto.randomUUID();
    const ticketB = crypto.randomUUID();
    const projects: string[] = [];
    const release = Promise.withResolvers<void>();
    const writes: Array<{ ticketID: string; description: string; expectedVersion: number }> = [];
    let acknowledgedVersion: number | undefined;
    try {
      await page.setViewportSize({ width: 1440, height: 900 });
      await signIn(page);
      const { session } = await browserBootstrap(page);
      for (const id of new Set([projectA, projectB])) {
        await database.client`INSERT INTO kabiro.project(id,slug,name,repository_url,default_branch,actor_template_path,created_by)
          VALUES(${id},${`owned-save-${id}`},'Owned autosave','https://example.invalid/autosave.git','main','.kabiro/actor-template.json',${session.user.id})`;
        projects.push(id);
      }
      await database.client`INSERT INTO kabiro.ticket(id,project_id,title,description,state,created_by)
        VALUES(${ticketA},${projectA},'Owned Ticket A','Original A','ready',${session.user.id}),
          (${ticketB},${projectB},'Selected Ticket B','Original B','ready',${session.user.id})`;
      await mockKabiroFunctions(page, {
        workspaces: noRuntimeWorkspaceMocks("Owned autosave fixture starts no runtime"),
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
      await openProjectMenu(page);
      await page
        .getByRole("button")
        .filter({ hasText: `owned-save-${projectA}` })
        .click();
      if (!switchProject) {
        await page.locator(".ticket-card-body").filter({ hasText: "Selected Ticket B" }).click();
        await expect(
          page.getByRole("textbox", { name: "Ticket description", exact: true }),
        ).toHaveText("Original B");
        await page
          .getByRole("navigation", { name: "Workspace dock", exact: true })
          .getByRole("button", { name: "Home", exact: true })
          .click();
      }
      await page.locator(".ticket-card-body").filter({ hasText: "Owned Ticket A" }).click();
      const description = page.getByRole("textbox", { name: "Ticket description", exact: true });
      await expect(description).toHaveText("Original A");
      await page.clock.install();
      await description.fill("Admitted A text");
      await page.clock.runFor(700);
      await expect.poll(() => acknowledgedVersion).toBeDefined();
      await description.fill("Newer A text retained while its ACK is held");
      if (switchProject) {
        await openProjectMenu(page);
        await page
          .getByRole("button")
          .filter({ hasText: `owned-save-${projectB}` })
          .click();
        await page.locator(".ticket-card-body").filter({ hasText: "Selected Ticket B" }).click();
      } else {
        await page.locator('.dock-ticket-pill-open[data-tip*="Selected Ticket B"]').click();
      }
      await expect(description).toHaveText("Original B");
      release.resolve();
      const storageKey = `ticket-edit:${session.user.id}:${ticketA}`;
      await expect
        .poll(() =>
          page.evaluate((key) => {
            const draft = JSON.parse(localStorage.getItem(key) ?? "null");
            return draft?.expectedVersion;
          }, storageKey),
        )
        .toBe(fixtureValue(acknowledgedVersion, "held autosave version"));
      // Run past the debounce after the ACK has settled. The disposed A editor must stay quiet.
      await page.clock.runFor(1000);
      expect(writes).toHaveLength(1);
      expect(writes[0]?.ticketID).toBe(ticketA);
      await expect(page).toHaveURL(new RegExp(`/projects/${projectB}/tickets/${ticketB}$`));
      await expect(description).toHaveText("Original B");
      const [other] = await database.client<{ description: string; version: string }[]>`
        SELECT description,version FROM kabiro.ticket WHERE id=${ticketB}`;
      expect(other).toMatchObject({ description: "Original B", version: "1" });
      await mkdir(".kabiro/test-results/ticket-autosave-ack", { recursive: true });
      const capture = `.kabiro/test-results/ticket-autosave-ack/held-${switchProject ? "project" : "ticket"}`;
      await page.screenshot({ path: `${capture}-b-desktop.png` });
      await page.setViewportSize({ width: 390, height: 844 });
      await expect(description).toHaveText("Original B");
      await page.screenshot({ path: `${capture}-b-narrow.png` });
      await page.setViewportSize({ width: 1440, height: 900 });
      if (switchProject) {
        await openProjectMenu(page);
        await page
          .getByRole("button")
          .filter({ hasText: `owned-save-${projectA}` })
          .click();
      } else {
        await page
          .getByRole("navigation", { name: "Workspace dock", exact: true })
          .getByRole("button", { name: "Home", exact: true })
          .click();
      }
      await page.locator(".ticket-card-body").filter({ hasText: "Owned Ticket A" }).click();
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
              await database.client<{ description: string }[]>`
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
        try {
          for (const id of projects) await deleteKabiroProject(id, database);
        } finally {
          await database.client.end();
        }
      }
    }
  });
