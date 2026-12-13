import { chromium, type Page } from "@playwright/test";
import {
  elapsedSeconds,
  kubectl,
  kubectlConfigMapKey,
  kubectlPsql,
  kubectlRollout,
  kubectlSecretKey,
  pollUntil,
  release,
} from "./local-kube";

const runChaos = !process.argv.includes("--no-chaos");

async function resolveBaseURL(): Promise<string> {
  const raw =
    process.env["KABIRO_LOCAL_URL"] ||
    (await kubectlConfigMapKey(`${release}-config`, "KABIRO_BASE_URL")) ||
    "https://kabiro.localhost";
  return raw.replace(/\/$/, "");
}

async function resolveCredentials(): Promise<{ email: string; password: string }> {
  const email =
    process.env["KABIRO_ADMIN_EMAIL"] ||
    (await kubectlConfigMapKey(`${release}-config`, "KABIRO_ADMIN_EMAIL")) ||
    "admin@kabiro.localhost";
  const password =
    process.env["KABIRO_ADMIN_PASSWORD"] ||
    (await kubectlSecretKey(`${release}-credentials`, "admin-password"));
  return { email, password };
}

async function signInDesktop(page: Page, baseURL: string, email: string, password: string) {
  await page.goto(`${baseURL}/`, { waitUntil: "networkidle" });
  const emailInput = page.locator('input[type="email"], input[name="email"]').first();
  if (await emailInput.isVisible({ timeout: 3_000 }).catch(() => false)) {
    await emailInput.fill(email);
    await page.locator('input[type="password"]').first().fill(password);
    await page.locator('button[type="submit"]').first().click();
    await page
      .locator("button")
      .filter({ hasText: /^(IDE|Home)$/ })
      .first()
      .waitFor({ state: "visible", timeout: 15_000 });
  }
  await page.keyboard.press("Escape");
  await page.waitForTimeout(300);
}

async function ensureStarterProject(page: Page) {
  const chooseBtn = page
    .locator("button")
    .filter({ hasText: /^Choose project$/ })
    .first();
  if (!(await chooseBtn.isVisible({ timeout: 2_000 }).catch(() => false))) return;
  console.log("[Stage 0] Fresh Greenfield cluster detected — creating Starter project…");
  const start = performance.now();
  await chooseBtn.click();
  await page
    .locator("button")
    .filter({ hasText: /Create project/i })
    .first()
    .click();
  const dialog = page.locator('[role="dialog"]').first();
  await dialog.waitFor({ state: "visible", timeout: 5_000 });
  await dialog.locator("input").first().fill("Kabiro Demo");
  await dialog
    .locator("button")
    .filter({ hasText: /^Create project$/ })
    .click();
  await page.waitForFunction(
    () => {
      const btn = Array.from(document.querySelectorAll("button")).find(
        (candidate) => candidate.textContent?.trim() === "IDE",
      );
      return Boolean(btn && !btn.disabled);
    },
    { timeout: 60_000 },
  );
  await page.keyboard.press("Escape");
  await page.waitForTimeout(400);
  console.log(`  ✓ Starter project created in ${elapsedSeconds(start)}`);
}

async function waitForIDEReady(
  page: Page,
  timeoutMs = 90_000,
): Promise<{ workspaceID: string; elapsed: string }> {
  const start = performance.now();
  await page.locator("button").filter({ hasText: /^IDE$/ }).first().click();
  return pollUntil(
    async () => {
      const iframe = page.locator('iframe[title*="IDE"], iframe[data-workspace-id]').first();
      if ((await iframe.count()) === 0) return null;
      const workspaceID = await iframe.getAttribute("data-workspace-id");
      const overlayVisible = await page
        .locator(".runtime-frame-state")
        .isVisible()
        .catch(() => false);
      return workspaceID && !overlayVisible
        ? { workspaceID, elapsed: elapsedSeconds(start) }
        : null;
    },
    {
      timeoutMs,
      intervalMs: 500,
      onTimeout: async () => {
        const status = await page
          .locator('.runtime-workspace [role="status"]')
          .allInnerTexts()
          .catch(() => []);
        return `IDE did not become ready within ${timeoutMs}ms (status=${JSON.stringify(status)})`;
      },
    },
  );
}

async function sourcePost(
  page: Page,
  baseURL: string,
  workspaceID: string,
  op: "list" | "read" | "write" | "delete",
  payload: Record<string, unknown>,
) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const result = await page.evaluate(
      async ({ url, body }) => {
        const response = await fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          credentials: "include",
          body: JSON.stringify(body),
        });
        return { status: response.status, ok: response.ok, text: await response.text() };
      },
      { url: `${baseURL}/api/workspaces/${workspaceID}/source/${op}`, body: payload },
    );
    if (result.ok || result.status !== 503 || attempt === 2) return result;
    await page.waitForTimeout(1_000);
  }
  return { status: 503, ok: false, text: "Source unavailable" };
}

