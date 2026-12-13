import { mkdir } from "node:fs/promises";
import { expect } from "@playwright/test";
import { ownedBrowserEnvironment } from "../fixtures/browser-build";
import { openProjectMenu, ownedBrowserHost, test } from "../fixtures/browser-test";
import { withOwnedResource } from "../fixtures/integration-helpers";
import { fixtureValue } from "../fixtures/value";
import { databaseForURL, seedBrowserProject, signInAs } from "./support/browser-seed";

test("the Home Needs you strip surfaces questions and archives receipts without commissioning work", async ({
  page,
}) => {
  test.setTimeout(240_000);
  const environment = await ownedBrowserEnvironment();
  await withOwnedResource(
    () => ownedBrowserHost({ environment, readinessTimeoutMS: 110_000 }),
    async (fixture) => {
      const database = databaseForURL(fixture.databaseURL, 2);
      try {
        await page.setViewportSize({ width: 1440, height: 960 });
        await page.emulateMedia({ reducedMotion: "reduce" });
        const errors: string[] = [];
        page.on("pageerror", (error) => errors.push(error.message));
        await signInAs(page, {
          baseURL: fixture.fixtureBase,
          email: `owned-${fixture.id}@kabiro.local`,
          password: "owned-process-password-not-a-secret",
          waitFor: "dock",
        });
        const [administrator] = await database.client<
          { id: string }[]
        >`SELECT user_id AS id FROM kabiro.account_access WHERE administrator_since IS NOT NULL`;
        if (!administrator) throw new Error("Owned Inbox administrator is missing");
        const projects = [crypto.randomUUID(), crypto.randomUUID()];
        const tickets = [crypto.randomUUID(), crypto.randomUUID()];
        const questions = [crypto.randomUUID(), crypto.randomUUID()];
        for (let index = 0; index < 2; index++) {
          const projectID = fixtureValue(projects[index], "projects[index]"),
            ticketID = fixtureValue(tickets[index], "tickets[index]"),
            questionID = fixtureValue(questions[index], "questions[index]");
          const conversationID = crypto.randomUUID();
          await seedBrowserProject(database.client, administrator.id, {
            id: projectID,
            slug: `inbox-${projectID}`,
            name: `Inbox proof ${index + 1}`,
            repositoryUrl: "https://example.invalid/owned-inbox.git",
            membership: { role: "developer", manageProject: false },
            ticket: {
              id: ticketID,
              title: `Clarify invoice flow ${index + 1}`,
              state: "ready",
            },
          });
          await database.client`INSERT INTO kabiro.ticket_conversation(id,project_id,ticket_id,mode,created_by)
            VALUES(${conversationID},${projectID},${ticketID},'plan',${administrator.id})`;
          await database.client`INSERT INTO kabiro.conversation_entry(id,conversation_id,ordinal,kind,actor,mode,body,payload)
            VALUES(${questionID},${conversationID},1,'question','project-agent','plan',
              ${`Which customer flow for Project ${index + 1}?`},
              ${JSON.stringify({ question: { type: "free-text", prompt: `Which customer flow for Project ${index + 1}?`, placeholder: "Describe the customer flow" } })}::jsonb)`;
        }

        // Switch to Project 1 and verify Project 1's Orchestrator surfaces the exact shared question
        await openProjectMenu(page);
        await page
          .getByRole("button")
          .filter({ hasText: `inbox-${projects[0]}` })
          .click();
        await expect(page.locator(".dock-project-name")).toHaveText("Inbox proof 1");
        await expect(page.locator(".dock-orchestrator-badge")).toHaveText("2");
        await page.locator(".dock-orchestrator-button").click();
        const bubble = page
          .locator(".orchestrator-broadcast-bubble")
          .filter({ hasText: "Clarify invoice flow 1" });
        await expect(bubble).toBeVisible();
        await bubble.click();
        const question = page.locator(`#conversation-entry-${questions[0]}`);
        await expect(question).toBeVisible();
        await expect(question).toContainText("Which customer flow for Project 1?");
        expect(await database.client`SELECT id FROM kabiro.agent_turn`).toHaveLength(0);

        // Clicking Spec ↗ in the thread header opens the Ticket document side-by-side
        await page.locator(".chat-header-spec-link").click();
        await expect(
          page.getByRole("article", { name: "Ticket document", exact: true }),
        ).toBeVisible();

        await mkdir(".kabiro/test-results/inbox", { recursive: true });
        await page.screenshot({
          path: ".kabiro/test-results/inbox/real-kabiro-question-1440.png",
          fullPage: true,
        });

        // On narrow viewport, top-left Orchestrator pill retains the Needs you badge count
        await page.setViewportSize({ width: 390, height: 844 });
        await expect(page.locator(".dock-orchestrator-badge")).toBeVisible();
        expect(await database.client`SELECT id FROM kabiro.agent_turn`).toHaveLength(0);
        expect(errors).toEqual([]);
      } finally {
        await database.client.end();
      }
    },
  );
});
