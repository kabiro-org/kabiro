import { expect, type Page } from "@playwright/test";
import type { ModelConnectionView, ModelSettingsView } from "#domain/models";
import { chooseSettingsPage } from "../../fixtures/browser-test";
import { signIn } from "../../fixtures/kabiro-fixture";

const EMPTY_LIMITS = {
  requests: null,
  tokens: null,
  remainingRequests: null,
  remainingTokens: null,
};

export const readyRoleCheck = (modelId: string, structuredOutput = true) => ({
  status: "ready" as const,
  modelId,
  toolCall: true,
  structuredOutput,
  limits: EMPTY_LIMITS,
});

export const makeCatalogue = (
  overrides: {
    models?: string[];
    connections?: ModelConnectionView[];
    roles?: Array<{
      role: "planning" | "build";
      active: { connectionID: string; version: number; modelId: string } | null;
      check: null;
    }>;
  } = {},
) => ({
  providers: [
    { provider: "openai" as const, label: "OpenAI", models: overrides.models ?? ["example-model"] },
  ],
  connections: overrides.connections ?? [],
  roles: overrides.roles ?? [],
});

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
}
