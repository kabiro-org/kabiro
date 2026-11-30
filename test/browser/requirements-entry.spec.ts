import { mkdir } from "node:fs/promises";
import { expect, type Page } from "@playwright/test";
import { createDatabase } from "#db/client";
import { CommandError } from "../../apps/kabiro/src/command-error";
import { serverCall } from "../../apps/kabiro/src/server-functions/result";
import { test as browserTest } from "../fixtures/browser-test";
import { openProjectMenu } from "../fixtures/project-menu";
import {
  browserBootstrap,
  browserFunction,
  mockFactoryFunctions,
} from "../fixtures/server-functions";
import { fixtureValue } from "../fixtures/value";
import { deleteFactoryProject, signIn } from "../support/factory-fixture";

const observer = process.env["KABIRO_REQUIREMENTS_MODEL_OBSERVER"];
const captures = ".kabiro/test-results/explicit-requirements";
const test = browserTest.extend<{
  requirementsRole: "developer" | "product-contributor";
}>({
  requirementsRole: ["developer", { option: true }],
});
let database: ReturnType<typeof createDatabase>;
let projectID: string;
let slug: string;
test.use({ viewport: { width: 1440, height: 960 }, contextOptions: { reducedMotion: "reduce" } });
test.setTimeout(60_000);
test.beforeEach(async ({ page, requirementsRole }) => {
  test.skip(!observer, "Requires an isolated Factory and its controlled planning-model observer");
  await signIn(page);
  await expect(page.getByRole("button", { name: "Settings", exact: true })).toBeVisible();
  const { session } = await browserBootstrap(page);
  database = createDatabase(2);
  projectID = crypto.randomUUID();
  slug = `explicit-requirements-${projectID.slice(0, 8)}`;
  await database.client`INSERT INTO kabiro.project(id,slug,name,repository_url,default_branch,actor_template_path,created_by)
    VALUES(${projectID},${slug},'Explicit Requirements','https://example.invalid/owned/requirements.git','main','.kabiro/actor-template.json',${session.user.id})`;
  let memberID = session.user.id;
  if (requirementsRole === "product-contributor") {
    // Installation administrators can develop regardless of Project membership.
    // A real Contributor account is needed to exercise product-only Interview.
    const email = `${slug}@kabiro.local`;
    const password = "owned-requirements-password-not-a-secret";
    const member = await serverCall(
      browserFunction(page, "createAccount", [
        { name: "Requirements Contributor", email, password },
      ]),
    );
    memberID = member.id;
    const signedOut = await page.request.post("/api/auth/sign-out", {
      data: {},
      headers: { origin: new URL(page.url()).origin },
    });
    expect(signedOut.ok()).toBe(true);
    await page.goto("/");
    await page.getByLabel("Email", { exact: true }).fill(email);
    await page.getByLabel("Password", { exact: true }).fill(password);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(page.getByRole("button", { name: "Settings", exact: true })).toBeVisible();
    expect((await browserBootstrap(page)).session.systemManager).toBe(false);
  }
  await database.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,manage_project,updated_by)
    VALUES(${projectID},${memberID},${requirementsRole},false,${session.user.id})`;
  await mockFactoryFunctions(page, {
    workspaces: {
      ensurePersonalSource: async () => {
        throw new CommandError("unavailable", "This planning fixture starts no runtime");
      },
      ensureEditor: async () => {
        throw new CommandError("unavailable", "This planning fixture starts no runtime");
      },
    },
  });
  await mkdir(captures, { recursive: true });
  await openProjectMenu(page);
  await page.getByRole("button").filter({ hasText: slug }).click();
});
test.afterEach(async () => {
  if (projectID) await deleteFactoryProject(projectID);
  if (database) await database.client.end({ timeout: 0 });
  projectID = "";
});

async function calls(page: Page) {
  return (
    (await (await page.request.get(fixtureValue(observer, "observer"))).json()) as { calls: number }
  ).calls;
}
async function create(page: Page, title: string, idea = false) {
  await page.getByRole("button", { name: "New Ticket", exact: true }).click();
  await page.getByRole("textbox", { name: "Ticket title", exact: true }).fill(title);
  await page
    .getByRole("textbox", { name: "Ticket description", exact: true })
    .fill("The intended result is already settled.");
  await page
    .getByRole("button", { name: idea ? "Create as idea" : "Write requirements", exact: true })
    .click();
  await expect(page.getByRole("article", { name: "Ticket document", exact: true })).toBeVisible();
  const [ticket] = await database.client<
    { id: string }[]
  >`SELECT id FROM kabiro.ticket WHERE project_id=${projectID}`;
  if (!ticket) throw new Error("Owned Ticket missing");
  return ticket.id;
}

for (const idea of [false, true])
  test(`manual Requirements from ${idea ? "Ideas" : "a new Ticket"} stay model-free through save, reload and Implement`, async ({
    page,
  }) => {
    const baseline = await calls(page);
    const ticketID = await create(page, "Write the settled requirements directly", idea);
    const capture = `${captures}/manual-${idea ? "idea" : "new"}`;
    if (idea) {
      await page.screenshot({ path: `${capture}-captured-desktop.png` });
      await expect(
        page.getByRole("button", { name: "Write requirements", exact: true }),
      ).toHaveCount(0);
      await expect(
        page.getByRole("textbox", { name: "Acceptance criterion 1", exact: true }),
      ).toBeEditable();
    }
    await expect(page.getByRole("complementary", { name: "Agent panel" })).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Ask AI to clarify", exact: true }),
    ).toBeVisible();
    await expect(page.getByText("Clarifying requirements", { exact: true })).toHaveCount(0);
    await page.screenshot({ path: `${capture}-empty-desktop.png` });
    const criterion = page.getByRole("textbox", { name: "Acceptance criterion 1", exact: true });
    await criterion.fill("The dashboard displays the exact total for the current user.");
    await expect
      .poll(
        async () =>
          (
            await database.client`SELECT id FROM kabiro.requirement_revision WHERE ticket_id=${ticketID}`
          ).length,
      )
      .toBe(1);
    await expect(page.getByRole("button", { name: "Implement", exact: true })).toBeEnabled();
    await expect
      .poll(
        async () =>
          (
            await database.client`SELECT id FROM kabiro.ticket_document_revision WHERE ticket_id=${ticketID} AND author_kind='human'`
          ).length,
      )
      .toBeGreaterThan(0);
    await page.screenshot({ path: `${capture}-ready-desktop.png` });
    await page.reload();
    await expect(page).toHaveURL(new RegExp(`/projects/${projectID}/tickets/${ticketID}$`));
    await expect(page.getByRole("article", { name: "Ticket document", exact: true })).toBeVisible();
    await expect(
      page.getByRole("textbox", { name: "Acceptance criterion 1", exact: true }),
    ).toHaveText("The dashboard displays the exact total for the current user.");
    await expect(page.getByRole("button", { name: "Implement", exact: true })).toBeEnabled();
    await page.setViewportSize({ width: 430, height: 960 });
    await page.screenshot({ path: `${capture}-ready-narrow.png` });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      430,
    );
    expect(
      await database.client`SELECT id FROM kabiro.agent_turn WHERE ticket_id=${ticketID}`,
    ).toHaveLength(0);
    expect(
      await database.client`SELECT id FROM kabiro.ticket_conversation WHERE ticket_id=${ticketID}`,
    ).toHaveLength(0);
    expect(await calls(page)).toBe(baseline);
    let input: { commandId: string; revisionId: string } | undefined;
    await mockFactoryFunctions(page, {
      tickets: {
        async implement(_actor, _id, value) {
          input = value;
          return { id: crypto.randomUUID() };
        },
      },
    });
    await page.getByRole("button", { name: "Implement", exact: true }).click();
    await expect.poll(() => input?.revisionId).toBeTruthy();
    const [revision] = await database.client<
      { id: string }[]
    >`SELECT id FROM kabiro.requirement_revision WHERE ticket_id=${ticketID}`;
    expect(input?.revisionId).toBe(revision?.id);
    expect(input?.commandId).toMatch(/^[a-f0-9-]{36}$/);
    expect(await calls(page)).toBe(baseline);
  });

test.describe("Contributor Interview", () => {
  test.use({ requirementsRole: "product-contributor" });
  for (const idea of [false, true])
    test(`AI clarification starts only on request from ${idea ? "Ideas" : "Requirements"} and reconnect does not replay it`, async ({
      page,
    }) => {
      const baseline = await calls(page);
      const ticketID = await create(
        page,
        `Optional clarification from ${idea ? "Ideas" : "Requirements"}`,
        idea,
      );
      expect(await calls(page)).toBe(baseline);
      expect(
        await database.client`SELECT id FROM kabiro.agent_turn WHERE ticket_id=${ticketID}`,
      ).toHaveLength(0);
      await page.getByRole("button", { name: "Ask AI to clarify", exact: true }).click();
      const question = page
        .locator(".conversation-question")
        .getByText("Who should use the result?", { exact: true });
      await expect(question).toBeVisible();
      await expect.poll(() => calls(page)).toBe(baseline + 1);
      const rows = await database.client<{ intent: string; mode: string; state: string }[]>`
    SELECT turn.input->>'intent' AS intent,turn.authority->>'mode' AS mode,ticket.state
    FROM kabiro.agent_turn turn JOIN kabiro.ticket ticket ON ticket.id=turn.ticket_id
    WHERE turn.ticket_id=${ticketID}`;
      expect(rows).toEqual([{ intent: "requirements-interview", mode: "plan", state: "ready" }]);
      await page.screenshot({
        path: `${captures}/interview-${idea ? "idea" : "requirements"}-desktop.png`,
      });
      await page.reload();
      await expect(page).toHaveURL(new RegExp(`/projects/${projectID}/tickets/${ticketID}$`));
      await expect(
        page.getByRole("article", { name: "Ticket document", exact: true }),
      ).toBeVisible();
      await page.getByRole("button", { name: "Continue clarification", exact: true }).click();
      await expect(question).toBeVisible();
      expect(await calls(page)).toBe(baseline + 1);
      await page.setViewportSize({ width: 430, height: 960 });
      await page.screenshot({
        path: `${captures}/interview-${idea ? "idea" : "requirements"}-narrow.png`,
      });
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        430,
      );
    });
});
