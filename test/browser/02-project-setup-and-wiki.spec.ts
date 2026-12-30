import { expect, type Page } from "@playwright/test";
import type { ProjectSetupView } from "#domain/project";
import { openProjectMenu, test } from "../fixtures/browser-test";
import { seedKnowledgePage } from "../fixtures/integration-helpers";
import { browserRpc, mockKabiroRpc, unwrapRpc } from "../fixtures/rpc";
import { createBrowserSession, expectNoHorizontalOverflow, signIn } from "./support/browser-seed";

const SETUP_VIEWPORT_DEVICES = [
  { name: "desktop", width: 1440, height: 1000, hasTouch: false },
  { name: "narrow", width: 390, height: 844, hasTouch: false },
] as const;

async function openSetupDialog(page: Page) {
  await signIn(page);
  await openProjectMenu(page);
  await page.getByRole("button", { name: /^(Create project|Continue setup)$/ }).click();
  return page.getByRole("region", { name: "Project setup", exact: true });
}

function makeSetupResult(overrides: Partial<ProjectSetupView> = {}): ProjectSetupView {
  return {
    projectID: crypto.randomUUID(),
    name: "Owned recovery import",
    slug: `recovery-${crypto.randomUUID().slice(0, 8)}`,
    kind: "import",
    ...overrides,
  };
}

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
      await expect(
        panel.getByRole("button", { name: "Starter project", exact: true }),
      ).toHaveAttribute("aria-pressed", "true");
      await panel.getByRole("button", { name: "Create", exact: true }).click();
      await expect(page).toHaveURL(new RegExp(`/projects/${projectID}$`));
      await expect(panel).toBeHidden();
      await expectNoHorizontalOverflow(page);
    });

    test("imports an existing Git repository and immediately opens it", async ({ page }) => {
      const projectID = crypto.randomUUID();
      let importedWithAutoSetup: boolean | undefined;
      await mockKabiroRpc(page, {
        setup: {
          controller: {
            create: async (
              _actor: string,
              input: {
                name: string;
                slug: string;
                kind: "starter" | "import";
                autoSetup?: boolean;
              },
            ) => {
              importedWithAutoSetup = input.autoSetup;
              return makeSetupResult({
                name: input.name,
                slug: input.slug,
                kind: "import",
                projectID,
                setupStarted: true,
                setupTicketID: crypto.randomUUID(),
              });
            },
          } as never,
        },
      });

      const panel = await openSetupDialog(page);
      await panel.getByRole("button", { name: "Import repository", exact: true }).click();
      await expect(panel.getByRole("checkbox")).toHaveCount(0);
      await panel.getByLabel("Project name").fill("Imported Demo");
      await panel.getByLabel("Git URL").fill("https://github.com/team/imported.git");
      await panel.getByRole("button", { name: "Import", exact: true }).click();
      await expect(page).toHaveURL(new RegExp(`/projects/${projectID}$`));
      expect(importedWithAutoSetup).toBe(true);
      await expect(panel).toBeHidden();
    });

    test("auto-fills name and reveals provider token deep-link for private Azure DevOps repo", async ({
      page,
    }) => {
      const projectID = crypto.randomUUID();
      await mockKabiroRpc(page, {
        setup: {
          controller: {
            probeImport: async (
              _actor: string,
              input: { sourceURL: string; importToken?: string },
            ) => ({
              status: input.importToken ? "authenticated" : "auth-required",
              provider: "azure-devops",
              origin: "https://dev.azure.com",
              normalizedURL: input.sourceURL,
              tokenURL: "https://dev.azure.com/contoso/_usersSettings/tokens",
              defaultBranch: input.importToken ? "main" : undefined,
              suggestedName: "Shop Portal",
              suggestedSlug: "shop-portal",
              message: input.importToken ? undefined : "This repository requires an access token.",
            }),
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
      await panel.getByRole("button", { name: "Import repository", exact: true }).click();
      const urlInput = panel.getByLabel("Git URL");
      await urlInput.fill("https://dev.azure.com/contoso/Web/_git/shop-portal");
      // Vercel compact 1-line preview shows auto-filled Name · slug, and auto-probe fires without blur!
      await expect(panel.getByText("Shop Portal")).toBeVisible();
      await expect(panel.getByText("shop-portal")).toBeVisible();
      const deepLink = panel.getByRole("link", { name: /Create token on Azure DevOps/ });
      await expect(deepLink).toHaveAttribute(
        "href",
        "https://dev.azure.com/contoso/_usersSettings/tokens",
      );
      await panel.getByRole("button", { name: "Edit", exact: true }).click();
      await expect(panel.getByLabel("Project name")).toHaveValue("Shop Portal");
      await expect(panel.getByLabel("Repository name")).toHaveValue("shop-portal");
      await panel.getByLabel("Access token").fill("ado-pat-token");
      await expect(panel.getByText(/Authenticated/)).toBeVisible();
      await panel.getByRole("button", { name: "Import", exact: true }).click();
      await expect(page).toHaveURL(new RegExp(`/projects/${projectID}$`));
      await expect(panel).toBeHidden();
      await expectNoHorizontalOverflow(page);
    });

    test("clears pasted PAT when URL changes host, updates autofill, and approves self-hosted Git host in 1 click", async ({
      page,
    }) => {
      const probeCalls: Array<{ url: string; token?: string | undefined }> = [];
      let customHosts: string[] = [];
      await mockKabiroRpc(page, {
        setup: {
          controller: {
            getImportHosts: async () => ({
              defaults: ["https://github.com", "https://gitlab.com"],
              custom: [...customHosts],
              allowed: ["https://github.com", "https://gitlab.com", ...customHosts],
            }),
            saveImportHosts: async (_actor: string, input: { origins: string[] }) => {
              customHosts = [...input.origins];
              return {
                defaults: ["https://github.com", "https://gitlab.com"],
                custom: [...customHosts],
                allowed: ["https://github.com", "https://gitlab.com", ...customHosts],
              };
            },
            probeImport: async (
              _actor: string,
              input: { sourceURL: string; importToken?: string },
            ) => {
              probeCalls.push({ url: input.sourceURL, token: input.importToken });
              if (
                input.sourceURL.startsWith("https://git.corp.internal") &&
                !customHosts.includes("https://git.corp.internal")
              ) {
                return {
                  status: "host-not-allowed",
                  provider: "git",
                  origin: "https://git.corp.internal",
                  normalizedURL: input.sourceURL,
                  tokenURL: null,
                  suggestedName: "Corp Api",
                  suggestedSlug: "corp-api",
                  message:
                    "Host https://git.corp.internal is not on the approved Git import list yet.",
                };
              }
              if (input.sourceURL.startsWith("https://github.com")) {
                return {
                  status: "auth-required",
                  provider: "github",
                  origin: "https://github.com",
                  normalizedURL: input.sourceURL,
                  tokenURL: "https://github.com/settings/personal-access-tokens/new",
                  suggestedName: "Secret Shop",
                  suggestedSlug: "secret-shop",
                  message: "This repository requires an access token.",
                };
              }
              return {
                status: "public",
                provider: input.sourceURL.startsWith("https://gitlab.com") ? "gitlab" : "git",
                origin: new URL(input.sourceURL).origin,
                normalizedURL: input.sourceURL,
                tokenURL: null,
                defaultBranch: "main",
                suggestedName: "Corp Api",
                suggestedSlug: "corp-api",
              };
            },
          } as never,
        },
      });

      const panel = await openSetupDialog(page);
      await panel.getByRole("button", { name: "Import repository", exact: true }).click();
      const urlInput = panel.getByLabel("Git URL");

      // Paste GitHub URL + PAT, then switch to self-hosted Git URL — PAT must NEVER leak!
      await urlInput.fill("https://github.com/acme/secret-shop");
      await expect(panel.getByText("Secret Shop")).toBeVisible();
      await expect(panel.getByLabel("Access token")).toBeVisible();
      await panel.getByLabel("Access token").fill("ghp-sensitive-secret");

      await urlInput.fill("https://git.corp.internal/platform/corp-api");
      await expect(panel.getByText("Corp Api")).toBeVisible();
      await expect(panel.getByText("corp-api")).toBeVisible();

      await expect(
        panel.getByRole("button", { name: "Allow https://git.corp.internal" }),
      ).toBeVisible();
      await panel.getByRole("button", { name: "Allow https://git.corp.internal" }).click();
      await expect(panel.getByText(/Public/)).toBeVisible();
      expect(
        probeCalls.filter((c) => c.url.includes("git.corp.internal")).every((c) => !c.token),
      ).toBe(true);
      await expectNoHorizontalOverflow(page);
    });

    test("renders Admin 3-step first-run card when empty and Factory Readiness banner on board", async ({
      page,
    }) => {
      // 1. Fresh installation (0 projects) shows Admin 3-step start card.
      let forceEmpty = true;
      await mockKabiroRpc(page, {
        planning: {
          listProjects: async () => ({ projects: [] }),
        } as never,
      });
      await page.route("**/_rpc/getBootstrap", async (route) => {
        if (!forceEmpty) return route.fallback();
        const res = await route.fetch();
        const json = (await res.json()) as {
          result?: Record<string, unknown>;
        };
        if (json.result) {
          json.result = {
            ...json.result,
            modelRelayConfigured: false,
            initialProjects: { projects: [] },
            initialBoard: null,
          };
        }
        await route.fulfill({ response: res, json });
      });
      await signIn(page);
      await expect(page.getByText("Set up your Software Factory")).toBeVisible();
      await expect(
        page.getByRole("button", { name: "Configure models", exact: true }),
      ).toBeVisible();
      await page.getByRole("button", { name: "Import Git repository" }).click();
      const setupRegion = page.getByRole("region", { name: "Project setup", exact: true });
      await expect(setupRegion).toBeVisible();
      await expect(
        setupRegion.getByRole("button", { name: "Import repository", exact: true }),
      ).toHaveAttribute("aria-pressed", "true");
      await expect(setupRegion.getByLabel("Git URL")).toBeVisible();
      await expectNoHorizontalOverflow(page);

      // 2. Imported project surfaces Factory Readiness cleanly inside the floating Island (never a board banner).
      forceEmpty = false;
      await page.unrouteAll({ behavior: "ignoreErrors" });
      await mockKabiroRpc(page, {
        setup: {
          controller: {
            readiness: async () => ({
              ready: false,
              stage: "planning",
              detectedLanguages: [],
              runtimes: [],
              factoryFiles: {
                present: [],
                missing: [".kabiro/system.json", ".forgejo/workflows/kabiro-verification.yml"],
              },
              configErrors: [],
              envTemplates: [".env.example"],
              missingSecretNames: ["DATABASE_URL", "STRIPE_KEY"],
              setupTicket: {
                id: crypto.randomUUID(),
                title: "Configure Kabiro Factory Readiness",
                state: "ready",
                active: false,
                startError: "Connect an AI model key before setup can run.",
              },
              recommendations: [],
            }),
          } as never,
        },
      });
      // Home chooses the first project again on reload; parallel journeys can change that list.
      // Use the typed RPC helper (including its Origin header), then pin the seeded project URL.
      const { projects } = await unwrapRpc(browserRpc(page, "getPlanningProjects", undefined));
      const targetProjectId = projects.find((p) => p.slug === "kabiro-starter")?.id;
      expect(targetProjectId, "The owned browser host seeds kabiro-starter").toBeDefined();
      const projectURL = `/projects/${targetProjectId}`;
      await page.goto(projectURL);
      await expect(page).toHaveURL(new RegExp(`${projectURL}$`));
      const island = page.locator(".kabiro-island-live-activity");
      await expect(island).toBeVisible();
      await expect(island.getByText("Connect an AI model key before setup can run.")).toBeVisible();
      await expect(island.getByRole("button", { name: "Retry setup", exact: true })).toBeVisible();
      // Apple Liquid Glass Satellite Pill + detached circular glass counter bubble (2) -> morphs symmetrically to 540px sheet.
      await expect(island.getByRole("button", { name: "Expand stack", exact: true })).toHaveText(
        "2",
      );
      await island.getByRole("button", { name: "Expand stack", exact: true }).click();
      await expect(island.getByText("Getting started")).toBeVisible();
      await island.getByText("Getting started").click();
      await expect(island.getByText("Invite your team")).toBeVisible();

      await page.keyboard.press("ControlOrMeta+j");
      const sidebarActivity = page.locator(".companion-live-activity");
      await expect(sidebarActivity).toBeVisible();
      await expect(island).toBeHidden();
      await expect(
        sidebarActivity.getByText("Connect an AI model key before setup can run."),
      ).toBeVisible();
      await expect(
        sidebarActivity.getByRole("button", { name: "Retry setup", exact: true }),
      ).toBeVisible();
      // Dismiss Readiness -> Onboarding card surfaces cleanly next, then dismiss Onboarding too.
      await sidebarActivity.getByRole("button", { name: "Dismiss", exact: true }).click();
      await expect(sidebarActivity.getByText("Getting started")).toBeVisible();
      await sidebarActivity.getByRole("button", { name: "Dismiss", exact: true }).click();
      await expect(sidebarActivity).toBeHidden();
      await page.keyboard.press("ControlOrMeta+j");
      await expect(island).toBeHidden();
      await page.reload();
      await expect(page).toHaveURL(new RegExp(`${projectURL}$`));
      await expect(page.getByRole("region", { name: "Ticket board", exact: true })).toBeVisible();
      await expect(island).toBeHidden();
      await expectNoHorizontalOverflow(page);
    });

    test("pre-fills missing .env template variables when clicking Add secrets in Island", async ({
      page,
    }) => {
      await mockKabiroRpc(page, {
        setup: {
          controller: {
            readiness: async () => ({
              ready: false,
              stage: "planning",
              detectedLanguages: [],
              runtimes: [],
              factoryFiles: {
                present: [],
                missing: [".kabiro/system.json", ".forgejo/workflows/kabiro-verification.yml"],
              },
              configErrors: [],
              envTemplates: [".env.example"],
              missingSecretNames: ["DATABASE_URL", "STRIPE_KEY"],
              setupTicket: null,
              recommendations: [],
            }),
          } as never,
        },
        environments: {
          get: async () => ({
            environment: "development",
            version: 0,
            variables: [],
            canManage: true,
            storeConfigured: true,
          }),
        } as never,
      });

      await signIn(page);
      const island = page.locator(".kabiro-island-live-activity");
      await expect(island).toBeVisible();
      await expect(
        island.getByText("Missing .env secrets: DATABASE_URL, STRIPE_KEY"),
      ).toBeVisible();
      await island.getByRole("button", { name: "Add secrets", exact: true }).click();
      await expect(page.getByText(/Pre-filled 2 variable/)).toBeVisible();
      await expect(page.getByText("DATABASE_URL")).toBeVisible();
      await expect(page.getByText("STRIPE_KEY")).toBeVisible();
      await expectNoHorizontalOverflow(page);
    });

    test("opens Personal Sandbox from empty stage and triggers Kaniko work-image build from Island", async ({
      page,
    }) => {
      const sandboxID = crypto.randomUUID();
      let forceEmpty = true;
      await mockKabiroRpc(page, {
        planning: {
          listProjects: async () =>
            forceEmpty
              ? { projects: [] }
              : {
                  projects: [
                    {
                      id: sandboxID,
                      slug: "sandbox-user",
                      name: "My Sandbox",
                      repositoryUrl: "https://forge.test/kabiro/sandbox-user",
                      defaultBranch: "main",
                      desktopBackgroundKey: "seaport-at-sunrise",
                      role: "developer",
                      manageProject: false,
                      createdAt: Date.now(),
                      updatedAt: Date.now(),
                    },
                  ],
                },
        } as never,
        setup: {
          controller: {
            openPersonalSandbox: async () => {
              forceEmpty = false;
              return {
                projectID: sandboxID,
                name: "My Sandbox",
                slug: "sandbox-user",
                created: true,
              };
            },
            readiness: async () => ({
              ready: false,
              stage: "planning",
              detectedLanguages: ["go"],
              runtimes: ["go"],
              factoryFiles: { present: [], missing: [".kabiro/system.json"] },
              configErrors: [],
              envTemplates: [],
              missingSecretNames: [],
              hasWorkDockerfile: true,
              workImageBuildAvailable: true,
              setupTicket: null,
              recommendations: [],
            }),
            buildWorkImage: async () => ({
              digest: `sha256:${"e".repeat(64)}`,
              image: `git.factory.test/p/work@sha256:${"e".repeat(64)}`,
              branch: "kabiro/work-image-deadbee",
              commitSha: "f".repeat(40),
              pullRequestUrl: "https://git.factory.test/kabiro/sandbox-user/pulls/1",
            }),
          } as never,
        },
      });
      await page.route("**/_rpc/getBootstrap", async (route) => {
        if (!forceEmpty) return route.fallback();
        const res = await route.fetch();
        const json = (await res.json()) as { result?: Record<string, unknown> };
        if (json.result) {
          json.result = {
            ...json.result,
            personalSandboxEnabled: true,
            initialProjects: { projects: [] },
            initialBoard: null,
          };
        }
        await route.fulfill({ response: res, json });
      });

      await signIn(page);
      await page.getByRole("button", { name: "Open my sandbox", exact: true }).click();
      await expect(page).toHaveURL(new RegExp(`/projects/${sandboxID}$`));

      const island = page.locator(".kabiro-island-live-activity");
      await expect(island).toBeVisible();
      await island.getByRole("button", { name: "Build work image", exact: true }).click();
      await expect(page.getByText(/kabiro\/work-image-deadbee/)).toBeVisible();
      await expectNoHorizontalOverflow(page);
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
