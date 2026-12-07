import { expect, type Page } from "@playwright/test";
import { createDatabase } from "#db/client";
import { computeOpenSSHFingerprint, parseOpenSSHPublicKey } from "#domain/workspace/ssh";
import { CommandError } from "../../apps/kabiro/src/command-error";
import type { KabiroServices } from "../../apps/kabiro/src/server-functions/context";
import { test } from "../fixtures/browser-test";
import { openProjectMenu } from "../fixtures/project-menu";
import {
  browserBootstrap,
  browserFunction,
  compiledKabiroEndpoint,
  kabiroFunctionMatcher,
  mockKabiroFunctions,
} from "../fixtures/server-functions";
import { chooseSettingsPage } from "../fixtures/settings-navigation";
import { deleteKabiroProject, signIn } from "../support/kabiro-fixture";

test.use({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
test.setTimeout(120_000);

type ClipboardProbeWindow = Window & { __copiedTexts?: string[] };

let database: ReturnType<typeof createDatabase> | undefined;
let userID = "";
const createdProjects: string[] = [];
const createdFingerprints: string[] = [];

async function addProject(name: string, slug: string) {
  if (!database) throw new Error("Database not initialized");
  const id = crypto.randomUUID();
  createdProjects.push(id);
  await database.client`
    INSERT INTO kabiro.project(
      id, slug, name, repository_url, default_branch, actor_template_path, created_by, desktop_background_key
    ) VALUES (
      ${id}, ${`${slug}-${id.slice(0, 8)}`}, ${name},
      'https://example.invalid/workspace-ssh.git', 'main', '.kabiro/actor-template.json',
      ${userID}, 'seaport-at-sunrise'
    )
  `;
  return id;
}

async function generateEd25519PublicKey(comment: string) {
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

async function interceptFunctions(
  page: Page,
  functionNames: readonly string[],
  services: Partial<KabiroServices>,
) {
  const matchers = await Promise.all(functionNames.map((name) => kabiroFunctionMatcher(name)));
  let cachedOrigin = "";
  let cachedEndpoint: ((request: Request) => Promise<Response>) | undefined;
  await page.route("**/_server/**", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (!matchers.some((match) => match(url))) return route.fallback();
    if (!cachedEndpoint || cachedOrigin !== url.origin) {
      cachedOrigin = url.origin;
      cachedEndpoint = await compiledKabiroEndpoint({
        origin: url.origin,
        services: services as KabiroServices,
        session: async () => ({
          user: { id: "owned-browser-fixture" },
          session: { id: "owned-browser-session" },
        }),
        maintenance: async () => false,
        requireFresh: async () => {},
      });
    }
    const headers = new Headers(req.headers());
    headers.delete("x-single-flight");
    const body = req.postDataBuffer();
    const response = await cachedEndpoint(
      new Request(url, {
        method: req.method(),
        headers,
        body: body ? new Uint8Array(body).buffer : null,
      }),
    );
    await route.fulfill({
      status: response.status,
      headers: Object.fromEntries(response.headers),
      body: Buffer.from(await response.arrayBuffer()),
    });
  });
}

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
  await signIn(page);
  userID = (await browserBootstrap(page)).session.user.id;
  database = createDatabase(1);
});

test.afterEach(async ({ page }) => {
  await page.close();
  try {
    if (database && userID) {
      for (const fingerprint of createdFingerprints.splice(0)) {
        await database.client`
          DELETE FROM kabiro.operation
          WHERE kind = 'user.ssh_key'
            AND scope_type = 'user'
            AND scope_id = ${userID}
            AND payload->>'fingerprint' = ${fingerprint}
        `;
      }
    }
    for (const projectID of createdProjects.splice(0)) {
      await deleteKabiroProject(projectID, database);
    }
  } finally {
    await database?.client.end();
    database = undefined;
  }
});

