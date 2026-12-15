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
const btn = (page: Page, re: RegExp) => page.locator("button").filter({ hasText: re }).first();

async function signInDesktop(page: Page, baseURL: string, email: string, password: string) {
  await page.goto(`${baseURL}/`, { waitUntil: "networkidle" });
  const emailInput = page.locator('input[type="email"], input[name="email"]').first();
  if (await emailInput.isVisible({ timeout: 3_000 }).catch(() => false)) {
    await emailInput.fill(email);
    await page.locator('input[type="password"]').first().fill(password);
    await page.locator('button[type="submit"]').first().click();
    await btn(page, /^(IDE|Home)$/).waitFor({ state: "visible", timeout: 15_000 });
  }
  await page.keyboard.press("Escape");
  await page.waitForTimeout(300);
}

async function ensureStarterProject(page: Page) {
  if (
    !(await btn(page, /^Choose project$/)
      .isVisible({ timeout: 2_000 })
      .catch(() => false))
  )
    return;
  console.log("[Stage 0] Fresh cluster detected — creating Starter project…");
  const start = performance.now();
  await btn(page, /^Choose project$/).click();
  await btn(page, /Create project/i).click();
  const dialog = page.locator('[role="dialog"]').first();
  await dialog.waitFor({ state: "visible", timeout: 5_000 });
  await dialog.locator("input").first().fill("Kabiro Demo");
  await dialog
    .locator("button")
    .filter({ hasText: /^Create project$/ })
    .click();
  await page.waitForFunction(
    () => {
      const b = Array.from(document.querySelectorAll("button")).find(
        (c) => c.textContent?.trim() === "IDE",
      );
      return Boolean(b && !b.disabled);
    },
    { timeout: 60_000 },
  );
  await page.keyboard.press("Escape");
  await page.waitForTimeout(400);
  console.log(`  ✓ Starter project created in ${elapsedSeconds(start)}`);
}

async function waitForIDEReady(page: Page, timeoutMs = 90_000) {
  const start = performance.now();
  await btn(page, /^IDE$/).click();
  return pollUntil(
    async () => {
      const iframe = page.locator('iframe[title*="IDE"], iframe[data-workspace-id]').first();
      if ((await iframe.count()) === 0) return null;
      const workspaceID = await iframe.getAttribute("data-workspace-id");
      const overlay = await page
        .locator(".runtime-frame-state")
        .isVisible()
        .catch(() => false);
      return workspaceID && !overlay ? { workspaceID, elapsed: elapsedSeconds(start) } : null;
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
  body: Record<string, unknown>,
) {
  for (let i = 0; i < 3; i++) {
    const res = await page.evaluate(
      async ({ url, payload }) => {
        const r = await fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          credentials: "include",
          body: JSON.stringify(payload),
        });
        return { status: r.status, ok: r.ok, text: await r.text() };
      },
      { url: `${baseURL}/api/workspaces/${workspaceID}/source/${op}`, payload: body },
    );
    if (res.ok || res.status !== 503 || i === 2) return res;
    await page.waitForTimeout(1_000);
  }
  return { status: 503, ok: false, text: "Source unavailable" };
}

async function verifySourceRoundTrip(page: Page, baseURL: string, workspaceID: string) {
  const start = performance.now();
  const list = await sourcePost(page, baseURL, workspaceID, "list", { path: "" });
  if (!list.ok || !list.text.includes("package.json"))
    throw new Error(`Source list failed (${list.status}): ${list.text.slice(0, 240)}`);
  const path = `.kabiro-smoke-${Date.now()}.txt`;
  const expected = `smoke-ok-${crypto.randomUUID()}`;
  const write = await sourcePost(page, baseURL, workspaceID, "write", {
    path,
    content: Buffer.from(expected, "utf8").toString("base64"),
  });
  if (!write.ok)
    throw new Error(`Source write failed (${write.status}): ${write.text.slice(0, 240)}`);
  try {
    const read = await sourcePost(page, baseURL, workspaceID, "read", { path });
    if (!read.ok)
      throw new Error(`Source read failed (${read.status}): ${read.text.slice(0, 240)}`);
    const decoded = Buffer.from(
      (JSON.parse(read.text) as { content?: string }).content ?? "",
      "base64",
    ).toString("utf8");
    if (decoded !== expected)
      throw new Error(`Source read mismatch: expected ${expected}, got ${decoded}`);
  } finally {
    await sourcePost(page, baseURL, workspaceID, "delete", { path });
  }
  return elapsedSeconds(start);
}

async function verifyLivePreview(page: Page, timeoutMs = 90_000) {
  const start = performance.now();
  await btn(page, /^Preview$/).click();
  return pollUntil(
    async () => {
      const iframe = page.locator(".workspace-window-preview iframe").first();
      if ((await iframe.count()) === 0) return null;
      const src = (await iframe.getAttribute("src")) ?? "";
      const frame = await iframe.elementHandle().then((h) => h?.contentFrame() ?? null);
      if (!frame || !src) return null;
      const text = await frame
        .evaluate(() => document.body?.textContent?.trim() ?? "")
        .catch(() => "");
      return text.length > 0 && !/502 Bad Gateway|503 Service Unavailable/i.test(text)
        ? `${elapsedSeconds(start)} (${new URL(frame.url()).host})`
        : null;
    },
    {
      timeoutMs,
      intervalMs: 800,
      onTimeout: () => `Live Preview did not render within ${timeoutMs}ms`,
    },
  );
}

