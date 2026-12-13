import { expect, type Page } from "@playwright/test";
import { projectSetupView, setupReadiness } from "#domain/project";
import { test as base, openProjectMenu } from "../../fixtures/browser-test";
import { withDisposable, withOwnedResource } from "../../fixtures/integration-helpers";
import { kabiroProcess } from "../../fixtures/kabiro-process";
import { ownedPostgresServer } from "../../fixtures/postgres-server";
import { mockKabiroFunctions } from "../../fixtures/server-functions";
import { signInAs } from "./browser-seed";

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
      await withOwnedResource(() => ownedPostgresServer(), use);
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
      await withDisposable(kabiro, async (owned) => {
        await owned.start();
        await use(owned);
      });
    },
    // The setup commands are mocked; each test owns a fresh browser context.
    // Share only this suite's authenticated host, never a retained installation.
    // Its application readiness already allows 30s.
    { scope: "worker", timeout: 180_000 },
  ],
  signIn: async ({ kabiro }, use) => {
    await use((page) =>
      signInAs(page, {
        baseURL: kabiro.base,
        email: `owned-${kabiro.id}@kabiro.local`,
        password: "owned-process-password-not-a-secret",
      }),
    );
  },
});

export async function openSetupDialog(page: Page, signIn: SignIn) {
  await signIn(page);
  await openProjectMenu(page);
  await page.getByRole("button", { name: /^(Create project|Continue setup)$/ }).click();
  return page.getByRole("region", { name: "Project setup", exact: true });
}

export function makeSetupDraft(
  overrides: Partial<Parameters<typeof projectSetupView.parse>[0]> = {},
) {
  return projectSetupView.parse({
    id: crypto.randomUUID(),
    name: "Owned recovery import",
    slug: `recovery-${crypto.randomUUID().slice(0, 8)}`,
    kind: "import",
    sourceURL: "https://example.invalid/owned.git",
    state: "created",
    projectID: crypto.randomUUID(),
    commandID: crypto.randomUUID(),
    failure: null,
    ...overrides,
  });
}

export async function openImportedSetup(page: Page, signIn: SignIn) {
  const projectID = crypto.randomUUID();
  const draft = makeSetupDraft({
    slug: `recovery-${projectID.slice(0, 8)}`,
    projectID,
  });
  await mockKabiroFunctions(page, {
    setup: {
      draft: async () => draft,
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
