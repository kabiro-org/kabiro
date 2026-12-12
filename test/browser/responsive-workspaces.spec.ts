import { mkdir } from "node:fs/promises";
import { expect, type Page } from "@playwright/test";
import { createDatabase } from "#db/client";
import { repositoryDocumentsSchema } from "../../apps/kabiro/src/planning/knowledge/contracts";
import { chooseSettingsPage, openProjectMenu, test } from "../fixtures/browser-test";
import { kabiroFunctionMatcher, mockKabiroFunctions } from "../fixtures/server-functions";
import { deleteKabiroProject, signIn } from "../support/kabiro-fixture";

const evidence = ".kabiro/test-results/responsive-workspaces";
const commit = "a".repeat(40);

async function resize(page: Page, viewport: { width: number; height: number }) {
  await page.setViewportSize(viewport);
  await expect
    .poll(() => page.evaluate(() => ({ width: innerWidth, height: innerHeight })))
    .toEqual(viewport);
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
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
      const database = createDatabase(1);
      const projectId = crypto.randomUUID();
      const slug = `responsive-${projectId.slice(0, 8)}`;
      const projectName = `Responsive workspace ${projectId.slice(0, 8)}`;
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
      try {
        await mkdir(evidence, { recursive: true });
        await signIn(page);
        const [admin] = await database.client<{ id: string }[]>`
          SELECT user_id AS id FROM kabiro.account_access WHERE administrator_since IS NOT NULL LIMIT 1
        `;
        if (!admin) throw new Error("Owned responsive fixture has no administrator.");
        await database.client`
          INSERT INTO kabiro.project(id,slug,name,repository_url,default_branch,actor_template_path,created_by)
          VALUES(${projectId},${slug},${projectName},'https://example.invalid/responsive.git',
            'main','.kabiro/actor-template.json',${admin.id})
        `;
        await database.client.begin(async (sql) => {
          for (const [index, title] of ["Product guide", "Review guide"].entries()) {
            const id = crypto.randomUUID();
            const revisionId = crypto.randomUUID();
            const body = `Saved ${title} content.`;
            const revisions = JSON.stringify([
              {
                id: revisionId,
                ordinal: 1,
                kind: "human",
                title,
                body,
                sourceCommitSha: commit,
                citations: [],
                generationId: null,
                createdBy: admin.id,
                createdAt: new Date().toISOString(),
              },
            ]);
            await sql`
              INSERT INTO kabiro.knowledge_page(id,project_id,slug,title,current_revision_id,current_body,generated_body,source_commit_sha,revisions,created_by)
              VALUES(${id},${projectId},${`guide-${index}`},${title},${revisionId},${body},${body},${commit},${revisions}::jsonb,${admin.id})
            `;
          }
        });
        const generationId = crypto.randomUUID();
        const nowIso = new Date().toISOString();
        await database.client`
          UPDATE kabiro.project
          SET knowledge_state = jsonb_build_object(
            'generations', jsonb_build_array(
              ${JSON.stringify({ id: generationId, projectId, state: "succeeded", sourceCommitSha: commit, pageCount: null, conflictCount: null, failure: null, createdBy: admin.id, modelId: null, attemptId: null, modelConnectionId: null, modelConnectionVersion: null, progress: null, createdAt: nowIso, updatedAt: nowIso, completedAt: nowIso })}::jsonb
            )
          )
          WHERE id = ${projectId}
        `;
        await mockKabiroFunctions(page, {
          knowledge: {
            documents: async () =>
              repositoryDocumentsSchema.parse({ commitSha: commit, documents: [] }),
          },
        });
        await openProjectMenu(page);
        await page.getByRole("button").filter({ hasText: slug }).click();
        await page.locator(".dock-avatar-trigger").click();
        await page
          .locator("#profile-popover")
          .getByRole("button", { name: /Settings/ })
          .click();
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
        await deleteKabiroProject(projectId);
        await database.client.end();
      }
    });
  });
}
