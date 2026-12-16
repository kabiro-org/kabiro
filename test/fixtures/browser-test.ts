import { test as base, expect, type Page } from "@playwright/test";

// Keep native development diagnostics enabled and fail on structural reactivity errors.
const reactivityError =
  /\[(?:STRICT_[A-Z_]+|REACTIVE_WRITE_[A-Z_]+|NO_OWNER_[A-Z_]+|PRIMITIVE_[A-Z_]+|[A-Z_]*CLEANUP[A-Z_]*|REACTIVITY_HALTED|EFFECT_RELAY_TEAR|EFFECT_WRITES_OWN_SOURCE|UNTRACKED_READ_AFTER_AWAIT|UNSTABLE_LIST_IDENTITY)\]/;

function observeBrowserErrors(page: Page) {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (reactivityError.test(message.text())) errors.push(message.text());
  });
  return errors;
}

export const test = base.extend<{ solidDiagnostics: undefined }>({
  solidDiagnostics: [
    async ({ context }, use) => {
      const errors: string[][] = [];
      for (const page of context.pages()) errors.push(observeBrowserErrors(page));
      context.on("page", (page) => errors.push(observeBrowserErrors(page)));
      await use(undefined);
      expect(
        errors.flat(),
        "Structural Solid diagnostics must not be hidden by passing UI assertions",
      ).toEqual([]);
    },
    { auto: true },
  ],
});

/** Project switcher lives in the floating Top Dock on both desktop and narrow viewports. */
export async function openProjectMenu(page: Page) {
  await page.getByRole("button", { name: /open project menu$/i }).click();
}

async function openSettingsNavigation(page: Page) {
  const workspace = page
    .getByRole("region", { name: /^(Settings|Einstellungen)$/ })
    .and(page.locator(".settings-workspace"));
  const navigation = workspace.getByRole("navigation", {
    name: /^(Settings navigation|Einstellungsnavigation)$/,
  });
  await expect(workspace).toBeVisible();
  if (!(await navigation.isVisible()))
    await workspace
      .getByRole("button", { name: /(choose settings page|Einstellungsseite wählen)$/i })
      .click();
  await expect(navigation).toBeVisible();
  return navigation;
}

/** Use the desktop sidebar or the small-screen title menu. */
export async function chooseSettingsPage(page: Page, label: string, group?: string) {
  const navigation = await openSettingsNavigation(page);
  const section = group
    ? navigation
        .locator("section")
        .filter({ has: page.getByRole("heading", { name: group, exact: true }) })
    : navigation;
  await section.getByRole("button", { name: label, exact: true }).click();
}