async function verifySourceRoundTrip(page: Page, baseURL: string, workspaceID: string) {
  const start = performance.now();
  const list = await sourcePost(page, baseURL, workspaceID, "list", { path: "" });
  if (!list.ok || !list.text.includes("package.json")) {
    throw new Error(`Workspace source list failed (${list.status}): ${list.text.slice(0, 240)}`);
  }
  const markerPath = `.kabiro-smoke-${Date.now()}.txt`;
  const markerText = `smoke-ok-${crypto.randomUUID()}`;
  const writeRes = await sourcePost(page, baseURL, workspaceID, "write", {
    path: markerPath,
    content: Buffer.from(markerText, "utf8").toString("base64"),
  });
  if (!writeRes.ok) {
    throw new Error(
      `Workspace source write failed (${writeRes.status}): ${writeRes.text.slice(0, 240)}`,
    );
  }
  try {
    const readRes = await sourcePost(page, baseURL, workspaceID, "read", { path: markerPath });
    if (!readRes.ok) {
      throw new Error(
        `Workspace source read failed (${readRes.status}): ${readRes.text.slice(0, 240)}`,
      );
    }
    const parsed = JSON.parse(readRes.text) as { content?: string };
    const decoded = Buffer.from(parsed.content ?? "", "base64").toString("utf8");
    if (decoded !== markerText) {
      throw new Error(`Workspace source read mismatch: expected ${markerText}, got ${decoded}`);
    }
  } finally {
    await sourcePost(page, baseURL, workspaceID, "delete", { path: markerPath });
  }
  return elapsedSeconds(start);
}

async function verifyLivePreview(page: Page, timeoutMs = 90_000): Promise<string> {
  const start = performance.now();
  await page
    .locator("button")
    .filter({ hasText: /^Preview$/ })
    .first()
    .click();
  return pollUntil(
    async () => {
      const frameLocator = page.locator(".workspace-window-preview iframe").first();
      if ((await frameLocator.count()) === 0) return null;
      const src = (await frameLocator.getAttribute("src")) ?? "";
      const frame = await frameLocator.elementHandle().then((h) => h?.contentFrame() ?? null);
      if (!frame || !src) return null;
      const bodyText = await frame
        .evaluate(() => document.body?.textContent?.trim() ?? "")
        .catch(() => "");
      if (bodyText.length > 0 && !/502 Bad Gateway|503 Service Unavailable/i.test(bodyText)) {
        return `${elapsedSeconds(start)} (${new URL(frame.url()).host})`;
      }
      return null;
    },
    {
      timeoutMs,
      intervalMs: 800,
      onTimeout: () => `Live Preview iframe did not render within ${timeoutMs}ms`,
    },
  );
}

async function verifyPersonalCodingReady(page: Page, timeoutMs = 45_000): Promise<string> {
  const start = performance.now();
  await page
    .locator("button")
    .filter({ hasText: /^System$/ })
    .first()
    .click();
  await page.waitForTimeout(500);
  const chatToggle = page
    .locator(
      'button[aria-label*="Orchestrator" i], button[aria-label*="Chat" i], button[data-tip*="Orchestrator" i]',
    )
    .first();
  if (
    (await chatToggle.isVisible().catch(() => false)) &&
    (await page.locator(".chat-unified-shell").count()) === 0
  ) {
    await chatToggle.click();
  }
  return pollUntil(
    async () => {
      const shell = page.locator(".chat-unified-shell").first();
      const branchChip = shell
        .locator("span")
        .filter({ hasText: /^\s*main\s*$/ })
        .first();
      const text = (await shell.textContent().catch(() => "")) ?? "";
      if (
        (await branchChip.isVisible().catch(() => false)) &&
        !/Waking workspace|Workspace wird gestartet/i.test(text)
      ) {
        return elapsedSeconds(start);
      }
      return null;
    },
    {
      timeoutMs,
      intervalMs: 500,
      onTimeout: () => `Personal Coding panel did not become ready within ${timeoutMs}ms`,
    },
  );
}

async function restartComponentPod(component: string, deploymentName: string) {
  await kubectl(
    [
      "delete",
      "pod",
      "-l",
      `app.kubernetes.io/instance=${release},app.kubernetes.io/component=${component}`,
      "--wait=true",
      "--timeout=60s",
    ],
    { captureStderr: true },
  );
  await kubectlRollout(deploymentName, { captureStderr: true });
}

