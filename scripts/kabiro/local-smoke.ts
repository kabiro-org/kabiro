import { resolve } from "node:path";
import { chromium, type Page } from "@playwright/test";

const kubeconfig = process.env["KUBECONFIG"] ?? resolve(".kabiro/local-cluster.kubeconfig");
const namespace = process.env["KABIRO_LOCAL_NAMESPACE"] ?? "kabiro-local";
const release = process.env["KABIRO_LOCAL_DEPLOYMENT"] ?? "kabiro";
const runChaos = !process.argv.includes("--no-chaos");
const kenv = { ...process.env, KUBECONFIG: kubeconfig };

async function runCmd(command: string[], allowFailure = false) {
  const proc = Bun.spawn(command, {
    env: kenv,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0 && !allowFailure) {
    throw new Error(`Command failed (${code}): ${command.join(" ")}\n${stderr.trim()}`);
  }
  return { ok: code === 0, stdout: stdout.trim(), stderr: stderr.trim() };
}

async function resolveBaseURL(): Promise<string> {
  if (process.env["KABIRO_URL"] || process.env["KABIRO_LOCAL_URL"]) {
    return (process.env["KABIRO_URL"] ?? process.env["KABIRO_LOCAL_URL"] ?? "").replace(/\/$/, "");
  }
  const fromCfg = await runCmd(
    [
      "kubectl",
      "-n",
      namespace,
      "get",
      "configmap",
      `${release}-config`,
      "-o",
      "jsonpath={.data.KABIRO_BASE_URL}",
    ],
    true,
  );
  return (fromCfg.ok && fromCfg.stdout ? fromCfg.stdout : "https://kabiro.localhost").replace(
    /\/$/,
    "",
  );
}

async function resolveCredentials(): Promise<{ email: string; password: string }> {
  const email =
    process.env["KABIRO_ADMIN_EMAIL"] ??
    (
      await runCmd(
        [
          "kubectl",
          "-n",
          namespace,
          "get",
          "configmap",
          `${release}-config`,
          "-o",
          "jsonpath={.data.KABIRO_ADMIN_EMAIL}",
        ],
        true,
      )
    ).stdout ??
    "admin@kabiro.localhost";
  let password = process.env["KABIRO_ADMIN_PASSWORD"] ?? "";
  if (!password) {
    const encoded = (
      await runCmd([
        "kubectl",
        "-n",
        namespace,
        "get",
        "secret",
        `${release}-credentials`,
        "-o",
        "jsonpath={.data.admin-password}",
      ])
    ).stdout;
    password = Buffer.from(encoded, "base64").toString("utf8");
  }
  return { email: email || "admin@kabiro.localhost", password };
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
  console.log(`  ✓ Starter project created in ${((performance.now() - start) / 1000).toFixed(1)}s`);
}

async function waitForIDEReady(
  page: Page,
  timeoutMs = 90_000,
): Promise<{
  workspaceID: string;
  elapsedSec: string;
}> {
  const start = performance.now();
  await page.locator("button").filter({ hasText: /^IDE$/ }).first().click();
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const iframe = page.locator('iframe[title*="IDE"], iframe[data-workspace-id]').first();
    if ((await iframe.count()) > 0) {
      const workspaceID = await iframe.getAttribute("data-workspace-id");
      const overlayVisible = await page
        .locator(".runtime-frame-state")
        .isVisible()
        .catch(() => false);
      if (workspaceID && !overlayVisible) {
        return { workspaceID, elapsedSec: ((performance.now() - start) / 1000).toFixed(1) };
      }
    }
    await page.waitForTimeout(500);
  }
  const status = await page
    .locator('.runtime-workspace [role="status"]')
    .allInnerTexts()
    .catch(() => []);
  throw new Error(
    `IDE did not become ready within ${timeoutMs}ms (status=${JSON.stringify(status)})`,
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
        const text = await response.text();
        return { status: response.status, ok: response.ok, text };
      },
      { url: `${baseURL}/api/workspaces/${workspaceID}/source/${op}`, body: payload },
    );
    if (result.ok || result.status !== 503 || attempt === 2) return result;
    await page.waitForTimeout(1_000);
  }
  return { status: 503, ok: false, text: "Source unavailable" };
}

async function verifySourceRoundTrip(page: Page, baseURL: string, workspaceID: string) {
  const t0 = performance.now();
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
  return ((performance.now() - t0) / 1000).toFixed(1);
}

async function verifyLivePreview(page: Page, timeoutMs = 90_000): Promise<string> {
  const start = performance.now();
  await page
    .locator("button")
    .filter({ hasText: /^Preview$/ })
    .first()
    .click();
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const frameLocator = page.locator(".workspace-window-preview iframe").first();
    if ((await frameLocator.count()) > 0) {
      const src = (await frameLocator.getAttribute("src")) ?? "";
      const frame = await frameLocator.elementHandle().then((h) => h?.contentFrame() ?? null);
      if (frame && src) {
        const bodyText = await frame
          .evaluate(() => document.body?.textContent?.trim() ?? "")
          .catch(() => "");
        if (bodyText.length > 0 && !/502 Bad Gateway|503 Service Unavailable/i.test(bodyText)) {
          return `${((performance.now() - start) / 1000).toFixed(1)}s (${new URL(frame.url()).host})`;
        }
      }
    }
    await page.waitForTimeout(800);
  }
  throw new Error(`Live Preview iframe did not render within ${timeoutMs}ms`);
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
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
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
      return ((performance.now() - start) / 1000).toFixed(1);
    }
    await page.waitForTimeout(500);
  }
  throw new Error(`Personal Coding panel did not become ready within ${timeoutMs}ms`);
}

