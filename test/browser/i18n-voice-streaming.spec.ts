import { mkdir } from "node:fs/promises";
import { expect } from "@playwright/test";
import { createDatabase } from "#db/client";
import { test } from "../fixtures/browser-test";
import { browserBootstrap } from "../fixtures/server-functions";
import { deleteFactoryProject, signIn } from "../support/factory-fixture";

const evidence = ".kabiro/test-results/i18n-voice";

test.use({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
test.setTimeout(120_000);

let database: ReturnType<typeof createDatabase>;
let userID = "";
const projects: string[] = [];

async function addProject(name: string, slug: string) {
  const id = crypto.randomUUID();
  projects.push(id);
  await database.client`INSERT INTO kabiro.project(id,slug,name,repository_url,default_branch,actor_template_path,created_by,desktop_background_key)
    VALUES(${id},${`${slug}-${id.slice(0, 8)}`},${name},'https://example.invalid/i18n.git','main','.kabiro/actor-template.json',${userID},'the-harvesters')`;
  return id;
}

test.beforeAll(async () => {
  await mkdir(evidence, { recursive: true });
});

test.beforeEach(async ({ page }) => {
  await signIn(page);
  userID = (await browserBootstrap(page)).session.user.id;
  database = createDatabase(1);
});

test.afterEach(async () => {
  for (const id of projects.splice(0)) await deleteFactoryProject(id, database);
  await database?.client.end();
});

test("switches UI live between English and German, persists across reload, and preserves clean desktop & narrow layouts", async ({
  page,
}) => {
  const id = await addProject("I18n Test Project", "i18n-live");
  await database.client`INSERT INTO kabiro.ticket(id,project_id,title,state,created_by)
    VALUES(${crypto.randomUUID()},${id},'Internationalized Ticket','ready',${userID})`;

  await page.goto(`/projects/${id}`);
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  const board = page.getByRole("region", { name: "Ticket board" });
  await expect(board).toBeVisible();
  await expect(board.getByText("Internationalized Ticket")).toBeVisible();

  // Open Account menu in Top Dock and switch Language to Deutsch
  const accountButton = page.getByRole("button", { name: /^(Account menu for|Kontomenü für)/ });
  await accountButton.click();
  await expect(page.getByRole("group", { name: "Language" })).toBeVisible();
  await expect(page.getByRole("group", { name: "Voice dictation" })).toBeVisible();
  await page
    .getByRole("group", { name: "Language" })
    .getByRole("button", { name: "Deutsch" })
    .click();

  // Verify live reactive switch without reload
  await expect(page.locator("html")).toHaveAttribute("lang", "de");
  await expect(page.getByRole("group", { name: "Sprache", exact: true })).toBeVisible();
  await expect(page.getByRole("group", { name: "Darstellung", exact: true })).toBeVisible();
  await expect(page.getByRole("group", { name: "Spracheingabe", exact: true })).toBeVisible();

  await page.screenshot({ path: `${evidence}/de-account-menu-desktop.png` });

  // Close Account menu & verify German Desktop Board + Home Composer
  await page.keyboard.press("Escape");
  await expect(page.getByRole("region", { name: "Ticket-Board" })).toBeVisible();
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
  await expect(page.getByRole("group", { name: "Sprache", exact: true })).toBeVisible();
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
  );
  expect(overflow).toBe(false);
  await page.screenshot({ path: `${evidence}/de-account-menu-narrow.png` });

  // Switch back to English cleanly
  await page
    .getByRole("group", { name: "Sprache", exact: true })
    .getByRole("button", { name: "English" })
    .click();
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
});

test("streams live voice transcription over /api/voice/stream with interim delta, live final insertion, and language hint", async ({
  page,
}) => {
  const id = await addProject("Voice Stream Project", "voice-stream");

  // Mock browser audio capture APIs so headless Chromium can run AudioWorklet PCM streaming deterministically
  await page.addInitScript(() => {
    const fakeTrack = { stop() {} };
    const fakeStream = { getTracks: () => [fakeTrack] } as unknown as MediaStream;
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: async () => fakeStream,
      },
    });
    class FakeAudioWorkletNode {
      port = {
        onmessage: null as ((event: MessageEvent) => void) | null,
        postMessage() {},
      };
      private timer: ReturnType<typeof setInterval>;
      constructor() {
        this.timer = setInterval(() => {
          const pcm16 = new Int16Array(2400).buffer;
          this.port.onmessage?.(
            new MessageEvent("message", {
              data: { pcm16, levels: [0.4, 0.7, 0.6, 0.35] },
            }),
          );
        }, 120);
      }
      connect() {}
      disconnect() {
        clearInterval(this.timer);
      }
    }
    class FakeAudioContext {
      sampleRate = 48000;
      state = "running";
      destination = {};
      audioWorklet = {
        addModule: async () => {},
      };
      createMediaStreamSource() {
        return { connect() {}, disconnect() {} };
      }
      createGain() {
        return { gain: { value: 0 }, connect() {}, disconnect() {} };
      }
      async resume() {}
      async close() {}
    }
    (window as unknown as Record<string, unknown>)["AudioContext"] = FakeAudioContext;
    (window as unknown as Record<string, unknown>)["AudioWorkletNode"] = FakeAudioWorkletNode;
  });

  await page.route("**/api/voice/status", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        available: true,
        streaming: true,
        mode: "cluster",
        maxBytes: 10 * 1024 * 1024,
        maxSeconds: 180,
      }),
    });
  });

  let streamURL = "";
  let receivedBinaryChunks = 0;
  let receivedCommit = false;
  let pushToClient: ((payload: Record<string, unknown>) => void) | undefined;

  await page.routeWebSocket(/\/api\/voice\/stream/, (ws) => {
    streamURL = ws.url();
    pushToClient = (payload) => ws.send(JSON.stringify(payload));
    ws.onMessage((message) => {
      if (typeof message === "string") {
        const parsed = JSON.parse(message) as { type?: string };
        if (parsed.type === "commit") {
          receivedCommit = true;
          ws.send(JSON.stringify({ type: "done" }));
          ws.close();
        }
      } else {
        receivedBinaryChunks++;
      }
    });
    // Signal ready immediately after connection
    setTimeout(() => {
      ws.send(JSON.stringify({ type: "ready" }));
    }, 30);
  });

  await page.goto(`/projects/${id}`);
  await expect(page.locator(".home-brain-dump")).toBeVisible();

  // Choose DE for voice dictation in Account Menu while UI remains EN
  await page.getByRole("button", { name: /^(Account menu for|Kontomenü für)/ }).click();
  await page
    .getByRole("group", { name: "Voice dictation" })
    .getByRole("button", { name: "DE", exact: true })
    .click();
  await page.keyboard.press("Escape");

  // Start streaming voice dictation in Home Brain Dump
  const voiceButton = page.locator(".home-brain-dump .voice-trigger-button");
  await expect(voiceButton).toBeVisible();
  await voiceButton.click();

  await expect(page.locator(".home-brain-dump .voice-recording-pill")).toBeVisible();
  expect(streamURL).toContain("/api/voice/stream");
  expect(streamURL).toContain("language=de");

  // Push live interim delta and verify interim pill renders
  pushToClient?.({ type: "delta", itemId: "utt-1", text: "Hallo " });
  await expect(page.locator(".home-dump-interim")).toHaveText("Hallo");

  await page.screenshot({ path: `${evidence}/voice-streaming-live.png` });

  // Push finalized utterance while still recording -> appears live in textarea!
  pushToClient?.({ type: "final", itemId: "utt-1", text: "Hallo Welt." });
  const textarea = page.locator('.home-brain-dump textarea[name="brain-dump"]');
  await expect(textarea).toHaveValue("Hallo Welt.");

  // Ensure PCM binary frames actually streamed to server
  await expect.poll(() => receivedBinaryChunks).toBeGreaterThan(0);

  // Click Done -> sends commit, receives done, returns cleanly to idle with text retained
  await page.locator(".home-brain-dump .voice-pill-done").click();
  await expect.poll(() => receivedCommit).toBe(true);
  await expect(page.locator(".home-brain-dump .voice-trigger-button")).toBeVisible();
  await expect(textarea).toHaveValue("Hallo Welt.");
});
