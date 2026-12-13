import { mkdir } from "node:fs/promises";
import { expect, type Locator } from "@playwright/test";
import { repositoryDocumentsSchema } from "../../apps/kabiro/src/planning/knowledge/contracts";
import { test } from "../fixtures/browser-test";
import { mockKabiroFunctions } from "../fixtures/server-functions";
import {
  createBrowserSession,
  expectNoHorizontalOverflow,
  seedKnowledgeGeneration,
  seedKnowledgePage,
  selectProjectFromMenu,
} from "./support/browser-seed";

const evidence = ".kabiro/test-results/workspace-headings";
test.use({ viewport: { width: 1440, height: 960 }, contextOptions: { reducedMotion: "reduce" } });

async function headerLayout(header: Locator, sameRow: boolean) {
  await expect(header).toBeVisible();
  const measure = () =>
    header.evaluate((element) => {
      const title = element.querySelector(".workspace-heading-title")?.getBoundingClientRect();
      const actions = element.querySelector(".workspace-action-bar")?.getBoundingClientRect();
      if (!title || !actions) throw new Error("Missing title or page actions");
      const bounds = element.getBoundingClientRect();
      return {
        title: title.toJSON(),
        actions: actions.toJSON(),
        right: bounds.right,
        overflow: element.scrollWidth - element.clientWidth,
      };
    });
  if (sameRow)
    await expect
      .poll(async () => {
        const layout = await measure();
        return Math.abs(layout.title.top - layout.actions.top);
      })
      .toBeLessThanOrEqual(1);
  const layout = await measure();
  expect(layout.overflow).toBeLessThanOrEqual(1);
  expect(layout.actions.right).toBeLessThanOrEqual(layout.right + 1);
  expect(layout.title.top).toBeLessThanOrEqual(layout.actions.top + 1);
  if (sameRow) expect(Math.abs(layout.title.top - layout.actions.top)).toBeLessThanOrEqual(1);
  const sharedRow = layout.actions.top < layout.title.bottom - 1;
  if (sharedRow) expect(layout.title.right).toBeLessThanOrEqual(layout.actions.left + 1);
  else expect(layout.title.bottom).toBeLessThanOrEqual(layout.actions.top + 1);
}

test("document titles share their action row and remain editable, wrapping and keyboard-accessible", async ({
  page,
}) => {
  test.setTimeout(90_000);
  const errors: string[] = [];
  let commissioned = 0;
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("request", (request) => {
    if (
      request.method() === "POST" &&
      /\/(?:conversation\/message|agent\/(?:start|prompt)|knowledge\/generate)$/.test(
        new URL(request.url()).pathname,
      )
    )
      commissioned++;
  });
  await mockKabiroFunctions(page, {
    knowledge: {
      documents: async () =>
        repositoryDocumentsSchema.parse({ commitSha: "a".repeat(40), documents: [] }),
    },
  });
  const session = await createBrowserSession(page, {
    mockNoRuntime: "Owned header fixture starts no runtime",
  });
  try {
    await mkdir(evidence, { recursive: true });
    await expect(page.locator(".dock-avatar-trigger")).toBeVisible();
    const { projectId: projectID, projectSlug: slug } = await session.addProject({
      slugPrefix: "heading",
      name: "Header layout",
      repositoryUrl: "https://example.invalid/owned-headers.git",
    });
    const { id: pageID } = await seedKnowledgePage(session.database.client, {
      projectId: projectID,
      userId: session.userID,
      slug: "onboarding",
      title: "Onboarding guide",
      body: "Saved guidance.",
    });
    await seedKnowledgeGeneration(session.database.client, {
      projectId: projectID,
      userId: session.userID,
      pageCount: 1,
      conflictCount: 0,
    });
    const captureWidths = async (
      prefix: string,
      check: (width: number) => Promise<void>,
      checkOverflow = true,
    ) => {
      for (const width of [1440, 1024, 760, 390, 320]) {
        await page.setViewportSize({ width, height: 900 });
        await check(width);
        await page.mouse.move(0, 0);
        await page.screenshot({ path: `${evidence}/${prefix}-${width}.png` });
        if (checkOverflow) await expectNoHorizontalOverflow(page, width);
      }
      await page.setViewportSize({ width: 1440, height: 900 });
    };
    await selectProjectFromMenu(page, slug);
    await page.getByRole("button", { name: "New ticket", exact: true }).click();
    await page.getByLabel("Ticket title", { exact: true }).fill("Ship onboarding");
    await captureWidths(
      "draft",
      (w) => headerLayout(page.locator(".ticket-draft-workspace .workspace-heading"), w >= 760),
      false,
    );
    await page.getByRole("button", { name: "Park in Ideas", exact: true }).click();
    const ticketDocument = page.getByRole("article", { name: "Ticket document", exact: true });
    await captureWidths("ticket", async () => {
      await expect(
        ticketDocument.getByRole("textbox", { name: "Ticket title", exact: true }),
      ).toHaveValue("Ship onboarding");
    });
    await page.getByRole("button", { name: "Wiki", exact: true }).click();
    await page.getByRole("button", { name: "Onboarding guide", exact: true }).click();
    const wiki = page.locator(".knowledge-document:visible");
    await captureWidths("wiki", (w) => headerLayout(wiki.locator(".workspace-heading"), w >= 760));
    const longTitle =
      "Onboarding guide with a long but readable title for project contributors reviewing the exact implementation and delivery";
    await page.setViewportSize({ width: 1440, height: 900 });
    const titleField = wiki.getByRole("textbox", { name: "Wiki page title", exact: true });
    await titleField.fill(longTitle);
    await expect
      .poll(async () => {
        const [saved] = await session.database.client<
          { title: string }[]
        >`SELECT title FROM kabiro.knowledge_page WHERE id=${pageID}`;
        return saved?.title;
      })
      .toBe(longTitle);
    await page.setViewportSize({ width: 390, height: 900 });
    await headerLayout(wiki.locator(".workspace-heading"), false);
    expect(
      await titleField.evaluate((element) => element.scrollHeight - element.clientHeight),
    ).toBeLessThanOrEqual(1);
    await page.screenshot({ path: `${evidence}/wiki-edit-long-390.png` });
    await expect(titleField).toHaveValue(longTitle);
    await page.setViewportSize({ width: 1440, height: 900 });
    await wiki.getByRole("button", { name: "Page options", exact: true }).click();
    await page.getByRole("menuitem", { name: "History", exact: true }).click();
    const history = page.getByRole("complementary", { name: "Wiki history", exact: true });
    await history.locator(".version-history-item").last().click();
    await expect(
      page.getByRole("button", { name: "Restore this version", exact: true }),
    ).toBeVisible();
    await headerLayout(page.locator(".historical-document:visible .workspace-heading"), true);
    await page.screenshot({ path: `${evidence}/wiki-history-1440.png` });
    await page.keyboard.press("Escape");
    await expect(history).toBeHidden();
    await expect(page.getByRole("button", { name: "Page options", exact: true })).toBeFocused();
    expect(commissioned).toBe(0);
    expect(errors).toEqual([]);
  } finally {
    await session.dispose();
  }
});
