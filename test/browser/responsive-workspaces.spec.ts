import { mkdir } from "node:fs/promises";
import { expect, type Page } from "@playwright/test";
import { repositoryDocumentsSchema } from "../../apps/kabiro/src/planning/knowledge/contracts";
import { chooseSettingsPage, test } from "../fixtures/browser-test";
import { kabiroFunctionMatcher, mockKabiroFunctions } from "../fixtures/server-functions";
import {
  createBrowserSession,
  openSettingsFromDock,
  seedKnowledgeGeneration,
  seedKnowledgePage,
  selectProjectFromMenu,
  waitTwoFrames,
} from "./support/browser-seed";

const evidence = ".kabiro/test-results/responsive-workspaces";
const commit = "a".repeat(40);

async function resize(page: Page, viewport: { width: number; height: number }) {
  await page.setViewportSize(viewport);
  await expect
    .poll(() => page.evaluate(() => ({ width: innerWidth, height: innerHeight })))
    .toEqual(viewport);
  await waitTwoFrames(page);
}

async function withinViewport(page: Page, selector = ".tiled-split-pane:visible") {
  await expect
    .poll(() =>
      page
        .locator(selector)
        .first()
        .evaluate((element) => {
          const bounds = element.getBoundingClientRect();
          return {
            overflow: document.documentElement.scrollWidth - innerWidth,
            pageHeight: document.documentElement.scrollHeight - innerHeight,
            top: bounds.top >= 0,
            bottom: bounds.bottom <= innerHeight,
            left: bounds.left >= 0,
            right: bounds.right <= innerWidth,
          };
        }),
    )
    .toMatchObject({
      overflow: 0,
      pageHeight: 0,
      top: true,
      bottom: true,
      left: true,
      right: true,
    });
}

for (const touch of [false, true]) {
  test.describe(touch ? "Touch workspaces" : "Pointer workspaces", () => {
    test.use({
      viewport: { width: 1440, height: 960 },
      reducedMotion: "reduce",
      hasTouch: touch,
      isMobile: touch,
    });
    test("share compact navigation and use the available window height", async ({ page }) => {
      test.setTimeout(180_000);
      const errors: string[] = [];
      const execution: string[] = [];
      const commissioning = await Promise.all(
        [
          "sendConversationMessage",
          "answerConversationQuestion",
          "implementTicket",
          "startCoding",
          "sendCodingPrompt",
          "startPersonalWorkspace",
          "startTicketWorkspace",
          "ensureStaging",
          "generateKnowledge",
        ].map(kabiroFunctionMatcher),
      );
      page.on("pageerror", (error) => errors.push(error.message));
      page.on("request", (request) => {
        const url = new URL(request.url());
        if (request.method() === "POST" && commissioning.some((matches) => matches(url)))
          execution.push(request.url());
      });
      await mkdir(evidence, { recursive: true });
      const session = await createBrowserSession(page);
      try {
        const { projectId, projectSlug: slug } = await session.addProject({
          slugPrefix: "responsive",
          name: `Responsive workspace ${crypto.randomUUID().slice(0, 8)}`,
          repositoryUrl: "https://example.invalid/responsive.git",
        });
        await session.database.client.begin(async (sql) => {
          for (const [index, title] of ["Product guide", "Review guide"].entries()) {
            await seedKnowledgePage(sql, {
              projectId,
              userId: session.userID,
              slug: `guide-${index}`,
              title,
              body: `Saved ${title} content.`,
              commitSha: commit,
            });
          }
        });
        await seedKnowledgeGeneration(session.database.client, {
          projectId,
          userId: session.userID,
          commitSha: commit,
        });
        await mockKabiroFunctions(page, {
          knowledge: {
            documents: async () =>
              repositoryDocumentsSchema.parse({ commitSha: commit, documents: [] }),
          },
        });
        await selectProjectFromMenu(page, slug);
        await openSettingsFromDock(page);
        await chooseSettingsPage(page, "Environments");
        const settings = page.getByRole("region", { name: "Settings", exact: true }).first();
        const navigation = settings.getByRole("navigation", { name: "Settings navigation" });
        const chooser = settings.getByRole("button", { name: /choose settings page$/i });
        await expect(navigation).toBeVisible();
        await expect(chooser).toBeHidden();
        await withinViewport(page);
        const suffix = touch ? "touch" : "pointer";
        await page.screenshot({ path: `${evidence}/settings-wide-${suffix}.png` });

        await resize(page, { width: 759, height: 900 });
        await expect(chooser).toBeVisible();
        await expect(navigation).toBeHidden();
        await resize(page, { width: 761, height: 900 });
        await expect(chooser).toBeHidden();
        await expect(navigation).toBeVisible();

        for (const viewport of [
          { width: 390, height: 844 },
          { width: 320, height: 700 },
          { width: 844, height: 390 },
        ]) {
          await resize(page, viewport);
          await withinViewport(page);
          if (viewport.width > 760) {
            await expect(navigation).toBeVisible();
            await expect(chooser).toBeHidden();
            await page.screenshot({ path: `${evidence}/settings-landscape-${suffix}.png` });
            continue;
          }
          await expect(chooser).toBeVisible();
        }

        await resize(page, { width: 390, height: 844 });
        await page.getByRole("button", { name: "Wiki", exact: true }).click();
        const wikiNavigation = page.getByRole("complementary", { name: "Wiki navigation" });
        const pages = page.getByRole("button", { name: "Browse Wiki pages" });
        await expect(pages).toBeVisible();
        await expect(wikiNavigation).toBeHidden();
        await pages.click();
        await wikiNavigation.getByRole("button", { name: "Product guide", exact: true }).click();
        await expect(wikiNavigation).toBeHidden();
        await expect(page.locator(".knowledge-article:visible")).toContainText(
          "Saved Product guide",
        );
        await withinViewport(page);
        await page.screenshot({ path: `${evidence}/wiki-390-${suffix}.png` });

        // Open Kabiro Assistant on 390px via Top Dock
        await page.getByRole("button", { name: /^Kabiro Assistant/ }).click();
        await expect(page.getByRole("region", { name: "Orchestrator chat" })).toBeVisible();
        await withinViewport(page);
        await page.screenshot({ path: `${evidence}/assistant-390-${suffix}.png` });
        expect(execution).toEqual([]);
        expect(errors).toEqual([]);
      } catch (cause) {
        await page.screenshot({
          path: `${evidence}/failed-${touch ? "touch" : "pointer"}.png`,
        });
        throw cause;
      } finally {
        await session.dispose();
      }
    });
  });
}
