import { expect } from "@playwright/test";
import type { ModelConnectionView } from "#domain/models";
import { CommandError } from "../../apps/kabiro/src/shared/command-error";
import { chooseSettingsPage, test } from "../fixtures/browser-test";
import { browserRpc, mockKabiroRpc, unwrapRpc } from "../fixtures/rpc";
import {
  createBrowserSession,
  expectNoHorizontalOverflow,
  openSettingsFromDock,
} from "./support/browser-seed";
import {
  installFakeVoiceRecorder,
  makeModelView,
  openKabiroModels,
} from "./support/model-settings";

test.describe("Model settings", () => {
  test("MCP landscape gallery stays distinct from portrait Skills in light and dark", async ({
    page,
  }) => {
    const settings = await openKabiroModels(page);
    const connections = ["sentry", "datadog", "custom"] as const;
    const connectionIds: string[] = [];
    for (const provider of connections) {
      const libraryId = `9aca0003-0000-4000-8000-00000000000${connections.indexOf(provider) + 1}`;
      connectionIds.push(libraryId);
      await unwrapRpc(
        browserRpc(page, "saveMCPDefinition", {
          libraryId,
          scope: "system",
          content: {
            key: `gallery-${provider}`,
            name:
              provider === "custom" ? "Team tools" : provider === "sentry" ? "Sentry" : "Datadog",
            description:
              provider === "sentry"
                ? "Investigate errors and issues with Sentry tools."
                : provider === "datadog"
                  ? "Investigate infrastructure and service signals with Datadog tools."
                  : "Shared tools for the team's Planning and Build workflows.",
            provider,
            endpoint: "https://example.com/mcp",
            roles: ["planning", "build"],
            authType: "none",
          },
        }),
      );
    }
    await unwrapRpc(
      browserRpc(page, "chooseMCP", {
        libraryId: connectionIds[0] as string,
        scope: "system",
        role: "build",
        state: "enable",
      }),
    );
    await chooseSettingsPage(page, "MCP connections", "AI & Agents");
    const library = settings.locator(".mcp-library");
    await expect(
      library.getByRole("heading", { name: "MCP connections", exact: true }),
    ).toBeVisible();
    await expect(library.locator(".mcp-cover")).toHaveCount(3);
    for (const theme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme: theme });
      await library
        .locator(".mcp-cover")
        .first()
        .evaluate((img: HTMLImageElement) => img.decode());
      const box = await library.locator(".mcp-cover").first().boundingBox();
      expect(box).not.toBeNull();
      expect((box?.width ?? 0) / (box?.height ?? 1)).toBeCloseTo(1.5, 1);
      await expect(library).toHaveScreenshot(`mcp-gallery-${theme}.png`);
    }
    await library.getByRole("button", { name: "+ Add connection", exact: true }).click();
    await expect(library.getByLabel("Connection settings")).toBeVisible();
    await library.getByRole("combobox", { name: "Authentication", exact: true }).click();
    await page.getByRole("option", { name: "Bearer token", exact: true }).click();
    await expect(library.getByLabel("Secret", { exact: true })).toHaveAttribute("type", "password");
    await page.setViewportSize({ width: 390, height: 844 });
    await expectNoHorizontalOverflow(page, 390);
    for (const libraryId of connectionIds)
      await unwrapRpc(browserRpc(page, "deleteMCPDefinition", { libraryId }));
  });
  test("first-run model setup has no placeholder defaults and keeps its primary action in view", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    const settings = await openKabiroModels(page);
    await expect(settings.getByRole("region", { name: "Coding", exact: true })).toContainText(
      "Not configured",
    );
    await expect(settings.getByLabel("Used for", { exact: true })).toHaveCount(0);
    await expect(
      settings.getByRole("checkbox", { name: /^Use deployment connection/ }),
    ).toHaveCount(0);
    await expect(settings).not.toContainText("kabiro-planning-model");
    await expect(settings).not.toContainText("kabiro-coding-model");
    for (const control of [
      settings.getByRole("heading", { name: "Planning & knowledge", exact: true }),
      settings.getByRole("heading", { name: "Coding", exact: true }),
      settings.getByRole("heading", { name: "Subagent / Fast", exact: true }),
      settings.getByRole("button", { name: "Add connection", exact: true }),
    ]) {
      await expect(control).toBeInViewport();
    }
    for (const theme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme: theme });
      await expect(
        settings.getByRole("heading", { name: "Subagent / Fast", exact: true }),
      ).toBeVisible();
    }
    await page.setViewportSize({ width: 390, height: 844 });
    await expectNoHorizontalOverflow(page, 390);
    await settings.getByRole("button", { name: "Add connection", exact: true }).click();
    await expect(settings.getByLabel("API key", { exact: true })).toHaveAttribute(
      "type",
      "password",
    );
    await expect(settings.getByText(/API keys are encrypted at rest/)).toBeVisible();
  });

  test("model administration is readable and keyboard accessible at desktop and narrow widths", async ({
    page,
  }) => {
    test.setTimeout(60_000);
    await page.setViewportSize({ width: 1440, height: 960 });
    const settings = await openKabiroModels(page);
    const { data: connections } = await unwrapRpc(browserRpc(page, "getModelSettings", undefined));
    await expect(settings.locator(".settings-content details")).toHaveCount(0);
    for (const role of connections.roles) {
      const expected = role.active?.modelId ?? "Not configured";
      const card = settings.getByRole("region", {
        name:
          role.role === "build"
            ? "Coding"
            : role.role === "subagent"
              ? "Subagent / Fast"
              : "Planning & knowledge",
        exact: true,
      });
      if (expected === "Not configured") await expect(card).toContainText(expected);
      else await expect(card.getByLabel("Model", { exact: true })).toHaveValue(expected);
    }
    await settings.getByRole("button", { name: "Add connection", exact: true }).click();
    await expect(settings.getByLabel("API key", { exact: true })).toHaveAttribute(
      "type",
      "password",
    );
    await expect(settings.getByLabel("API key", { exact: true })).toHaveValue("");
    await settings.getByLabel("Provider", { exact: true }).focus();
    await page.keyboard.press("Tab");
    await expect(settings.getByLabel("API key", { exact: true })).toBeFocused();
    await settings.getByRole("button", { name: "Cancel", exact: true }).click();
    await page.setViewportSize({ width: 390, height: 844 });
    await expectNoHorizontalOverflow(page, 390);
    for (const control of await settings
      .locator(".settings-content select, .settings-content input, .settings-content button")
      .all()) {
      const box = await control.boundingBox();
      if (!box) continue;
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(390);
    }
    await page.getByRole("button", { name: /^Home/ }).click();
    await expect(settings).toBeHidden();
  });

  test("Coding reasoning is adjustable without permitting low or disabled reasoning and retains conflicts", async ({
    page,
  }) => {
    let version = 4;
    let reasoningEffort: "medium" | "high" | "xhigh" | "max" = "medium";
    let conflict = false;
    const connectionID = crypto.randomUUID();
    const writes: unknown[] = [];
    await mockKabiroRpc(page, {
      models: {
        getForManager: async () => ({
          settings: makeModelView({
            version,
            models: ["plan", "gpt-6.1-sol"],
            reasoningEffort,
            connection: {
              configured: true,
              host: "owned.openai.azure.com",
              buildProvider: "openai",
            },
          }),
          data: {
            providers: [{ provider: "openai", label: "OpenAI", models: ["plan", "gpt-6.1-sol"] }],
            connections: [
              {
                connectionID,
                version: 1,
                provider: "openai",
                endpoint: "https://owned.openai.azure.com/openai/v1",
                configured: true,
              },
            ],
            roles: [
              { role: "planning", active: { connectionID, modelId: "plan" } },
              { role: "build", active: { connectionID, modelId: "gpt-6.1-sol" } },
            ],
          },
        }),
        selectRole: async (_actor, value) => {
          writes.push(value);
          if (conflict) throw new CommandError("conflict", "Settings changed elsewhere");
          expect(value.role).toBe("build");
          expect(value.connectionID).toBe(connectionID);
          expect(value.modelId).toBe("gpt-6.1-sol");
          if (!value.reasoningEffort || value.reasoningEffort === "low")
            throw new Error("Coding save must carry the selected reasoning");
          reasoningEffort = value.reasoningEffort;
          version++;
          return { role: value.role, active: { connectionID, modelId: value.modelId } };
        },
      },
    });
    const settings = await openKabiroModels(page);
    const coding = settings.getByRole("region", { name: "Coding", exact: true });
    const select = coding.getByRole("combobox", { name: "Reasoning", exact: true });
    await expect(select).toContainText("Medium");
    await select.click();
    await expect(page.getByRole("option")).toHaveText(["Medium", "High", "Extra high", "Maximum"]);
    await page.getByRole("option", { name: "High", exact: true }).click();
    await coding.getByRole("button", { name: "Save models", exact: true }).click();
    await expect(coding.getByText("Model settings saved.", { exact: true })).toBeVisible();
    expect(reasoningEffort).toBe("high");
    conflict = true;
    await select.click();
    await page.getByRole("option", { name: "Extra high", exact: true }).click();
    await coding.getByRole("button", { name: "Save models", exact: true }).click();
    await expect(settings.getByRole("alert")).toHaveText("Settings changed elsewhere");
    await expect(select).toContainText("Extra high");
    await settings.getByRole("button", { name: "Reload settings" }).click();
    await expect(select).toContainText("High");
    expect(writes).toHaveLength(2);
    await page.setViewportSize({ width: 390, height: 844 });
    await select.scrollIntoViewIfNeeded();
    await expectNoHorizontalOverflow(page, 390);
  });

  test("connection setup recovers a rejected endpoint, never repopulates a saved key, and prioritizes discovered models", async ({
    page,
  }) => {
    let saved: ModelConnectionView | undefined;
    const writes: Array<{ endpoint: string | null }> = [];
    let roleCalls = 0;
    await mockKabiroRpc(page, {
      models: {
        getForManager: async () => ({
          settings: makeModelView({
            models: ["sdk-shared", "sdk-fallback"],
            connection: { configured: true, host: "proxy.example", buildProvider: "openai" },
          }),
          data: {
            providers: [
              { provider: "openai", label: "OpenAI", models: ["sdk-shared", "sdk-fallback"] },
            ],
            connections: saved
              ? [{ ...saved, discoveredModels: ["live-discovered-1", "sdk-shared"] }]
              : [],
            roles: [
              { role: "planning", active: null },
              { role: "build", active: null },
            ],
          },
        }),
        selectRole: async () => {
          roleCalls++;
          throw new Error("This connection-only test must never select a role");
        },
        save: async (_actor, value) => {
          writes.push(value);
          if (writes.length === 1)
            throw new CommandError("conflict", "Model endpoint must use HTTPS");
          saved = {
            connectionID: value.connectionID,
            version: 1,
            provider: value.provider,
            endpoint: value.endpoint,
            configured: true,
          };
          return saved;
        },
      },
    });
    const settings = await openKabiroModels(page);
    await settings.getByRole("button", { name: "Add connection", exact: true }).click();
    const key = settings.getByLabel("API key", { exact: true });
    await key.fill("owned-fake-provider-key");
    const endpoint = settings.getByLabel("Approved HTTPS endpoint (optional)", { exact: true });
    await endpoint.fill("http://owned.invalid/v1");
    await settings.getByRole("button", { name: "Save connection", exact: true }).click();
    await expect(settings.getByRole("alert")).toHaveText("Model endpoint must use HTTPS");
    await expect(endpoint).toBeEnabled();
    await expect(key).toBeEnabled();
    await endpoint.fill("https://owned.openai.azure.com/openai/v1");
    await settings.getByRole("button", { name: "Save connection", exact: true }).click();
    await expect(
      settings.getByRole("status").filter({ hasText: "Connection saved and encrypted." }),
    ).toBeVisible();
    expect(roleCalls).toBe(0);
    expect(writes).toHaveLength(2);
    expect(writes[1]?.endpoint).toBe("https://owned.openai.azure.com/openai/v1");

    await settings.getByRole("button", { name: /^Update key/ }).click();
    await expect(key).toHaveValue("");
    await expect(key).toHaveAttribute("type", "password");
    await settings.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(key).toHaveCount(0);

    await expect(settings.getByText("Models: 2", { exact: true })).toBeVisible();
    const coding = settings.getByRole("region", { name: "Coding", exact: true });
    const modelSelect = coding.getByRole("combobox", { name: "Model", exact: true });
    await modelSelect.click();
    await expect(page.getByRole("option")).toHaveText([
      "Choose a model",
      "live-discovered-1",
      "sdk-shared",
      "sdk-fallback",
      "Other model / Azure deployment…",
    ]);
    await page
      .getByRole("option", { name: "Other model / Azure deployment…", exact: true })
      .click();
    const customInput = coding.getByLabel("Model or deployment ID", { exact: true });
    await expect(customInput).toBeVisible();
    await customInput.fill("my-custom-deployment");
    await expect(customInput).toHaveValue("my-custom-deployment");
  });
});

