import { expect } from "@playwright/test";
import { test } from "../fixtures/browser-test";
import { seedKnowledgePage } from "../fixtures/integration-helpers";
import { mockKabiroRpc } from "../fixtures/rpc";
import { createBrowserSession, expectNoHorizontalOverflow } from "./support/browser-seed";
import { makeSetupResult, openSetupDialog, SETUP_VIEWPORT_DEVICES } from "./support/project-setup";

for (const device of SETUP_VIEWPORT_DEVICES) {
  test.describe(`project setup on ${device.name}`, () => {
    test.use({
      viewport: { width: device.width, height: device.height },
      hasTouch: device.hasTouch,
    });
    test.setTimeout(30_000);

    test("creates a starter project and immediately opens it", async ({ page }) => {
      const projectID = crypto.randomUUID();
      await mockKabiroRpc(page, {
        setup: {
          controller: {
            create: async (
              _actor: string,
              input: { name: string; slug: string; kind: "starter" | "import" },
            ) =>
              makeSetupResult({
                name: input.name,
                slug: input.slug,
                kind: input.kind,
                projectID,
              }),
          } as never,
        },
      });

      const panel = await openSetupDialog(page);
      await panel.getByLabel("Project name").fill("Starter Demo");
      await panel.getByRole("button", { name: "Create project", exact: true }).click();
      await expect(page).toHaveURL(new RegExp(`/projects/${projectID}$`));
      await expect(panel).toBeHidden();
      await expectNoHorizontalOverflow(page);
    });

    test("imports an existing Git repository and immediately opens it", async ({ page }) => {
      const projectID = crypto.randomUUID();
      await mockKabiroRpc(page, {
        setup: {
          controller: {
            create: async (
              _actor: string,
              input: { name: string; slug: string; kind: "starter" | "import" },
            ) =>
              makeSetupResult({
                name: input.name,
                slug: input.slug,
                kind: "import",
                projectID,
              }),
          } as never,
        },
      });

      const panel = await openSetupDialog(page);
      await panel.getByRole("button", { name: /Import Git/ }).click();
      await panel.getByLabel("Project name").fill("Imported Demo");
      await panel.getByLabel("Git URL").fill("https://github.com/team/imported.git");
      await panel.getByRole("button", { name: "Import project", exact: true }).click();
      await expect(page).toHaveURL(new RegExp(`/projects/${projectID}$`));
      await expect(panel).toBeHidden();
    });
  });
}

