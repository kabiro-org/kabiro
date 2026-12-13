import { availableParallelism } from "node:os";
import { defineConfig } from "@playwright/test";

const { PLAYWRIGHT_CHROMIUM_EXECUTABLE } = process.env;
const ownedKabiroFiles = ["inbox-kabiro.spec.ts"];
process.env["KABIRO_BROWSER_RUN_ID"] ??= crypto.randomUUID();

export default defineConfig({
  globalSetup: "./test/fixtures/browser-build.ts",
  testDir: "test/browser",
  testMatch: "**/*.spec.ts",
  grepInvert: /@paid\b/,
  projects: [
    {
      name: "owned-kabiro-setup",
      testMatch: "**/owned-kabiro.setup.ts",
      teardown: "owned-kabiro-teardown",
    },
    { name: "owned-kabiro-teardown", testMatch: "**/owned-kabiro.teardown.ts" },
    {
      name: "owned-kabiro",
      testMatch: ownedKabiroFiles.map((name) => `**/${name}`),
      dependencies: ["owned-kabiro-setup"],
    },
    { name: "ui", testIgnore: ownedKabiroFiles.map((name) => `**/${name}`) },
  ],
  outputDir: `.kabiro/test-results/browser-ui/${process.env["KABIRO_BROWSER_RUN_ID"]}`,
  timeout: 180_000,
  expect: { timeout: 30_000 },
  use: {
    baseURL: process.env["KABIRO_BROWSER_BASE_URL"] ?? "http://127.0.0.1:3000",
    headless: true,
    trace: "retain-on-failure",
    ...(PLAYWRIGHT_CHROMIUM_EXECUTABLE
      ? { launchOptions: { executablePath: PLAYWRIGHT_CHROMIUM_EXECUTABLE } }
      : {}),
  },
  retries: Number(process.env["KABIRO_BROWSER_RETRIES"] ?? 0),
  workers: Number(
    process.env["KABIRO_BROWSER_WORKERS"] ?? Math.min(4, Math.max(2, availableParallelism())),
  ),
});
