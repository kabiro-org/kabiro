import type { Page } from "@playwright/test";

/** Project switcher lives in the floating Top Dock on both desktop and narrow viewports. */
export async function openProjectMenu(page: Page) {
  await page.getByRole("button", { name: /open project menu$/i }).click();
}
