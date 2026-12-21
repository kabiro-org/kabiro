import { expect } from "@playwright/test";
import { developerIDEPath } from "../../apps/kabiro/src/coding/workspace/developer-ide-edge";
import type { KabiroServices } from "../../apps/kabiro/src/platform/rpc/server";
import { developerIDEOrigin } from "../../apps/kabiro/src/shared/runtime-origins";
import { chooseSettingsPage, test } from "../fixtures/browser-test";
import { signInCookie } from "../fixtures/integration-helpers";
import { signIn } from "../fixtures/kabiro-fixture";
import { browserRpc, mockKabiroRpc } from "../fixtures/rpc";
import {
  assertSignedOutContrastFloor,
  fillPasswordForm,
  generateEd25519PublicKey,
  openPasswordSettings,
} from "./support/auth-security";
import {
  createBrowserSession,
  expectNoHorizontalOverflow,
  openSettingsFromDock,
  selectProjectFromMenu,
} from "./support/browser-seed";

const currentPassword = "current-fixture-secret-1";
const nextPassword = "new-fixture-secret-1234";
const typoPassword = "typo-fixture-secret-9999";

type ClipboardProbeWindow = Window & { __copiedTexts?: string[] };

test("local installations with the same editor owner and epoch cannot overwrite each other's cookies", async ({
  context,
}) => {
  const userID = "01994a7d-0000-7000-8000-000000000001";
  const first = new URL(developerIDEOrigin("http://127.0.0.1:3000", userID, 1));
  const second = new URL(developerIDEOrigin("http://127.0.0.1:3100", userID, 1));
  const path = developerIDEPath(userID, 1);
  const name = "kabiro_editor_access";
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
  const cookieVal = async (host: URL) =>
    (await context.cookies(new URL(path, host).href)).find((c) => c.name === name)?.value;
  expect(await cookieVal(first)).toBe(`${name}-first`);
  expect(await cookieVal(second)).toBe(`${name}-second`);
  expect(first.hostname).not.toBe(second.hostname);
});

