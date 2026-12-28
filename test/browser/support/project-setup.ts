import type { Page } from "@playwright/test";
import type { ProjectSetupView } from "#domain/project";
import { openProjectMenu } from "../../fixtures/browser-test";
import { signIn } from "../../fixtures/kabiro-fixture";

export const SETUP_VIEWPORT_DEVICES = [
  { name: "desktop", width: 1440, height: 1000, hasTouch: false },
  { name: "narrow", width: 390, height: 844, hasTouch: false },
] as const;

export async function openSetupDialog(page: Page) {
  await signIn(page);
  await openProjectMenu(page);
  await page.getByRole("button", { name: /^(Create project|Continue setup)$/ }).click();
  return page.getByRole("region", { name: "Project setup", exact: true });
}

export function makeSetupResult(overrides: Partial<ProjectSetupView> = {}): ProjectSetupView {
  return {
    projectID: crypto.randomUUID(),
    name: "Owned recovery import",
    slug: `recovery-${crypto.randomUUID().slice(0, 8)}`,
    kind: "import",
    ...overrides,
  };
}
