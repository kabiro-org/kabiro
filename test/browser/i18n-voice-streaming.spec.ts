import { mkdir } from "node:fs/promises";
import { expect } from "@playwright/test";
import { chooseSettingsPage, test } from "../fixtures/browser-test";
import {
  createBrowserSession,
  expectNoHorizontalOverflow,
  openSettingsFromDock,
} from "./support/browser-seed";

const evidence = ".kabiro/test-results/i18n-voice";

test.use({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
test.setTimeout(120_000);

let session: Awaited<ReturnType<typeof createBrowserSession>>;

test.beforeAll(async () => {
  await mkdir(evidence, { recursive: true });
});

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

  // Open Settings -> Profile & security and switch Language to Deutsch via dropdown
  await openSettingsFromDock(page);
  await chooseSettingsPage(page, "Profile & security");
  const languageSelect = page.getByRole("combobox", { name: /^(Language|Sprache)$/ });
  await expect(languageSelect).toBeVisible();
  await languageSelect.click();
  await page.getByRole("option", { name: "Deutsch", exact: true }).click();

  // Verify live reactive switch without reload
  await expect(page.locator("html")).toHaveAttribute("lang", "de");
  await expect(page.getByRole("combobox", { name: "Sprache", exact: true })).toBeVisible();

  await page.screenshot({ path: `${evidence}/de-account-menu-desktop.png` });

  // Return to Home Board & verify German Desktop Board + Account menu Appearance group
  await page.getByRole("button", { name: "Start", exact: true }).click();
  await expect(page.getByRole("region", { name: "Ticket-Board" })).toBeVisible();
  const accountButton = page.getByRole("button", { name: /^(Account menu for|Kontomenü für)/ });
  await accountButton.click();
  await expect(page.getByRole("group", { name: "Darstellung", exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await page.screenshot({ path: `${evidence}/de-board-desktop.png` });

  // Open Command Palette and verify localized language commands
  await page.keyboard.press("ControlOrMeta+k");
  const paletteInput = page.locator(".command-palette input");
  await expect(paletteInput).toBeVisible();
  await paletteInput.fill("Sprache");
  await expect(page.getByText("Sprache: Deutsch", { exact: true })).toBeVisible();
  await page.keyboard.press("Escape");

  // Reload and verify pre-paint persistence keeps German active
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("lang", "de");
  await expect(page.getByRole("region", { name: "Ticket-Board" })).toBeVisible();

  // Verify narrow mobile layout in German (no horizontal overflow)
  await page.setViewportSize({ width: 390, height: 844 });
  await accountButton.click();
  await page
    .locator("#profile-popover")
    .getByRole("button", { name: /Einstellungen/ })
    .click();
  await chooseSettingsPage(page, "Profil & Sicherheit");
  await expect(page.getByRole("combobox", { name: "Sprache", exact: true })).toBeVisible();
  await expectNoHorizontalOverflow(page);
  await page.screenshot({ path: `${evidence}/de-account-menu-narrow.png` });

  // Switch back to English cleanly
  await page.getByRole("combobox", { name: "Sprache", exact: true }).click();
  await page.getByRole("option", { name: "English", exact: true }).click();
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
});

test("dictates voice via /api/voice/transcribe and inserts transcribed text cleanly", async ({
  page,
}) => {
  const { projectId: id } = await session.addProject({
    name: "Voice Dictation Project",
    slugPrefix: "voice-dictation",
  });

  await page.addInitScript(() => {
    const fakeTrack = { stop() {} };
    const fakeStream = { getTracks: () => [fakeTrack] } as unknown as MediaStream;
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia: async () => fakeStream },
    });
    class FakeMediaRecorder {
      static isTypeSupported = () => true;
      state = "inactive";
      mimeType = "audio/webm";
      ondataavailable: ((e: { data: Blob }) => void) | null = null;
      onstop: (() => void) | null = null;
      start() {
        this.state = "recording";
        setTimeout(
          () => this.ondataavailable?.({ data: new Blob([new Uint8Array([1, 2, 3, 4])]) }),
          20,
        );
      }
      stop() {
        this.state = "inactive";
        this.onstop?.();
      }
    }
    (window as unknown as Record<string, unknown>)["MediaRecorder"] = FakeMediaRecorder;
  });

  await page.route("**/api/voice/status", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        available: true,
        mode: "cluster",
        maxBytes: 10 * 1024 * 1024,
        maxSeconds: 180,
      }),
    });
  });

  let transcribeCalled = false;
  await page.route("**/api/voice/transcribe", async (route) => {
    transcribeCalled = true;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ text: "Hallo Welt." }),
    });
  });

  await page.goto(`/projects/${id}`);
  await expect(page.locator(".home-brain-dump")).toBeVisible();

  const voiceButton = page.locator(".home-brain-dump .voice-trigger-button");
  await expect(voiceButton).toBeVisible();
  await voiceButton.click();

  await expect(page.locator(".home-brain-dump .voice-recording-pill")).toBeVisible();
  await page.screenshot({ path: `${evidence}/voice-streaming-live.png` });

  await page.locator(".home-brain-dump .voice-pill-done").click();
  await expect.poll(() => transcribeCalled).toBe(true);
  await expect(page.locator(".home-brain-dump .voice-trigger-button")).toBeVisible();
  const textarea = page.locator('.home-brain-dump textarea[name="brain-dump"]');
  await expect(textarea).toHaveValue("Hallo Welt.");
});