test("Security settings manage real Ed25519 SSH keys against PostgreSQL with validation and cleanup", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));

  await mockKabiroFunctions(page, {
    workspaces: {
      ensurePersonalSource: async () => {
        throw new CommandError("unavailable", "Compute is outside this UI fixture.");
      },
      ensureEditor: async () => {
        throw new CommandError("unavailable", "Compute is outside this UI fixture.");
      },
    },
  });

  await addProject("SSH Keys Proof", "ssh-keys");
  const { publicKey, fingerprint } = await generateEd25519PublicKey("macbook@kabiro.test");
  createdFingerprints.push(fingerprint);

  // Reject unsupported SSH key cleanly through the real addSSHKey server function.
  const invalidResult = await browserFunction(page, "addSSHKey", [
    {
      title: "Broken Key",
      publicKey: "ssh-dss AAAAB3NzaC1kc3MAAACBinvalid broken@kabiro.test",
    },
  ]);
  expect(invalidResult.ok).toBe(false);
  if (!invalidResult.ok) {
    expect(invalidResult.status).toBe(400);
    expect(invalidResult.message).toContain("Unsupported SSH key type");
  }

  // Persist a real Ed25519 key in PostgreSQL and reject duplicate registration.
  const addedResult = await browserFunction(page, "addSSHKey", [
    { title: "MacBook Pro SSH", publicKey },
  ]);
  expect(addedResult.ok).toBe(true);
  if (addedResult.ok) {
    expect(addedResult.value).toMatchObject({
      title: "MacBook Pro SSH",
      keyType: "ssh-ed25519",
      fingerprint,
    });
  }

  const duplicateResult = await browserFunction(page, "addSSHKey", [
    { title: "Duplicate Laptop", publicKey },
  ]);
  expect(duplicateResult.ok).toBe(false);
  if (!duplicateResult.ok) {
    expect(duplicateResult.status).toBe(409);
    expect(duplicateResult.message).toMatch(/already added/i);
  }

  const listedBefore = await browserFunction(page, "listSSHKeys", []);
  expect(listedBefore.ok).toBe(true);
  if (listedBefore.ok) {
    expect(listedBefore.value.some((item) => item.fingerprint === fingerprint)).toBe(true);
  }

  await page.locator(".dock-avatar-trigger").click();
  await page
    .locator("#profile-popover")
    .getByRole("button", { name: /Settings/ })
    .click();
  await chooseSettingsPage(page, "Profile & security", "Account");

  const securitySection = page.getByRole("region", { name: "Profile & security" });
  await expect(
    securitySection.getByRole("heading", { name: "SSH keys", exact: true }),
  ).toBeVisible();

  // Verify inline add-key form opens and cancels without modal dialogs.
  await securitySection.getByRole("button", { name: "Add SSH key", exact: true }).click();
  await expect(securitySection.getByLabel("Label (optional)")).toBeVisible();
  await expect(securitySection.getByLabel("Public key")).toBeVisible();
  await expect(page.locator('[role="dialog"]')).toHaveCount(0);
  await securitySection.getByRole("button", { name: "Cancel", exact: true }).click();

  // Verify persisted key renders title, key type badge, and SHA-256 fingerprint, then remove via UI.
  await expect(securitySection.getByText("MacBook Pro SSH", { exact: true })).toBeVisible();
  await expect(securitySection.getByText("ssh-ed25519", { exact: true }).first()).toBeVisible();
  await expect(securitySection.locator("code").filter({ hasText: fingerprint })).toBeVisible();

  const keyRowContainer = securitySection
    .locator(".flex.flex-wrap.items-center.justify-between")
    .filter({ hasText: fingerprint });
  await keyRowContainer.getByRole("button", { name: "Remove", exact: true }).click();
  await expect(securitySection.locator("code").filter({ hasText: fingerprint })).toHaveCount(0);

  const listedAfter = await browserFunction(page, "listSSHKeys", []);
  expect(listedAfter.ok).toBe(true);
  if (listedAfter.ok) {
    expect(listedAfter.value.some((item) => item.fingerprint === fingerprint)).toBe(false);
  }
  expect(errors).toEqual([]);
});

test("Local Agent Connect dialog renders MCP URL, generated prompt, and SSH command with working copy controls", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));

  await mockKabiroFunctions(page, {
    workspaces: {
      ensurePersonalSource: async () => {
        throw new CommandError("unavailable", "Compute is outside this UI fixture.");
      },
      ensureEditor: async () => {
        throw new CommandError("unavailable", "Compute is outside this UI fixture.");
      },
    },
  });

  await interceptFunctions(page, ["getSSHGatewayInfo"], {
    sshGateway: {
      publicConfig: () => ({ enabled: true, host: "ssh.kabiro.test", port: 2222 }),
    } as unknown as NonNullable<KabiroServices["sshGateway"]>,
  });

  const projectID = await addProject("Local Connect Project", "local-connect");
  const slugPrefix = `local-connect-${projectID.slice(0, 8)}`;

  await openProjectMenu(page);
  await page
    .getByRole("region", { name: "Projects", exact: true })
    .getByRole("button")
    .filter({ hasText: slugPrefix })
    .click();
  await expect(page.getByRole("region", { name: "Ticket board" })).toBeVisible();

  await page.keyboard.press("Control+k");
  const paletteInput = page.getByRole("combobox", { name: "Jump to a ticket, space, or action" });
  await expect(paletteInput).toBeVisible();
  await paletteInput.fill("Connect local coding agent");
  await page.getByRole("option", { name: /Connect local coding agent \(MCP\)/ }).click();

  const dialog = page.getByRole("dialog", { name: "Connect local agent" });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText(`project ${projectID}`);
  await expect(dialog).toContainText("listTickets");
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
  expect(errors).toEqual([]);
});