async function runClusterChaos(page: Page, baseURL: string, workspaceID: string) {
  console.log("\n[Stage 4a] Chaos: killing Kabiro server pod while Workspace Actor is running…");
  const tKabiro = performance.now();
  await restartComponentPod("kabiro", release);
  // Give the Actor's connector a few seconds to reconnect to the new Kabiro pod's RuntimeHub.
  await pollUntil(
    async () => {
      const list = await sourcePost(page, baseURL, workspaceID, "list", { path: "" }).catch(() => ({
        ok: false,
        status: 0,
        text: "",
      }));
      return list.ok && list.text.includes("package.json");
    },
    {
      timeoutMs: 30_000,
      intervalMs: 1_000,
      onTimeout: () => "Workspace Actor did not reconnect to Kabiro after server pod restart",
    },
  );
  const codingAfter = await verifyPersonalCodingReady(page);
  console.log(
    `  ✓ Kabiro pod restarted & Actor reconnected in ${elapsedSeconds(tKabiro)} (Personal Coding ready in ${codingAfter})`,
  );

  console.log("\n[Stage 4b] Chaos: killing shared Developer IDE pod and verifying auto-recovery…");
  const tEditor = performance.now();
  await restartComponentPod("developer-ide", `${release}-developer-ide`);
  await page.reload({ waitUntil: "networkidle" });
  const ideAfter = await waitForIDEReady(page, 120_000);
  console.log(
    `  ✓ Developer IDE pod auto-recovered & mounted workspace ${ideAfter.workspaceID} in ${elapsedSeconds(tEditor)}`,
  );

  console.log("\n[Stage 4c] Checking concurrent active Substrate Actors in Postgres…");
  const attempts = await kubectlPsql(
    "SELECT id || ' | ' || COALESCE(isolated_kind::text, 'personal') || ' | ' || state || ' | gen=' || generation FROM kabiro.runtime_attempt WHERE deleted_at IS NULL ORDER BY updated_at DESC;",
    { captureStderr: true },
  );
  console.log(
    attempts
      .split("\n")
      .filter(Boolean)
      .map((line) => `  • ${line}`)
      .join("\n"),
  );
  const readyCount = attempts.split("\n").filter((line) => line.includes("| ready |")).length;
  if (readyCount < 2) {
    throw new Error(
      `Expected at least 2 ready concurrent Sandboxes (personal + staging), found ${readyCount}`,
    );
  }
  console.log(`  ✓ ${readyCount} concurrent gVisor Sandboxes verified ready`);
}

const totalStart = performance.now();
const baseURL = await resolveBaseURL();
const { email, password } = await resolveCredentials();
console.log(`[smoke:live] Target: ${baseURL} (chaos=${runChaos})`);

const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({
  ignoreHTTPSErrors: true,
  viewport: { width: 1440, height: 900 },
});
const page = await context.newPage();
const pageErrors: string[] = [];
page.on("pageerror", (error) => pageErrors.push(error.message));

try {
  await signInDesktop(page, baseURL, email, password);
  await ensureStarterProject(page);

  console.log(
    "\n[Stage 1] IDE open & real gVisor Source file read/write round-trip (wakes paused Actor)…",
  );
  const ide = await waitForIDEReady(page);
  const ioSec = await verifySourceRoundTrip(page, baseURL, ide.workspaceID);
  console.log(`  ✓ IDE mounted workspace ${ide.workspaceID} in ${ide.elapsed}`);
  console.log(`  ✓ Real gVisor Source list/write/read/delete round-trip succeeded in ${ioSec}`);

  console.log("\n[Stage 2] Live App Preview (*.runtime wildcard TLS + RuntimeHub HTTP streaming)…");
  const previewDetail = await verifyLivePreview(page);
  console.log(`  ✓ Live Preview rendered cleanly in ${previewDetail}`);

  console.log("\n[Stage 3] Personal Coding panel readiness (Hub -> SSE bridge, main branch)…");
  const codingSec = await verifyPersonalCodingReady(page);
  console.log(`  ✓ Personal Coding ready with branch 'main' in ${codingSec}`);

  if (runChaos) {
    await runClusterChaos(page, baseURL, ide.workspaceID);
  }

  if (pageErrors.length > 0) {
    throw new Error(`Browser page errors detected: ${pageErrors.join("; ")}`);
  }
  console.log(`\n[smoke:live] ALL STAGES PASSED in ${elapsedSeconds(totalStart)} (0 page errors)`);
} finally {
  await browser.close();
}
