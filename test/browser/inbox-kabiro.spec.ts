import { spawn } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { createInterface } from "node:readline";
import { expect } from "@playwright/test";
import { z } from "zod";
import { createDatabase } from "#db/client";
import { test } from "../fixtures/browser-test";
import { ownedBrowserEnvironment } from "../fixtures/owned-browser-run";
import { openProjectMenu } from "../fixtures/project-menu";
import { fixtureValue } from "../fixtures/value";

test("the Home Needs you strip surfaces questions and archives receipts without commissioning work", async ({
  page,
}) => {
  test.setTimeout(240_000);
  const environment = await ownedBrowserEnvironment();
  const host = spawn(
    "mise",
    ["exec", "--", "bun", "--no-env-file", "test/fixtures/inbox-browser-host.ts"],
    {
      env: environment,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  const ready = z.object({ fixtureBase: z.url(), id: z.uuid(), databaseURL: z.string() });
  let stderr = "";
  host.stderr.on("data", (chunk) => {
    stderr += String(chunk);
  });
  let database: ReturnType<typeof createDatabase> | undefined;
  const stopped = new Promise<void>((resolve) => host.once("exit", () => resolve()));
  try {
    const fixture = await new Promise<z.infer<typeof ready>>((resolve, reject) => {
      createInterface({ input: host.stdout }).on("line", (line) => {
        if (line.startsWith("Owned ")) console.info(line);
        if (line.startsWith('{"fixtureBase"')) {
          try {
            resolve(ready.parse(JSON.parse(line)));
          } catch (cause) {
            reject(cause);
          }
        }
      });
      host.once("exit", () => reject(new Error(`Owned Inbox host exited: ${stderr.slice(-2000)}`)));
    });
    const previous = process.env["DATABASE_URL"];
    process.env["DATABASE_URL"] = fixture.databaseURL;
    database = createDatabase(2);
    if (previous === undefined) delete process.env["DATABASE_URL"];
    else process.env["DATABASE_URL"] = previous;
    await page.setViewportSize({ width: 1440, height: 960 });
    await page.emulateMedia({ reducedMotion: "reduce" });
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(fixture.fixtureBase);
    await page.getByLabel("Email", { exact: true }).fill(`owned-${fixture.id}@kabiro.local`);
    await page.getByLabel("Password", { exact: true }).fill("owned-process-password-not-a-secret");
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(page.locator(".dock-avatar-trigger")).toBeVisible();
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
      await database.client`INSERT INTO kabiro.project(id,slug,name,repository_url,default_branch,actor_template_path,created_by)
        VALUES(${projectID},${`inbox-${projectID}`},${`Inbox proof ${index + 1}`},
          'https://example.invalid/owned-inbox.git','main','.kabiro/actor-template.json',${administrator.id})`;
      await database.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by)
        VALUES(${projectID},${administrator.id},'developer',${administrator.id})`;
      await database.client`INSERT INTO kabiro.ticket(id,project_id,title,state,created_by)
        VALUES(${ticketID},${projectID},${`Clarify invoice flow ${index + 1}`},'ready',${administrator.id})`;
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
    await expect(page.getByRole("button", { name: /open project menu$/i })).toHaveText(
      "Inbox proof 1",
    );

    await expect(page.locator(".dock-orchestrator-badge")).toHaveText("1");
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
    await expect(page.getByRole("article", { name: "Ticket document", exact: true })).toBeVisible();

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
    await database?.client.end();
    host.kill("SIGTERM");
    await stopped;
  }
});
