import { expect, type Page } from "@playwright/test";
import { createDatabase } from "#db/client";
import { desktopBackgroundKeys } from "#domain/interface";
import { computeOpenSSHFingerprint, parseOpenSSHPublicKey } from "#domain/workspace";
import { chooseSettingsPage } from "../../fixtures/browser-test";
import { signInCookie } from "../../fixtures/integration-helpers";
import { callRpc, unwrapRpc } from "../../fixtures/rpc";
import { signInAs } from "./browser-seed";

function luminance(channels: readonly number[]) {
  return channels.reduce((sum, channel, index) => {
    const value = channel / 255;
    const linear = value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    return sum + linear * ([0.2126, 0.7152, 0.0722][index] ?? 0);
  }, 0);
}

function rgb(color: string) {
  const match = color.match(/^rgba?\((\d+), (\d+), (\d+)(?:, ([\d.]+))?\)$/);
  if (!match) throw new Error(`Expected an RGB color, received ${color}`);
  return { channels: match.slice(1, 4).map(Number), alpha: Number(match[4] ?? 1) };
}

type PasswordChangeInput = {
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
  options: { password: string; available?: boolean },
) {
  const baseURL = process.env["KABIRO_BROWSER_BASE_URL"] ?? "http://127.0.0.1:3000";
  const adminEmail = process.env["KABIRO_ADMIN_EMAIL"] ?? "admin@kabiro.local";
  const adminPassword = process.env["KABIRO_ADMIN_PASSWORD"] ?? "kabiro-local-password";
  const email = `password-e2e-${crypto.randomUUID().slice(0, 8)}@kabiro.local`;

  const adminCookie = await signInCookie(baseURL, adminEmail, adminPassword);
  const created = await unwrapRpc(
    callRpc(
      baseURL,
      "createAccount",
      { name: "Password Change User", email, password: options.password },
      { cookie: adminCookie },
    ),
  );
  const database = createDatabase(1);
  const calls: PasswordChangeInput[] = [];
  const logs: string[] = [];

  try {
    await signInAs(page, { email, password: options.password, waitFor: "desktop" });
    if (options.available === false) {
      await database.client`
        DELETE FROM auth."account"
        WHERE user_id = ${created.id} AND provider_id = 'credential'
      `;
    }
    page.on("console", (message) => logs.push(message.text()));
    page.on("request", (request) => {
      if (new URL(request.url()).pathname === "/_rpc/changeOwnPassword") {
        calls.push(request.postDataJSON() as PasswordChangeInput);
      }
    });
    await page.goto("/settings");
    await chooseSettingsPage(page, "Profile & security", "Account");
  } catch (cause) {
    await database.client`DELETE FROM auth."session" WHERE user_id = ${created.id}`.catch(() => {});
    await database.client`DELETE FROM auth."account" WHERE user_id = ${created.id}`.catch(() => {});
    await database.client`DELETE FROM auth."user" WHERE id = ${created.id}`.catch(() => {});
    await database.client.end().catch(() => {});
    throw cause;
  }

  return {
    baseURL,
    email,
    calls,
    logs,
    region: page.getByRole("region", { name: "Change password" }),
    async dispose() {
      try {
        await database.client`DELETE FROM auth."session" WHERE user_id = ${created.id}`;
        await database.client`DELETE FROM auth."account" WHERE user_id = ${created.id}`;
        await database.client`DELETE FROM auth."user" WHERE id = ${created.id}`;
      } finally {
        await database.client.end();
      }
    },
  };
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
