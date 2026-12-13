import { mkdir } from "node:fs/promises";
import { expect, type Page } from "@playwright/test";
import { desktopBackgroundKeys } from "#domain/interface";
import { developerIDEPath } from "../../apps/kabiro/src/coding/workspace/developer-ide-edge";
import { developerIDEOrigin } from "../../apps/kabiro/src/coding/workspace/developer-ide-origin";
import { CommandError } from "../../apps/kabiro/src/shared/command-error";
import { chooseSettingsPage, test } from "../fixtures/browser-test";
import { mockKabiroFunctions } from "../fixtures/server-functions";
import { signIn } from "../support/kabiro-fixture";
import { luminance, rgb } from "../support/visual-contrast";

// --- Editor cookie isolation ---

test("local installations with the same editor owner and epoch cannot overwrite each other's cookies", async ({
  context,
}) => {
  const userID = "01994a7d-0000-7000-8000-000000000001";
  const epoch = 1;
  const first = new URL(developerIDEOrigin("http://127.0.0.1:3000", userID, epoch));
  const second = new URL(developerIDEOrigin("http://127.0.0.1:3100", userID, epoch));
  const path = developerIDEPath(userID, epoch);
  for (const name of ["kabiro_editor_access", "theia-connection-token"]) {
    for (const [host, tag] of [
      [first, "first"],
      [second, "second"],
    ] as const) {
      await context.addCookies([
        {
          name,
          value: `${name}-${tag}`,
          domain: host.hostname,
          path,
          httpOnly: true,
          sameSite: "Lax",
        },
      ]);
    }
    const firstCookies = await context.cookies(new URL(path, first).href);
    const secondCookies = await context.cookies(new URL(path, second).href);
    expect(firstCookies.find((cookie) => cookie.name === name)?.value).toBe(`${name}-first`);
    expect(secondCookies.find((cookie) => cookie.name === name)?.value).toBe(`${name}-second`);
  }
  expect(first.hostname).not.toBe(second.hostname);
});

// --- Signed-out auth surface contrast & lazy bundle coherence ---