for (const width of [1440, 390]) {
  test(`signed-out supporting text has a contrast floor at ${width}px`, async ({ page }) => {
    const scripts: string[] = [];
    page.on("request", (req) => {
      if (req.resourceType() === "script") scripts.push(req.url());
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
    await assertSignedOutContrastFloor(page, width);
  });
}

test("sign-in failure stays visible inside a compact viewport", async ({ page }) => {
  await page.context().clearCookies();
  await page.setViewportSize({ width: 390, height: 520 });
  await page.goto("/");
  await page.getByLabel("Email", { exact: true }).fill("nobody@kabiro.local");
  await page.getByLabel("Password", { exact: true }).fill("not-the-right-password-1234");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("alert")).toBeInViewport();
  await signIn(page);
  await expect(page.getByRole("region", { name: "Ticket board" })).toBeVisible();
});

for (const width of [1440, 390]) {
  test(`password change explains each refusal, then succeeds by keyboard at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 1000 });
    const pw = await openPasswordSettings(page, { password: currentPassword });
    try {
      const { baseURL, calls, email, logs, region } = pw;
      await expect(region.getByRole("heading", { name: "Change password" })).toBeVisible();
      await region.getByRole("button", { name: "Change password", exact: true }).click();
      const dialog = region.getByRole("form", { name: "Change password" });
      for (const field of ["Current password", "New password", "Confirm new password"])
        await expect(dialog.getByLabel(field, { exact: true })).toHaveAttribute("type", "password");
      const submit = dialog.getByRole("button", { name: "Change password", exact: true });

      for (const [values, expectedAlert] of [
        [
          { currentPassword, newPassword: "short", confirmPassword: "short" },
          /at least 12 characters/,
        ],
        [
          { newPassword: nextPassword, confirmPassword: typoPassword },
          "The new password and its confirmation differ.",
        ],
        [
          {
            currentPassword: nextPassword,
            newPassword: nextPassword,
            confirmPassword: nextPassword,
          },
          /differs from the current/,
        ],
        [
          { currentPassword: "", newPassword: nextPassword, confirmPassword: nextPassword },
          "Enter your current password.",
        ],
      ] as const) {
        await fillPasswordForm(dialog, values);
        await submit.click();
        await expect(dialog.getByRole("alert")).toHaveText(expectedAlert);
      }
      expect(calls).toHaveLength(0);

      await fillPasswordForm(dialog, {
        currentPassword: "wrong-fixture-secret-0",
        newPassword: nextPassword,
        confirmPassword: nextPassword,
      });
      await submit.click();
      await expect(dialog.getByRole("alert")).toHaveText("The current password is incorrect.");
      expect(calls).toHaveLength(1);

      await dialog.getByLabel("Current password", { exact: true }).fill(currentPassword);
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
        currentPassword,
        newPassword: nextPassword,
        confirmPassword: nextPassword,
      });
      await expect(dialog).toHaveCount(0);
      await expectNoHorizontalOverflow(page);

      // Verify the password hash was genuinely updated in PostgreSQL.
      expect(await signInCookie(baseURL, email, nextPassword)).toContain("=");
      await expect(signInCookie(baseURL, email, currentPassword)).rejects.toThrow(/401|failed/);

      const html = await page.content();
      const text = (await page.locator("body").textContent()) ?? "";
      const joinedLogs = logs.join("\n");
      for (const secret of [
        currentPassword,
        nextPassword,
        typoPassword,
        "wrong-fixture-secret-0",
      ]) {
        expect(html).not.toContain(secret);
        expect(text).not.toContain(secret);
        expect(joinedLogs).not.toContain(secret);
      }
    } finally {
      await pw.dispose();
    }
  });
}

test.describe("touch password change", () => {
  test.use({ viewport: { width: 390, height: 1000 }, isMobile: true, hasTouch: true });
  test("is operable by touch and keeps 44px targets", async ({ page }) => {
    const pw = await openPasswordSettings(page, { password: currentPassword });
    try {
      const { calls, region } = pw;
      const opener = region.getByRole("button", { name: "Change password", exact: true });
      expect((await opener.boundingBox())?.height).toBeGreaterThanOrEqual(44);
      await opener.tap();
      const dialog = region.getByRole("form", { name: "Change password" });
      await fillPasswordForm(dialog, {
        currentPassword,
        newPassword: nextPassword,
        confirmPassword: nextPassword,
      });
      const submit = dialog.getByRole("button", { name: "Change password", exact: true });
      await expect
        .poll(async () => (await submit.boundingBox())?.height ?? 0)
        .toBeGreaterThanOrEqual(44);
      await submit.tap();
      await expect(region.getByRole("status")).toContainText("Password changed.");
      expect(calls).toHaveLength(1);
    } finally {
      await pw.dispose();
    }
  });
});

test("accounts without a Kabiro password are not offered a change", async ({ page }) => {
  const pw = await openPasswordSettings(page, { password: currentPassword, available: false });
  try {
    await expect(page.getByRole("heading", { name: "Sessions" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Change password" })).toHaveCount(0);
    await expect(page.getByLabel("Current password")).toHaveCount(0);
  } finally {
    await pw.dispose();
  }
});

test.describe("SSH keys, PAT MCP auth, and Local Agent Connect", () => {
  test.use({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
  test.setTimeout(120_000);

  let session: Awaited<ReturnType<typeof createBrowserSession>>;
  const createdFingerprints: string[] = [];

  test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => {
      const probe = window as ClipboardProbeWindow;
      probe.__copiedTexts = [];
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          writeText: async (text: string) => {
            probe.__copiedTexts?.push(text);
          },
        },
      });
    });
    session = await createBrowserSession(page, {
      projectDefaults: { repositoryUrl: "https://example.invalid/workspace-ssh.git" },
    });
  });

  test.afterEach(async ({ page }) => {
    try {
      if (session) {
        for (const fingerprint of createdFingerprints.splice(0)) {
          await session.database.client`
            DELETE FROM kabiro.user_ssh_key
            WHERE user_id = ${session.userID} AND fingerprint = ${fingerprint}
          `;
        }
        await session.database.client`
          DELETE FROM auth.personal_access_token
          WHERE user_id = ${session.userID} AND name = 'Local Claude Code'
        `;
      }
    } finally {
      await session?.dispose(page);
    }
  });

  test("Security settings manage Ed25519 SSH keys and PATs authenticating live /api/mcp", async ({
    page,
  }) => {
    await session.addProject({ name: "SSH Keys Proof", slugPrefix: "ssh-keys" });
    const { publicKey, fingerprint } = await generateEd25519PublicKey("macbook@kabiro.test");
    createdFingerprints.push(fingerprint);

    const invalidResult = await browserRpc(page, "addSSHKey", {
      title: "Broken Key",
      publicKey: "ssh-dss AAAAB3NzaC1kc3MAAACBinvalid broken@kabiro.test",
    });
    expect(invalidResult.ok).toBe(false);
    if (!invalidResult.ok) {
      expect(invalidResult.status).toBe(400);
      expect(invalidResult.message).toContain("Unsupported SSH key type");
    }

    const addedResult = await browserRpc(page, "addSSHKey", {
      title: "MacBook Pro SSH",
      publicKey,
    });
    expect(addedResult.ok).toBe(true);
    if (addedResult.ok) {
      expect(addedResult.value).toMatchObject({
        title: "MacBook Pro SSH",
        keyType: "ssh-ed25519",
        fingerprint,
      });
    }

    const duplicateResult = await browserRpc(page, "addSSHKey", {
      title: "Duplicate Laptop",
      publicKey,
    });
    expect(duplicateResult.ok).toBe(false);
    if (!duplicateResult.ok) {
      expect(duplicateResult.status).toBe(409);
      expect(duplicateResult.message).toMatch(/already added/i);
    }

    await openSettingsFromDock(page);
    await chooseSettingsPage(page, "Profile & security", "Account");
    const securitySection = page.getByRole("region", { name: "Profile & security" });
    await expect(
      securitySection.getByRole("heading", { name: "SSH keys", exact: true }),
    ).toBeVisible();

    await securitySection.getByRole("button", { name: "Add SSH key", exact: true }).click();
    await expect(securitySection.getByLabel("Label (optional)")).toBeVisible();
    await expect(securitySection.getByLabel("Public key")).toBeVisible();
    await expect(page.locator('[role="dialog"]')).toHaveCount(0);
    await securitySection.getByRole("button", { name: "Cancel", exact: true }).click();

    await expect(securitySection.getByText("MacBook Pro SSH", { exact: true })).toBeVisible();
    await expect(securitySection.locator("code").filter({ hasText: fingerprint })).toBeVisible();
    const keyRow = securitySection
      .locator(".flex.flex-wrap.items-center.justify-between")
      .filter({ hasText: fingerprint });
    await keyRow.getByRole("button", { name: "Remove", exact: true }).click();
    await expect(securitySection.locator("code").filter({ hasText: fingerprint })).toHaveCount(0);

    // Mint a real PAT, prove live /api/mcp accepts it, then revoke and prove immediate 401.
    await expect(
      securitySection.getByRole("heading", { name: "Personal access tokens", exact: true }),
    ).toBeVisible();
    await securitySection.getByRole("button", { name: "Create token", exact: true }).click();
    await securitySection.getByLabel("Token label").fill("Local Claude Code");
    await securitySection.getByRole("button", { name: "Create token", exact: true }).click();
    const patCode = securitySection
      .locator("code")
      .filter({ hasText: /^kabiro_pat_[a-f0-9]{48}$/ });
    await expect(patCode).toBeVisible();
    const mintedToken = (await patCode.textContent())?.trim() ?? "";
    expect(mintedToken).toMatch(/^kabiro_pat_[a-f0-9]{48}$/);

    const unauthMcp = await page.request.post("/api/mcp", {
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      data: { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
    });
    expect(unauthMcp.status()).toBe(401);

    const authMcp = await page.request.post("/api/mcp", {
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${mintedToken}`,
      },
      data: {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "e2e-test", version: "1.0.0" },
        },
      },
    });
    expect(authMcp.status()).toBe(200);
    expect(await authMcp.text()).toContain("kabiro");

    await securitySection.getByRole("button", { name: "Done", exact: true }).click();
    await expect(patCode).toHaveCount(0);
    const patRow = securitySection.locator("li").filter({ hasText: "Local Claude Code" });
    await expect(patRow).toBeVisible();
    await patRow.getByRole("button", { name: "Remove", exact: true }).click();
    await expect(patRow).toHaveCount(0);

    const revokedMcp = await page.request.post("/api/mcp", {
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${mintedToken}`,
      },
      data: { jsonrpc: "2.0", id: 2, method: "initialize", params: {} },
    });
    expect(revokedMcp.status()).toBe(401);
  });

  test("Local Agent Connect dialog renders MCP URL, generated prompt, and SSH command with copy controls", async ({
    page,
  }) => {
    await mockKabiroRpc(page, {
      sshGateway: {
        publicConfig: () => ({ enabled: true, host: "ssh.kabiro.test", port: 2222 }),
      } as unknown as NonNullable<KabiroServices["sshGateway"]>,
    });

    const { projectId: projectID, projectSlug } = await session.addProject({
      name: "Local Connect Project",
      slugPrefix: "local-connect",
    });
    await selectProjectFromMenu(page, projectSlug);
    await expect(page.getByRole("region", { name: "Ticket board" })).toBeVisible();

    await page.keyboard.press("Control+k");
    const paletteInput = page.getByRole("combobox", { name: "Jump to a ticket, space, or action" });
    await expect(paletteInput).toBeVisible();
    await paletteInput.fill("Connect local coding agent");
    await page.getByRole("option", { name: /Connect local coding agent \(MCP\)/ }).click();

    const dialog = page.getByRole("dialog", { name: "Connect local agent" });
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText(`project ${projectID}`);
    await expect(dialog).toContainText('projects({ action: "overview" })');
    await expect(dialog).toContainText("/api/mcp");
    await expect(dialog).toContainText(/ssh -p 2222 ws-[0-9a-f-]+@ssh\.kabiro\.test/);

    await dialog.getByRole("button", { name: "Copy prompt", exact: true }).click();
    await expect(dialog.getByRole("button", { name: "Copied", exact: true })).toBeVisible();
    await dialog.getByRole("button", { name: "Copy URL", exact: true }).click();
    await dialog.getByRole("button", { name: "Copy SSH", exact: true }).click();

    const copied = await page.evaluate(() => (window as ClipboardProbeWindow).__copiedTexts ?? []);
    expect(copied).toHaveLength(3);
    expect(copied[0]).toContain(`project ${projectID}`);
    expect(copied[1]).toMatch(/\/api\/mcp$/);
    expect(copied[2]).toMatch(/^ssh -p 2222 ws-[0-9a-f-]+@ssh\.kabiro\.test$/);

    await dialog.getByRole("button", { name: "Close", exact: true }).click();
    await expect(dialog).toHaveCount(0);
  });
});