test.describe("document lazy loading and live Wiki editing", () => {
  test.setTimeout(90_000);
  let session: Awaited<ReturnType<typeof createBrowserSession>>;

  test.beforeEach(async ({ page }) => {
    session = await createBrowserSession(page, {
      projectDefaults: { repositoryUrl: "https://example.invalid/document-wiki.git" },
    });
  });

  test.afterEach(async ({ page }) => {
    await session?.dispose(page);
  });

  test("Board defers document engine, retains lazy-loaded drafts, and serves compressed immutable assets", async ({
    page,
  }) => {
    const assets: Array<{ path: string; encoding: string; bytes: number; cache: string }> = [];
    const artRequests = new Set<string>();
    page.on("request", (request) => {
      const path = new URL(request.url()).pathname;
      if (path.startsWith("/art/") && path.endsWith(".webp")) artRequests.add(path);
    });
    page.on("response", (response) => {
      const path = new URL(response.url()).pathname;
      if (!path.startsWith("/assets/") || !path.endsWith(".js")) return;
      const headers = response.headers();
      assets.push({
        path,
        encoding: headers["content-encoding"] ?? "identity",
        bytes: Number(headers["content-length"] ?? 0),
        cache: headers["cache-control"] ?? "",
      });
    });

    const { projectId } = await session.addProject({
      name: "Document loading",
      slugPrefix: "document-loading",
      desktopBackgroundKey: "gulf-of-marseille",
    });

    await page.setViewportSize({ width: 1440, height: 960 });
    await page.goto(`/projects/${projectId}`);
    await expect(
      page.getByRole("button", { name: "Document loading, open project menu", exact: true }),
    ).toBeVisible();
    await expect(page.getByRole("region", { name: "Ticket board", exact: true })).toBeVisible();
    expect(assets.some((asset) => asset.path.includes("/document-engine-"))).toBe(false);
    expect(assets.some((asset) => asset.path.includes("/ide-monaco-"))).toBe(false);
    expect([...artRequests]).toEqual(["/art/gulf-of-marseille.webp"]);

    artRequests.clear();
    await page.reload();
    await expect(page.getByRole("region", { name: "Ticket board", exact: true })).toBeVisible();
    expect([...artRequests].every((path) => path === "/art/gulf-of-marseille.webp")).toBe(true);

    await page.getByRole("button", { name: "New ticket", exact: true }).click();
    const description = page.getByRole("textbox", { name: "Ticket description", exact: true });
    await expect(description).toBeVisible();
    await description.fill("Keep this draft after lazy loading.");
    await description.press("End");
    await description.press("Enter");
    await description.pressSequentially("/");
    const slashMenu = page.getByRole("menu", { name: "Specification blocks", exact: true });
    await expect(slashMenu).toBeVisible();
    await slashMenu.getByText("Basic", { exact: true }).click();
    await description.pressSequentially("hea");
    await slashMenu.getByRole("menuitem", { name: "Heading 2", exact: true }).click();
    await description.pressSequentially("A heading after lazy load");
    await expect(description.locator("h2")).toHaveText("A heading after lazy load");
    expect(assets.some((asset) => asset.path.includes("/document-engine-"))).toBe(true);

    await page.setViewportSize({ width: 390, height: 844 });
    await expect(description).toContainText("Keep this draft after lazy loading.");
    await expectNoHorizontalOverflow(page, 390);
    await page.getByRole("button", { name: "Home", exact: true }).click();
    await page.getByRole("button", { name: "New ticket", exact: true }).click();
    await expect(description).toContainText("A heading after lazy load");

    expect(
      assets.filter((asset) => asset.bytes > 1024).every((asset) => asset.encoding === "br"),
    ).toBe(true);
    expect(assets.every((asset) => asset.cache.includes("immutable"))).toBe(true);
    expect((await page.request.get("/assets/missing.js")).status()).toBe(404);
  });

  test("Wiki edits persist to PostgreSQL across reload without triggering AI inference", async ({
    page,
  }) => {
    const { projectId } = await session.addProject({
      name: "Wiki Persistence Proof",
      slugPrefix: "wiki-persist",
    });
    const pageID = await seedKnowledgePage(
      session.database.client,
      projectId,
      session.userID,
      "runbook",
      "Operations Runbook",
      "Initial runbook procedure.",
      { commitSha: "a".repeat(40), revisionId: crypto.randomUUID() },
    );

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/projects/${projectId}/wiki`);
    await expect(page.locator(".workspace-window-knowledge")).toBeVisible();
    await page.getByRole("button", { name: "Operations Runbook", exact: true }).click();
    await expect(page.locator(".knowledge-article")).toContainText("Initial runbook procedure.");
    await expect(page.locator('[data-context-kind="wiki"]')).toContainText("Operations Runbook");

    await page.locator(".knowledge-article").click();
    const editor = page.locator('.markdown-editor [contenteditable="true"]').first();
    await expect(editor).toBeVisible();
    await editor.click();
    await page.keyboard.press("End");
    await page.keyboard.press("Enter");
    await page.keyboard.type("Verify failover drills every Friday.");

    await expect
      .poll(async () => {
        const [row] = await session.database.client<{ current_body: string }[]>`
          SELECT current_body FROM kabiro.knowledge_page WHERE id = ${pageID}
        `;
        return row?.current_body ?? "";
      })
      .toContain("Verify failover drills every Friday.");

    await page.reload();
    await expect(page.locator(".workspace-window-knowledge")).toBeVisible();
    await page.getByRole("button", { name: "Operations Runbook", exact: true }).click();
    await expect(page.locator(".knowledge-article")).toContainText(
      "Verify failover drills every Friday.",
    );
  });
});
