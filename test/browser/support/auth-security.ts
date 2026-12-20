import { expect, type Page } from "@playwright/test";
import { desktopBackgroundKeys } from "#domain/interface";
import { computeOpenSSHFingerprint, parseOpenSSHPublicKey } from "#domain/workspace";
import { chooseSettingsPage } from "../../fixtures/browser-test";
import { signIn } from "../../fixtures/kabiro-fixture";
import { mockKabiroFunctions } from "../../fixtures/server-functions";
import { luminance, rgb } from "../../fixtures/visual-contrast";
import { unavailableWorkspaceMocks } from "./browser-seed";

export type PasswordChangeInput = {
  currentPassword: string;
  newPassword: string;
  confirmPassword: string;
};

export async function generateEd25519PublicKey(comment: string) {
  const keyType = "ssh-ed25519";
  const typeBytes = new TextEncoder().encode(keyType);
  const keyBytes = crypto.getRandomValues(new Uint8Array(32));
  const wire = new Uint8Array(4 + typeBytes.length + 4 + keyBytes.length);
  const view = new DataView(wire.buffer);
  view.setUint32(0, typeBytes.length, false);
  wire.set(typeBytes, 4);
  view.setUint32(4 + typeBytes.length, keyBytes.length, false);
  wire.set(keyBytes, 8 + typeBytes.length);
  const publicKey = `${keyType} ${Buffer.from(wire).toString("base64")} ${comment}`;
  const parsed = parseOpenSSHPublicKey(publicKey);
  const fingerprint = await computeOpenSSHFingerprint(parsed.wireBytes);
  return { publicKey, fingerprint };
}

export async function assertSignedOutContrastFloor(page: Page, width: number) {
  const background = desktopBackgroundKeys[0];
  const contrast = await page.locator(".signin").evaluate((el, key) => {
    el.setAttribute("data-background", key);
    const opacity = Number.parseFloat(
      getComputedStyle(el).getPropertyValue("--auth-brand-scrim-opacity"),
    );
    const probe = document.createElement("span");
    probe.style.color = "var(--color-paper)";
    el.appendChild(probe);
    const paper = getComputedStyle(probe).color;
    probe.remove();
    const brand = el.querySelector(".signin-brand");
    const form = el.querySelector(".signin-form");
    if (!brand || !form) throw new Error("Sign-in brand or form is absent");
    return {
      opacity,
      paper,
      art: getComputedStyle(el, "::before").backgroundImage,
      brandRight: brand.getBoundingClientRect().right,
      brandColors: [...brand.querySelectorAll("p")].map((t) => getComputedStyle(t).color),
      formBg: getComputedStyle(form).backgroundColor,
      formColors: [...form.querySelectorAll(".signin-copy, .managed-access, label")].map(
        (t) => getComputedStyle(t).color,
      ),
    };
  }, background);
  expect(contrast.opacity).toBeGreaterThanOrEqual(0.78);
  expect(contrast.art).toContain(`${background}.webp`);
  if (width > 760) expect(contrast.brandRight).toBeLessThanOrEqual(width * 0.65);
  const darkestBg = rgb(contrast.paper).channels.map((ch) => ch * contrast.opacity);
  for (const color of contrast.brandColors) {
    const ratio = (luminance(darkestBg) + 0.05) / (luminance(rgb(color).channels) + 0.05);
    expect(ratio).toBeGreaterThanOrEqual(4.5);
  }
  const formBg = rgb(contrast.formBg);
  const formFloor = luminance(formBg.channels.map((ch) => ch * formBg.alpha));
  for (const color of contrast.formColors) {
    expect((formFloor + 0.05) / (luminance(rgb(color).channels) + 0.05)).toBeGreaterThanOrEqual(
      4.5,
    );
  }
}

export async function openPasswordSettings(
  page: Page,
  options: { available?: boolean; change?: (input: PasswordChangeInput) => Promise<void> } = {},
) {
  const calls: PasswordChangeInput[] = [];
  const logs: string[] = [];
  page.on("console", (message) => logs.push(message.text()));
  await signIn(page);
  await mockKabiroFunctions(page, {
    workspaces: unavailableWorkspaceMocks("Password fixture owns no runtime"),
    access: {
      policy: async () => ({ companySignIn: false, sessionDays: 7 }),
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

export async function fillPasswordForm(
  region: ReturnType<Page["getByRole"]>,
  values: Partial<PasswordChangeInput>,
) {
  const fields = [
    ["Current password", values.currentPassword],
    ["New password", values.newPassword],
    ["Confirm new password", values.confirmPassword],
  ] as const;
  for (const [label, value] of fields)
    if (value !== undefined) await region.getByLabel(label, { exact: true }).fill(value);
}