for (const width of [1440, 900, 390]) {
  test(`signed-out supporting text has a contrast floor at ${width}px`, async ({ page }) => {
    const scripts: string[] = [];
    page.on("request", (request) => {
      if (request.resourceType() === "script") scripts.push(request.url());
    });
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/");
    await expect(page.getByRole("heading", { name: "Sign in", exact: true })).toBeVisible();
    await expect(page.locator(".signin-copy")).toHaveText("Open your Kabiro workspace.", {
      timeout: 2_000,
    });
    await expect(page.locator(".managed-access")).toHaveText(
      "Use the account provided by your Kabiro administrator.",
    );
    await page.waitForLoadState("networkidle");
    expect(
      scripts.filter((url) =>
        /\/(?:document-engine|document-highlighting|kabiro)-[^/]+\.js/.test(url),
      ),
    ).toEqual([]);

    for (const background of desktopBackgroundKeys) {
      // Presentation-only variants in a signed-out fixture; no persisted user preference changes.
      await page.locator(".signin").evaluate((element, key) => {
        element.setAttribute("data-background", key);
      }, background);
      await page.locator(".signin").evaluate(async (element) => {
        const art = getComputedStyle(element).getPropertyValue("--desktop-art");
        const path = art.match(/url\(["']?([^"')]+)["']?\)/)?.[1];
        if (!path) throw new Error("Selected artwork is absent");
        const image = new Image();
        image.src = path;
        await image.decode();
      });
      const contrast = await page.locator(".signin").evaluate((element) => {
        const style = getComputedStyle(element);
        const opacity = Number.parseFloat(style.getPropertyValue("--auth-brand-scrim-opacity"));
        const paper = style.getPropertyValue("--color-paper").trim();
        const veil = getComputedStyle(element, "::after").backgroundImage;
        const brand = element.querySelector(".signin-brand");
        if (!brand) throw new Error("Sign-in brand is absent");
        return {
          opacity,
          paper,
          veil,
          art: getComputedStyle(element, "::before").backgroundImage,
          brandRight: brand.getBoundingClientRect().right,
          colors: [...brand.querySelectorAll("p")].map((text) => getComputedStyle(text).color),
        };
      });
      expect(contrast.opacity).toBeGreaterThanOrEqual(0.78);
      expect(contrast.art).toContain(`${background}.jpg`);
      expect(contrast.veil).toContain("0.78");
      if (width > 760) expect(contrast.brandRight).toBeLessThanOrEqual(width * 0.65);
      const paper = contrast.paper.match(/^#([\da-f]{2})([\da-f]{2})([\da-f]{2})$/i);
      if (!paper) throw new Error("Expected the opaque Kabiro paper token");
      // Even a black artwork pixel must stay readable beneath the brand's minimum veil.
      const darkestBackground = paper
        .slice(1)
        .map((hex) => Number.parseInt(hex, 16) * contrast.opacity);
      for (const color of contrast.colors) {
        const channels = color.match(/^rgb\((\d+), (\d+), (\d+)\)$/);
        if (!channels) throw new Error(`Expected opaque supporting text, received ${color}`);
        const ratio =
          (luminance(darkestBackground) + 0.05) / (luminance(channels.slice(1).map(Number)) + 0.05);
        expect(ratio).toBeGreaterThanOrEqual(4.5);
      }
      const form = await page.locator(".signin-form").evaluate((element) => ({
        background: getComputedStyle(element).backgroundColor,
        colors: [...element.querySelectorAll(".signin-copy, .managed-access, label")].map(
          (text) => getComputedStyle(text).color,
        ),
      }));
      const formBackground = rgb(form.background);
      const formFloor = luminance(
        formBackground.channels.map((channel) => channel * formBackground.alpha),
      );
      for (const color of form.colors) {
        const ratio = (formFloor + 0.05) / (luminance(rgb(color).channels) + 0.05);
        expect(ratio).toBeGreaterThanOrEqual(4.5);
      }
      await mkdir(".kabiro/test-results/auth-coherence", { recursive: true });
      await page.screenshot({
        path: `.kabiro/test-results/auth-coherence/sign-in-${background}-${width}.png`,
        fullPage: true,
      });
    }
  });
}

// --- Password change flows & freshness gating ---

const evidence = ".kabiro/test-results/password-change";
const current = "current-fixture-secret-1";
const next = "new-fixture-secret-1234";
const typo = "typo-fixture-secret-9999";
const secrets = [current, next, typo];
test.beforeAll(async () => {
  await mkdir(evidence, { recursive: true });
});

type Change = { currentPassword: string; newPassword: string; confirmPassword: string };

async function openPasswordSettings(
  page: Page,
  options: { available?: boolean; fresh?: boolean; change?: (input: Change) => Promise<void> } = {},
) {
  const calls: Change[] = [];
  const logs: string[] = [];
  page.on("console", (message) => logs.push(message.text()));
  await signIn(page);
  await mockKabiroFunctions(page, {
    workspaces: {
      ensurePersonalSource: async () => {
        throw new CommandError("unavailable", "Password fixture owns no runtime");
      },
    },
    access: {
      authentication: async () => ({
        fresh: options.fresh ?? true,
        companySignIn: false,
        email: "person@fixture.test",
      }),
      policy: async () => ({ companySignIn: false, emergencyOnly: false, sessionDays: 7 }),
      passwordChange: async () => ({ available: options.available ?? true }),
      changePassword: async (_actor, _session, input) => {
        calls.push(input);
        await options.change?.(input);
      },
    },
  });
  await page.goto("/settings");
  await chooseSettingsPage(page, "Profile & security", "Account");
  return { calls, logs, region: page.getByRole("region", { name: "Change password" }) };
}

async function fillPasswordForm(region: ReturnType<Page["getByRole"]>, values: Partial<Change>) {
  if (values.currentPassword !== undefined)
    await region.getByLabel("Current password", { exact: true }).fill(values.currentPassword);
  if (values.newPassword !== undefined)
    await region.getByLabel("New password", { exact: true }).fill(values.newPassword);
  if (values.confirmPassword !== undefined)
    await region.getByLabel("Confirm new password", { exact: true }).fill(values.confirmPassword);
}

for (const width of [1440, 390]) {
  test(`password change explains each refusal, then succeeds by keyboard at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 1000 });
    const { calls, logs, region } = await openPasswordSettings(page, {
      change: async (input) => {
        if (input.currentPassword !== current)
          throw new CommandError("invalid", "The current password is incorrect.");
      },
    });
    await expect(region.getByRole("heading", { name: "Change password" })).toBeVisible();
    await region.getByRole("button", { name: "Change password", exact: true }).click();
    const dialog = region.getByRole("form", { name: "Change password" });
    for (const field of ["Current password", "New password", "Confirm new password"])
      await expect(dialog.getByLabel(field, { exact: true })).toHaveAttribute("type", "password");
    const submit = dialog.getByRole("button", { name: "Change password", exact: true });

    // Policy refusals are explicit and never reach the server.
    for (const [values, expectedAlert] of [
      [
        { currentPassword: current, newPassword: "short", confirmPassword: "short" },
        /at least 12 characters/,
      ],
      [
        { newPassword: next, confirmPassword: typo },
        "The new password and its confirmation differ.",
      ],
      [
        { currentPassword: next, newPassword: next, confirmPassword: next },
        /differs from the current/,
      ],
      [
        { currentPassword: "", newPassword: next, confirmPassword: next },
        "Enter your current password.",
      ],
    ] as const) {
      await fillPasswordForm(dialog, values);
      await submit.click();
      await expect(dialog.getByRole("alert")).toHaveText(expectedAlert);
    }
    expect(calls).toHaveLength(0);

    // The server's refusal of a wrong current password is shown as written.
    await fillPasswordForm(dialog, {
      currentPassword: "wrong-fixture-secret-0",
      newPassword: next,
      confirmPassword: next,
    });
    await submit.click();
    await expect(dialog.getByRole("alert")).toHaveText("The current password is incorrect.");
    expect(calls).toHaveLength(1);
    await page.screenshot({ path: `${evidence}/refused-${width}.png`, fullPage: true });

    // Keyboard only: Tab through the fields and press Enter in the last one.
    await dialog.getByLabel("Current password", { exact: true }).fill(current);
    await dialog.getByLabel("New password", { exact: true }).focus();
    await expect(dialog.getByLabel("New password", { exact: true })).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(dialog.getByLabel("Confirm new password", { exact: true })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(region.getByRole("status")).toContainText(
      "Password changed. Other browser sessions were signed out.",
    );
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual({
      currentPassword: current,
      newPassword: next,
      confirmPassword: next,
    });
    await expect(dialog).toHaveCount(0);
    await page.screenshot({ path: `${evidence}/changed-${width}.png`, fullPage: true });
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth - innerWidth),
    ).toBeLessThanOrEqual(1);

    // No password reaches the document text, attributes or console.
    const html = await page.content();
    const text = (await page.locator("body").textContent()) ?? "";
    for (const secret of [...secrets, "wrong-fixture-secret-0"]) {
      expect(html).not.toContain(secret);
      expect(text).not.toContain(secret);
      expect(logs.join("\n")).not.toContain(secret);
    }
  });
}

test.describe("touch password change", () => {
  test.use({ viewport: { width: 390, height: 1000 }, isMobile: true, hasTouch: true });
  test("is operable by touch and keeps 44px targets", async ({ page }) => {
    const { calls, region } = await openPasswordSettings(page);
    const opener = region.getByRole("button", { name: "Change password", exact: true });
    expect((await opener.boundingBox())?.height).toBeGreaterThanOrEqual(44);
    await opener.tap();
    const dialog = region.getByRole("form", { name: "Change password" });
    await fillPasswordForm(dialog, {
      currentPassword: current,
      newPassword: next,
      confirmPassword: next,
    });
    const submit = dialog.getByRole("button", { name: "Change password", exact: true });
    await expect
      .poll(async () => (await submit.boundingBox())?.height ?? 0)
      .toBeGreaterThanOrEqual(44);
    await submit.tap();
    await expect(region.getByRole("status")).toContainText("Password changed.");
    expect(calls).toHaveLength(1);
  });
});

test("accounts without a Kabiro password are not offered a change", async ({ page }) => {
  await openPasswordSettings(page, { available: false });
  await expect(page.getByRole("heading", { name: "Sessions" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Change password" })).toHaveCount(0);
  await expect(page.getByLabel("Current password")).toHaveCount(0);
});

test("a stale sign-in disables the change with its reason and never writes", async ({ page }) => {
  const { calls, region } = await openPasswordSettings(page, { fresh: false });
  const submit = region.getByRole("button", { name: "Change password", exact: true });
  await expect(submit).toBeDisabled();
  await expect(
    region.getByText("Confirm your identity above before changing your password."),
  ).toBeVisible();
  await expect(submit).toHaveAccessibleDescription(/Confirm your identity above/);
  expect(calls).toHaveLength(0);
});
