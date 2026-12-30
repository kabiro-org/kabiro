import { expect, type Page } from "@playwright/test";
import type { ModelSettingsView } from "#domain/models";
import { chooseSettingsPage } from "../../fixtures/browser-test";
import { signIn } from "../../fixtures/kabiro-fixture";

export const makeModelView = (
  overrides: Partial<ModelSettingsView> & {
    reasoningEffort?: "medium" | "high" | "xhigh" | "max";
  },
): ModelSettingsView => {
  const models = overrides.models ?? ["example-model"];
  return {
    version: overrides.version ?? 0,
    source: overrides.source ?? "administrator",
    planningModelId: overrides.planningModelId ?? models[0] ?? "",
    buildModelId: overrides.buildModelId ?? models[1] ?? models[0] ?? "",
    models,
    reasoning: { build: overrides.reasoningEffort ?? "medium" },
    connection: overrides.connection ?? {
      configured: true,
      host: "provider.example",
      buildProvider: "openai",
    },
  };
};

export async function openKabiroModels(page: Page) {
  await signIn(page);
  await page.goto("/settings");
  const settings = page.getByRole("region", { name: "Settings", exact: true }).first();
  await expect(settings).toBeVisible();
  await chooseSettingsPage(page, "Models", "AI & Agents");
  const kabiroScope = settings
    .getByRole("group", { name: "Models scope", exact: true })
    .getByRole("button", { name: "Kabiro defaults", exact: true });
  if (await kabiroScope.isVisible()) await kabiroScope.click();
  return settings;
}

export async function installFakeVoiceRecorder(page: Page) {
  await page.addInitScript(() => {
    const fakeTrack = { stop() {} };
    const fakeStream = { getTracks: () => [fakeTrack] } as unknown as MediaStream;
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia: async () => fakeStream },
    });
    class FakeAudioContext {
      sampleRate = 16_000;
      state = "running";
      destination = {};
      createMediaStreamSource() {
        return { connect() {}, disconnect() {} };
      }
      createGain() {
        return { gain: { value: 1 }, connect() {}, disconnect() {} };
      }
      createAnalyser() {
        return {
          fftSize: 256,
          smoothingTimeConstant: 0.7,
          getByteTimeDomainData(buf: Uint8Array) {
            for (let i = 0; i < buf.length; i++)
              buf[i] = 128 + Math.round(Math.sin(i * 0.4 + performance.now() * 0.02) * 32);
          },
        };
      }
      createScriptProcessor() {
        const proc = {
          onaudioprocess: null as
            | ((e: { inputBuffer: { getChannelData: () => Float32Array } }) => void)
            | null,
          connect() {
            setTimeout(() => {
              const samples = new Float32Array(4096);
              for (let i = 0; i < samples.length; i++) samples[i] = Math.sin(i * 0.1) * 0.2;
              proc.onaudioprocess?.({ inputBuffer: { getChannelData: () => samples } });
            }, 20);
          },
          disconnect() {},
        };
        return proc;
      }
      async close() {}
    }
    (window as unknown as Record<string, unknown>)["AudioContext"] = FakeAudioContext;
  });
}