async function verifyPersonalCodingReady(page: Page, timeoutMs = 45_000) {
  const start = performance.now();
  await btn(page, /^System$/).click();
  await page.waitForTimeout(500);
  const toggle = page
    .locator(
      'button[aria-label*="Assistant" i], button[aria-label*="Assistent" i], button[aria-label*="Orchestrator" i]',
    )
    .first();
  if (
    (await toggle.isVisible().catch(() => false)) &&
    (await page.locator(".agent-panel.chat-surface").count()) === 0
  )
    await toggle.click();
  return pollUntil(
    async () => {
      const shell = page.locator(".agent-panel.chat-surface").first();
      if ((await shell.count()) === 0) return null;
      const switchBtn = shell
        .locator("button", { hasText: /Open System|Open IDE|Switch to .* chat|Zum .* wechseln/i })
        .first();
      if (await switchBtn.isVisible().catch(() => false)) {
        await switchBtn.click();
        return null;
      }
      const mainVisible = await shell
        .locator("span")
        .filter({ hasText: /^\s*main\s*$/ })
        .first()
        .isVisible()
        .catch(() => false);
      const text = (await shell.textContent().catch(() => "")) ?? "";
      return mainVisible && !/Waking workspace|Workspace wird gestartet/i.test(text)
        ? elapsedSeconds(start)
        : null;
    },
    {
      timeoutMs,
      intervalMs: 500,
      onTimeout: async () => {
        const count = await page.locator(".agent-panel.chat-surface").count();
        const text = count
          ? ((await page
              .locator(".agent-panel.chat-surface")
              .first()
              .textContent()
              .catch(() => "")) ?? "")
          : "(no .agent-panel.chat-surface)";
        return `Personal Coding panel not ready within ${timeoutMs}ms (shells=${count}): ${text.slice(0, 400)}`;
      },
    },
  );
}

async function restartPod(component: string, deployment: string) {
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
  await kubectlRollout(deployment, { captureStderr: true });
}

async function runClusterChaos(page: Page, baseURL: string, workspaceID: string) {
  console.log("\n[Stage 4a] Chaos: restarting Kabiro pod…");
  const tKabiro = performance.now();
  await restartPod("kabiro", release);
  await pollUntil(
    async () => {
      const list = await sourcePost(page, baseURL, workspaceID, "list", { path: "" }).catch(() => ({
        ok: false,
        text: "",
      }));
      return list.ok && list.text.includes("package.json");
    },
    {
      timeoutMs: 30_000,
      intervalMs: 1_000,
      onTimeout: () => "Workspace Actor did not reconnect after Kabiro restart",
    },
  );
  console.log(
    `  ✓ Kabiro restarted & Actor reconnected in ${elapsedSeconds(tKabiro)} (Coding ready in ${await verifyPersonalCodingReady(page)})`,
  );

  console.log("\n[Stage 4b] Chaos: restarting Developer IDE pod…");
  const tIde = performance.now();
  await restartPod("developer-ide", `${release}-developer-ide`);
  await page.reload({ waitUntil: "networkidle" });
  const ideAfter = await waitForIDEReady(page, 120_000);
  console.log(
    `  ✓ Developer IDE recovered workspace ${ideAfter.workspaceID} in ${elapsedSeconds(tIde)}`,
  );

  const attempts = await kubectlPsql(
    "SELECT id || ' | ' || COALESCE(isolated_kind::text, 'personal') || ' | ' || state || ' | gen=' || generation FROM kabiro.runtime_attempt WHERE deleted_at IS NULL ORDER BY updated_at DESC;",
    { captureStderr: true },
  );
  const readyCount = attempts.split("\n").filter((l) => l.includes("| ready |")).length;
  if (readyCount < 2)
    throw new Error(`Expected >= 2 ready concurrent Sandboxes, found ${readyCount}`);
  console.log(`  ✓ ${readyCount} concurrent Sandboxes verified ready`);
}

const totalStart = performance.now();
const baseURL = (
  process.env["KABIRO_LOCAL_URL"] ||
  (await kubectlConfigMapKey(`${release}-config`, "KABIRO_BASE_URL")) ||
  "https://kabiro.localhost"
).replace(/\/$/, "");
const email =
  process.env["KABIRO_ADMIN_EMAIL"] ||
  (await kubectlConfigMapKey(`${release}-config`, "KABIRO_ADMIN_EMAIL")) ||
  "admin@kabiro.localhost";
const password =
  process.env["KABIRO_ADMIN_PASSWORD"] ||
  (await kubectlSecretKey(`${release}-credentials`, "admin-password"));
console.log(`[smoke:live] Target: ${baseURL} (chaos=${runChaos})`);

const browser = await chromium.launch({ headless: true });
const page = await (
  await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1440, height: 900 } })
).newPage();
const pageErrors: string[] = [];
page.on("pageerror", (e) => {
  console.error("[smoke:live] pageerror:", e.stack ?? e.message);
  pageErrors.push(e.message);
});

try {
  await signInDesktop(page, baseURL, email, password);
  await ensureStarterProject(page);
  const ide = await waitForIDEReady(page);
  console.log(
    `  ✓ [Stage 1] IDE workspace ${ide.workspaceID} (${ide.elapsed}), Source round-trip (${await verifySourceRoundTrip(page, baseURL, ide.workspaceID)})`,
  );
  console.log(`  ✓ [Stage 2] Live Preview (${await verifyLivePreview(page)})`);
  console.log(`  ✓ [Stage 3] Personal Coding (${await verifyPersonalCodingReady(page)})`);
  if (runChaos) await runClusterChaos(page, baseURL, ide.workspaceID);
  if (pageErrors.length) throw new Error(`Browser page errors: ${pageErrors.join("; ")}`);
  console.log(`\n[smoke:live] ALL STAGES PASSED in ${elapsedSeconds(totalStart)} (0 page errors)`);
} finally {
  await browser.close();
}