async function runClusterChaos(page: Page, baseURL: string, workspaceID: string) {
  console.log("\n[Stage 4a] Chaos: killing Kabiro server pod while Workspace Actor is running…");
  const tKabiro = performance.now();
  await runCmd([
    "kubectl",
    "-n",
    namespace,
    "delete",
    "pod",
    "-l",
    `app.kubernetes.io/instance=${release},app.kubernetes.io/component=kabiro`,
    "--wait=true",
    "--timeout=60s",
  ]);
  await runCmd([
    "kubectl",
    "-n",
    namespace,
    "rollout",
    "status",
    `deployment/${release}`,
    "--timeout=180s",
  ]);
  // Give the Actor's connector a few seconds to reconnect to the new Kabiro pod's RuntimeHub.
  let reconnected = false;
  for (let i = 0; i < 30; i++) {
    const list = await sourcePost(page, baseURL, workspaceID, "list", { path: "" }).catch(() => ({
      ok: false,
      status: 0,
      text: "",
    }));
    if (list.ok && list.text.includes("package.json")) {
      reconnected = true;
      break;
    }
    await page.waitForTimeout(1_000);
  }
  if (!reconnected) {
    throw new Error("Workspace Actor did not reconnect to Kabiro after server pod restart");
  }
  const codingAfter = await verifyPersonalCodingReady(page);
  console.log(
    `  ✓ Kabiro pod restarted & Actor reconnected in ${((performance.now() - tKabiro) / 1000).toFixed(1)}s (Personal Coding ready in ${codingAfter}s)`,
  );

  console.log(
    "\n[Stage 4b] Chaos: killing Developer IDE pod (editor-1) and verifying auto-recovery…",
  );
  const tEditor = performance.now();
  const editorNsOut = (
    await runCmd([
      "kubectl",
      "-n",
      namespace,
      "exec",
      `${release}-postgres-0`,
      "--",
      "psql",
      "-U",
      "kabiro",
      "-d",
      "kabiro",
      "-tAc",
      "SELECT 'kabiro-editor-' || replace(developer_ide->>'resourceId', '-', '') FROM kabiro.account_access WHERE developer_ide->>'resourceId' IS NOT NULL ORDER BY COALESCE((developer_ide->>'updatedAt')::timestamptz, updated_at) DESC LIMIT 1;",
    ])
  ).stdout;
  if (!editorNsOut?.startsWith("kabiro-editor-")) {
    throw new Error(`Could not resolve active editor namespace (got: ${editorNsOut})`);
  }
  await runCmd([
    "kubectl",
    "-n",
    editorNsOut,
    "delete",
    "pod",
    "--all",
    "--wait=true",
    "--timeout=60s",
  ]);
  await page.reload({ waitUntil: "networkidle" });
  const ideAfter = await waitForIDEReady(page, 120_000);
  console.log(
    `  ✓ Developer IDE pod auto-recovered & mounted workspace ${ideAfter.workspaceID} in ${((performance.now() - tEditor) / 1000).toFixed(1)}s`,
  );

  console.log("\n[Stage 4c] Checking concurrent active Substrate Actors in Postgres…");
  const attempts = (
    await runCmd([
      "kubectl",
      "-n",
      namespace,
      "exec",
      `${release}-postgres-0`,
      "--",
      "psql",
      "-U",
      "kabiro",
      "-d",
      "kabiro",
      "-tAc",
      "SELECT id || ' | ' || COALESCE(isolated_kind::text, 'personal') || ' | ' || state || ' | gen=' || generation FROM kabiro.runtime_attempt WHERE deleted_at IS NULL ORDER BY updated_at DESC;",
    ])
  ).stdout;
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
  console.log(`  ✓ IDE mounted workspace ${ide.workspaceID} in ${ide.elapsedSec}s`);
  console.log(`  ✓ Real gVisor Source list/write/read/delete round-trip succeeded in ${ioSec}s`);

  console.log("\n[Stage 2] Live App Preview (*.runtime wildcard TLS + RuntimeHub HTTP streaming)…");
  const previewDetail = await verifyLivePreview(page);
  console.log(`  ✓ Live Preview rendered cleanly in ${previewDetail}`);

  console.log("\n[Stage 3] Personal Coding panel readiness (Hub -> SSE bridge, main branch)…");
  const codingSec = await verifyPersonalCodingReady(page);
  console.log(`  ✓ Personal Coding ready with branch 'main' in ${codingSec}s`);

  if (runChaos) {
    await runClusterChaos(page, baseURL, ide.workspaceID);
  }

  if (pageErrors.length > 0) {
    throw new Error(`Browser page errors detected: ${pageErrors.join("; ")}`);
  }
  console.log(
    `\n[smoke:live] ALL STAGES PASSED in ${((performance.now() - totalStart) / 1000).toFixed(1)}s (0 page errors)`,
  );
} finally {
  await browser.close();
}