test.describe("i18n and Voice dictation", () => {
  test.use({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
  test.setTimeout(120_000);

  let session: Awaited<ReturnType<typeof createBrowserSession>>;

  test.beforeEach(async ({ page }) => {
    session = await createBrowserSession(page, {
      projectDefaults: {
        repositoryUrl: "https://example.invalid/i18n.git",
        desktopBackgroundKey: "the-harvesters",
      },
    });
  });

  test.afterEach(async () => {
    await session?.dispose();
  });

  test("switches UI live between English and German, persists across reload, and preserves clean desktop & narrow layouts", async ({
    page,
  }) => {
    const { projectId: id } = await session.addProject({
      name: "I18n Test Project",
      slugPrefix: "i18n-live",
    });
    await session.addTicket(id, { title: "Internationalized Ticket", state: "ready" });

    await page.goto(`/projects/${id}`);
    await expect(page.locator("html")).toHaveAttribute("lang", "en");
    const board = page.getByRole("region", { name: "Ticket board" });
    await expect(board).toBeVisible();
    await expect(board.getByText("Internationalized Ticket")).toBeVisible();

    await openSettingsFromDock(page);
    await chooseSettingsPage(page, "Profile & security");
    const languageSelect = page.getByRole("combobox", { name: /^(Language|Sprache)$/ });
    await expect(languageSelect).toBeVisible();
    await languageSelect.click();
    await page.getByRole("option", { name: "Deutsch", exact: true }).click();

    await expect(page.locator("html")).toHaveAttribute("lang", "de");
    await expect(page.getByRole("combobox", { name: "Sprache", exact: true })).toBeVisible();

    await page.getByRole("button", { name: "Start", exact: true }).click();
    await expect(page.getByRole("region", { name: "Ticket-Board" })).toBeVisible();
    const accountButton = page.getByRole("button", { name: /^(Account menu for|Kontomenü für)/ });
    await accountButton.click();
    await expect(page.getByRole("group", { name: "Darstellung", exact: true })).toBeVisible();
    await expect(page.locator("#profile-popover .dock-mcp-section code")).toContainText("/api/mcp");
    await page.keyboard.press("Escape");

    await page.keyboard.press("ControlOrMeta+k");
    const paletteInput = page.locator(".command-palette input");
    await expect(paletteInput).toBeVisible();
    await expect(page.locator(".command-palette-empty")).toBeHidden();
    await paletteInput.fill("Sprache");
    await expect(page.getByText("Sprache: Deutsch", { exact: true })).toBeVisible();
    await page.keyboard.press("Escape");

    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("lang", "de");
    await expect(page.getByRole("region", { name: "Ticket-Board" })).toBeVisible();

    await page.setViewportSize({ width: 390, height: 844 });
    await accountButton.click();
    await page
      .locator("#profile-popover")
      .getByRole("button", { name: /Einstellungen/ })
      .click();
    await expect(
      page.locator(".settings-sidebar").getByRole("button", { name: "Einrichtung", exact: true }),
    ).toHaveCount(0);
    await chooseSettingsPage(page, "Profil & Sicherheit");
    await expect(page.getByRole("combobox", { name: "Sprache", exact: true })).toBeVisible();
    await expectNoHorizontalOverflow(page);

    await page.getByRole("combobox", { name: "Sprache", exact: true }).click();
    await page.getByRole("option", { name: "English", exact: true }).click();
    await expect(page.locator("html")).toHaveAttribute("lang", "en");
  });

  test("dictates voice via /api/voice/transcribe with full-width composer waveform and WAV upload", async ({
    page,
  }) => {
    const { projectId: id } = await session.addProject({
      name: "Voice Dictation Project",
      slugPrefix: "voice-dictation",
    });
    await installFakeVoiceRecorder(page);

    await page.route("**/api/voice/status", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          available: true,
          maxBytes: 10 * 1024 * 1024,
          maxSeconds: 180,
        }),
      });
    });

    let uploadedContentType = "";
    let uploadedHeader = "";
    await page.route("**/api/voice/transcribe", async (route) => {
      const req = route.request();
      uploadedContentType = req.headers()["content-type"] ?? "";
      const body = req.postDataBuffer();
      uploadedHeader = body ? body.subarray(0, 4).toString("ascii") : "";
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ text: "Hallo Welt." }),
      });
    });

    await page.goto(`/projects/${id}`);
    await expect(page.locator(".kabiro-island-capsule")).toBeVisible();

    const voiceButton = page.locator(".kabiro-island-capsule .voice-trigger-button");
    await expect(voiceButton).toBeVisible();
    await voiceButton.click();

    const composerBar = page.locator(".kabiro-island-capsule .voice-composer-bar");
    await expect(composerBar).toBeVisible();
    await expect(composerBar.locator(".voice-waveform canvas")).toBeVisible();
    await expect(composerBar.locator(".voice-pill-send")).toBeVisible();
    await expect(
      page.locator('.kabiro-island-capsule textarea[name="island-message"]'),
    ).toBeHidden();

    await composerBar.locator(".voice-pill-done").click();
    await expect.poll(() => uploadedContentType).toContain("audio/wav");
    expect(uploadedHeader).toBe("RIFF");
    await expect(page.locator(".kabiro-island-capsule .voice-trigger-button")).toBeVisible();
    await expect(
      page.locator('.kabiro-island-capsule textarea[name="island-message"]'),
    ).toHaveValue("Hallo Welt.");
  });
});
