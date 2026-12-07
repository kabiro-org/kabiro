import { expect, type Page } from "@playwright/test";
import { projectSetupView, setupReadiness } from "#domain/project/setup";
import { test as base } from "../../fixtures/browser-test";
import { kabiroProcess } from "../../fixtures/kabiro-process";
import { ownedPostgresServer } from "../../fixtures/postgres-server";
import { openProjectMenu } from "../../fixtures/project-menu";
import { mockKabiroFunctions } from "../../fixtures/server-functions";

export type SignIn = (page: Page) => Promise<void>;

export const SETUP_VIEWPORT_DEVICES = [
  { name: "desktop", width: 1440, height: 1000, hasTouch: false },
  { name: "narrow", width: 390, height: 844, hasTouch: false },
  { name: "touch", width: 390, height: 844, hasTouch: true },
] as const;

export const test = base.extend<
  { signIn: SignIn },
  {
    postgres: Awaited<ReturnType<typeof ownedPostgresServer>>;
    kabiro: Awaited<ReturnType<typeof kabiroProcess>>;
  }
>({
  postgres: [
    // biome-ignore lint/correctness/noEmptyPattern: Playwright requires a destructured fixture argument.
    async ({}, use) => {
      const postgres = await ownedPostgresServer();
      try {
        await use(postgres);
      } finally {
        await postgres.dispose();
      }
    },
    // A cold owned PostgreSQL container took 64s through initdb before accepting
    // TCP. This bounds fixture setup, not an application or inference deadline.
    { scope: "worker", timeout: 120_000 },
  ],
  kabiro: [
    async ({ postgres }, use) => {
      const previous = process.env["KABIRO_TEST_POSTGRES"];
      let kabiro: Awaited<ReturnType<typeof kabiroProcess>>;
      try {
        process.env["KABIRO_TEST_POSTGRES"] = JSON.stringify(postgres.identity);
        kabiro = await kabiroProcess();
      } finally {
        if (previous === undefined) delete process.env["KABIRO_TEST_POSTGRES"];
        else process.env["KABIRO_TEST_POSTGRES"] = previous;
      }
      try {
        await kabiro.startPlanningCache();
        await kabiro.start();
        await use(kabiro);
      } finally {
        await kabiro.dispose();
      }
    },
    // The setup commands are mocked; each test owns a fresh browser context.
    // Share only this suite's authenticated host, never a retained installation.
    // Its cache and application readiness already allow 120s and 30s respectively.
    { scope: "worker", timeout: 180_000 },
  ],
  signIn: async ({ kabiro }, use) => {
    await use(async (page) => {
      await page.goto(kabiro.base);
      await page.getByLabel("Email", { exact: true }).fill(`owned-${kabiro.id}@kabiro.local`);
      await page
        .getByLabel("Password", { exact: true })
        .fill("owned-process-password-not-a-secret");
      await page.getByRole("button", { name: "Sign in", exact: true }).click();
    });
  },
});

export async function openImportedSetup(page: Page, signIn: SignIn) {
  const projectID = crypto.randomUUID();
  const draft = {
    id: crypto.randomUUID(),
    version: 1,
    name: "Owned recovery import",
    slug: `recovery-${projectID.slice(0, 8)}`,
    kind: "import",
    sourceURL: "https://example.invalid/owned.git",
    state: "created",
    projectID,
    commandID: crypto.randomUUID(),
    failure: null,
  };
  await mockKabiroFunctions(page, {
    setup: {
      draft: async () => projectSetupView.parse(draft),
      begin: async () => projectSetupView.parse(draft),
      readiness: async () => [],
    },
  });
  return {
    projectID,
    async open() {
      await signIn(page);
      await openProjectMenu(page);
      await page.getByRole("button", { name: "Create project", exact: true }).click();
      await expect(page.getByRole("heading", { name: draft.name, exact: true })).toBeVisible();
      return page.getByRole("region", { name: "Project configuration", exact: true });
    },
  };
}

export function nativePreparationReadiness() {
  return setupReadiness.parse([
    ...["configuration", "development-secrets", "preview-secrets", "protection", "hook"].map(
      (task) => ({
        task,
        state: "ready",
        commandID: crypto.randomUUID(),
        operationID: null,
        failure: null,
      }),
    ),
    {
      task: "wiki",
      state: "running",
      commandID: crypto.randomUUID(),
      operationID: crypto.randomUUID(),
      failure: null,
    },
    {
      task: "main-preview",
      state: "failed",
      commandID: crypto.randomUUID(),
      operationID: null,
      failure: "Project preparation failed. Check the saved commands, then retry Main Preview.",
    },
  ]);
}

export function portQuestionInspection(projectID: string) {
  return {
    id: crypto.randomUUID(),
    projectID,
    sourceCommit: "a".repeat(40),
    state: "proposal",
    failure: null,
    output: {
      purpose: "Configure the imported app",
      services: [],
      uncertainty: [],
      files: [],
      questions: [{ id: "port", question: "Which port should the app use?" }],
    },
  };
}
