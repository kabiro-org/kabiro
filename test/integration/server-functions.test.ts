import { expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { expect as browserExpect, chromium } from "@playwright/test";
import { kabiroBuildDirectory } from "../../apps/kabiro/src/platform/server/build-directory";
import { chooseSettingsPage } from "../fixtures/browser-test";
import { kabiroProcess } from "../fixtures/kabiro-process";
import {
  decodeKabiroResponse as decodeResponse,
  kabiroFunctionMatches,
  kabiroFunctionRequest,
} from "../fixtures/server-functions";
import { fixtureValue } from "../fixtures/value";

test("production Server Functions use real sessions, durable exact saves and no HTTP usage routes", async () => {
  const owned = await kabiroProcess();
  const database = owned.connect();
  const browser = await chromium
    .launch({
      headless: true,
      ...(process.env["PLAYWRIGHT_CHROMIUM_EXECUTABLE"]
        ? { executablePath: process.env["PLAYWRIGHT_CHROMIUM_EXECUTABLE"] }
        : {}),
    })
    .catch(async (cause) => {
      await database.client.end();
      await owned.dispose();
      throw cause;
    });
  const context = await browser.newContext({ viewport: { width: 1440, height: 960 } });
  const page = await context.newPage();
  const errors: string[] = [];
  const assets: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith("/assets/") && path.endsWith(".js")) assets.push(path);
  });
  try {
    const process = await owned.start();
    const cookie = await owned.signIn();
    await context.addCookies(
      cookie.split("; ").map((value) => {
        const split = value.indexOf("=");
        return { name: value.slice(0, split), value: value.slice(split + 1), url: owned.base };
      }),
    );
    await page.goto(owned.base);
    expect(assets.some((path) => path.includes("/document-engine-"))).toBe(false);
    await page.locator(".dock-avatar-trigger").click();
    await page
      .locator("#profile-popover")
      .getByRole("button", { name: /Settings/ })
      .click();
    await chooseSettingsPage(page, "Usage & limits", "AI & Agents");
    const usage = page.getByRole("region", { name: "Usage & limits", exact: true });
    await usage.getByRole("button", { name: "Custom", exact: true }).first().click();
    await browserExpect(usage.getByLabel("Monthly Coding allowance")).toHaveValue("");
    await usage.getByLabel("Monthly Coding allowance").fill("7");
    const saveRequest = page.waitForRequest(
      async (request) => await kabiroFunctionMatches(request.url(), "saveUsage"),
    );
    await usage.getByRole("button", { name: "Save changes", exact: true }).first().click();
    const save = await saveRequest;
    await browserExpect(usage.getByText("Saved. Existing work is retained.")).toBeVisible();
    const originalHeaders = await save.allHeaders();
    const headers = {
      "content-type": fixtureValue(
        save.headers()["content-type"],
        'save.headers()["content-type"]',
      ),
      "x-server-function-format": fixtureValue(
        originalHeaders["x-server-function-format"],
        'originalHeaders["x-server-function-format"]',
      ),
      origin: owned.base,
      cookie,
    };
    const repeat = () =>
      fetch(save.url(), {
        method: "POST",
        headers,
        body: fixtureValue(save.postData(), "save.postData()"),
      });
    // Re-sending the stale expectedVersion conflicts without another version increment.
    const replay = await repeat();
    expect(replay.status).toBe(200);
    expect(await decodeResponse(replay)).toMatchObject({ ok: false, status: 409 });
    const invalid = await fetch(
      await kabiroFunctionRequest(
        owned.base,
        "getEnvironment",
        ["not-a-project-id", "development"],
        { origin: owned.base, cookie },
      ),
    );
    expect(await decodeResponse(invalid)).toMatchObject({ ok: false, status: 400 });
    const oldDeployment = await fetch(`${owned.base}/_server/data/removed-old-deployment`, {
      method: "POST",
      headers: { origin: owned.base, cookie },
    });
    expect(oldDeployment.status).toBe(404);
    expect(oldDeployment.headers.get("x-server-function-unknown")).toBe("true");
    const [saved] = await database.client<Array<{ version: number; amount: number }>>`
      SELECT (payload->>'version')::int AS version,(payload->'policy'->>'codingUSD')::int AS amount
      FROM kabiro.installation_setting WHERE key='execution_policy'`;
    expect(saved).toEqual({ version: 1, amount: 7 });
    expect(
      (
        await fetch(save.url(), {
          method: "POST",
          headers: { ...headers, origin: "https://foreign.invalid" },
          body: fixtureValue(save.postData(), "save.postData()"),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(save.url(), {
          method: "POST",
          headers: { origin: owned.base },
          body: fixtureValue(save.postData(), "save.postData()"),
        })
      ).status,
    ).toBe(401);
    expect((await fetch(`${owned.base}/api/admin/usage`, { headers: { cookie } })).status).toBe(
      404,
    );
    const directory = ".kabiro/test-results/server-functions";
    await mkdir(directory, { recursive: true });
    await page.screenshot({ path: `${directory}/usage-desktop.png`, fullPage: true });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.screenshot({ path: `${directory}/usage-narrow.png`, fullPage: true });
    // Host-created CommandError must survive the compiled-handler boundary.
    await database.client`UPDATE auth.session SET authenticated_at=now()-interval '1 day'`;
    await usage.getByLabel("Monthly Coding allowance").fill("8");
    await usage.getByRole("button", { name: "Save changes", exact: true }).first().click();
    await browserExpect(usage.getByRole("alert")).toContainText("Sign in again");
    expect(
      (
        await database.client`SELECT (payload->>'version')::int AS version FROM kabiro.installation_setting WHERE key='execution_policy'`
      )[0]?.["version"],
    ).toBe(1);
    await database.client`UPDATE auth.session SET authenticated_at=now()`;
    await owned.kill(process);
    await owned.start();
    expect(await decodeResponse(await repeat())).toMatchObject({ ok: false, status: 409 });
    const [afterRestart] = await database.client<Array<{ version: number; amount: number }>>`
      SELECT (payload->>'version')::int AS version,(payload->'policy'->>'codingUSD')::int AS amount
      FROM kabiro.installation_setting WHERE key='execution_policy'`;
    expect(afterRestart).toEqual({ version: 1, amount: 7 });
    expect(errors).toEqual([]);
    expect(assets.some((path) => path.includes("/document-engine-"))).toBe(false);
    const clientDirectory = resolve(kabiroBuildDirectory(), "client");
    for await (const path of new Bun.Glob("assets/*.js").scan(clientDirectory)) {
      const source = await Bun.file(resolve(clientDirectory, path)).text();
      expect(source.includes("Missing authenticated Kabiro request context")).toBe(false);
      expect(source.includes("SELECT id,kubernetes_namespace AS namespace")).toBe(false);
    }
    expect((await database.client`SELECT id FROM kabiro.runtime_attempt`).length).toBe(0);
    expect((await database.client`SELECT id FROM kabiro.development_workspace`).length).toBe(0);
    expect((await database.client`SELECT id FROM kabiro.agent_turn`).length).toBe(0);
    await writeFile(
      `${directory}/production-proof.json`,
      JSON.stringify(
        {
          at: new Date().toISOString(),
          initialAndSettingsJS: assets,
          editorEngineLoaded: assets.some((path) => path.includes("/document-engine-")),
          realSession: true,
          staleSaveConflicted: true,
          restartRetainedIntent: true,
          foreignOriginDenied: true,
          anonymousDenied: true,
          staleAuthenticationDenied: true,
          legacyUsageEndpointRemoved: true,
          browserErrors: errors,
        },
        null,
        2,
      ),
    );
    await context.close();
  } finally {
    await browser.close();
    await database.client.end();
    await owned.dispose();
  }
}, 300_000);
