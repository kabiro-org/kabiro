import { expect } from "@playwright/test";
import type { AgentView } from "../../apps/kabiro/src/agents/agent/contracts";
import { CommandError } from "../../apps/kabiro/src/shared/command-error";
import { test } from "../fixtures/browser-test";
import { mockKabiroRpc } from "../fixtures/rpc";
import { createBrowserSession } from "./support/browser-seed";
import {
  expectReturn,
  installIntervalProbe,
  mockReadyStart,
  mountCodingStore,
  msg,
  notifyScope,
  openIdeCodingPanel,
  type ProbeWin,
  readyAttempt,
  sessionItem,
  unavailableCompute,
} from "./support/personal-coding";

test.use({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
test.setTimeout(120_000);

let session: Awaited<ReturnType<typeof createBrowserSession>>;

test.beforeEach(async ({ page }) => {
  await installIntervalProbe(page);
  session = await createBrowserSession(page, {
    projectDefaults: {
      repositoryUrl:
        process.env["KABIRO_BROWSER_FORGE_REPO_URL"] ??
        "https://example.invalid/personal-coding.git",
      desktopBackgroundKey: "seaport-at-sunrise",
    },
  });
});

test.afterEach(async ({ page }) => {
  await session?.dispose(page);
});

test("ADE compute settings show four balanced tiers including extra performance", async ({
  page,
}) => {
  const { projectId } = await session.addProject({
    name: "ADE Compute",
    slugPrefix: "ade-compute",
    membership: { role: "developer", manageProject: true },
  });
  await page.goto(`/projects/${projectId}/settings?scope=project&category=limits`, {
    waitUntil: "domcontentloaded",
  });
  const tiers = page
    .locator("fieldset")
    .filter({ has: page.getByRole("button", { name: /Extra performance/ }) });
  await expect(tiers.getByRole("button")).toHaveCount(4);
  await expect(tiers.getByText("8 vCPU · 24 GiB", { exact: true })).toBeVisible();
  for (const theme of ["light", "dark"] as const) {
    await page.evaluate((value) => {
      localStorage.setItem("kabiro:theme", value);
      document.documentElement.dataset["theme"] = value;
    }, theme);
    for (const width of [1440, 680]) {
      await page.setViewportSize({ width, height: 900 });
      await expect(tiers).toBeVisible();
      await expect(tiers).toHaveScreenshot(`ade-compute-${theme}-${width}.png`, {
        maxDiffPixels: 300,
      });
    }
  }
});

test("Native Solid 2 IDE boots directly in Kabiro, opens and saves real workspace files, searches, updates Git status, and opens a live terminal", async ({
  page,
}) => {
  const { projectId: projectID } = await session.addProject({
    name: "Live Native IDE",
    slugPrefix: "live-ide",
    membership: { role: "developer", manageProject: true },
  });
  // A transient Actor disconnect closes EventSource permanently; retry then uses the live stream.
  let processConnections = 0;
  await page.route("**/api/workspaces/*/runtime/processes/events", async (route) => {
    processConnections += 1;
    if (processConnections === 1)
      await route.fulfill({
        status: 409,
        contentType: "application/json",
        body: '{"error":"Workspace reconnecting"}',
      });
    else await route.continue();
  });

  await page.goto(`/projects/${projectID}`, { waitUntil: "domcontentloaded" });
  const ideBtn = page
    .locator("nav.top-dock-center")
    .getByRole("button", { name: "IDE", exact: true });
  await expect(ideBtn).toBeEnabled();
  await ideBtn.click();

  const idePane = page.getByRole("region", { name: "IDE" });
  await expect(idePane.locator('[data-kabiro-ide="native"]')).toBeVisible();
  // ADE opens Agent-First: Companion visible, File Explorer collapsed by default,
  // auto-opened README.md renders in Markdown Preview without polluting passive chat context.
  const codingPanel = page.locator('[data-companion-mode="coding"]');
  await expect(codingPanel).toBeVisible();
  await expect(idePane.locator('[data-ide-path="README.md"]')).toBeHidden();
  await expect(idePane.getByRole("button", { name: "Source", exact: true })).toBeVisible();
  await expect(idePane.getByText("Live Native IDE workspace repository.").first()).toBeVisible();
  await expect(codingPanel.getByText("README.md", { exact: true })).toHaveCount(0);
  // Collapsing Companion in ADE via Cmd+J shows CompanionCollapsedPill; clicking restores Companion
  await page.keyboard.press("ControlOrMeta+j");
  await expect(codingPanel).toBeHidden();
  const reopenPill = idePane.getByRole("button", { name: /Kabiro Assistant/i });
  await expect(reopenPill).toBeVisible();
  await reopenPill.click();
  await expect(codingPanel).toBeVisible();
  // Toggle Sidebar opens the File Explorer on demand.
  await idePane.getByRole("button", { name: "Toggle Sidebar", exact: true }).click();
  await expect(idePane.locator('[data-ide-path="README.md"]')).toBeVisible();
  await expect(idePane.locator('[data-ide-path="package.json"]')).toBeVisible();
  // Explorer context menu pins a file directly into the Coding Chat composer.
  await idePane.locator('[data-ide-path="package.json"]').click({ button: "right" });
  await page.getByRole("menuitem", { name: "Add to Coding Chat", exact: true }).click();
  await expect(codingPanel.getByText("package.json", { exact: true })).toBeVisible();
  await expect.poll(() => processConnections).toBeGreaterThanOrEqual(2);

  // Verify Outline & tab-bar "Ask AI" clutter are gone and tab bar never vertically scrolls.
  await expect(idePane.getByRole("button", { name: "Outline", exact: true })).toHaveCount(0);
  await expect(idePane.getByRole("button", { name: "Ask AI", exact: true })).toHaveCount(0);
  const tabListOverflowY = await idePane
    .getByRole("tablist", { name: "Open files", exact: true })
    .evaluate((el) => getComputedStyle(el).overflowY);
  expect(tabListOverflowY).toBe("hidden");

  // Explicitly clicking README.md in Explorer enters Monaco source editing and binds passive file context.
  await idePane.locator('[data-ide-path="README.md"]').click();
  await expect(idePane.getByText("Live Native IDE workspace repository.").first()).toBeVisible();
  await expect(codingPanel.getByText("README.md", { exact: true })).toBeVisible();

  // Edit and save README.md via Monaco keyboard input -> persisted to disk via /api/workspaces/:id/source/write.
  const editor = idePane.locator(".monaco-editor .view-lines").first();
  await editor.click();
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await page.keyboard.type("Edited live in Native Solid 2 IDE E2E.");
  await page.keyboard.press("ControlOrMeta+s");
  await expect(idePane.getByText("Edited live in Native Solid 2 IDE E2E.").first()).toBeVisible();

  // Verify Quick Open (⌘P) via WindowHeader center pill finds nested src/app.ts, and # switches to Workspace Symbols.
  await idePane.getByRole("button", { name: "Quick Open", exact: true }).click();
  const quickInput = page.getByLabel("Quick open file", { exact: true });
  await quickInput.fill("#");
  await expect(quickInput).toHaveAttribute("placeholder", "Search symbols across workspace…");
  await quickInput.fill("app.ts");
  await quickInput.press("Enter");
  await expect(idePane.getByText("Hello from Native IDE").first()).toBeVisible();

  // Verify Cmd+L pins a structured file:line context chip instead of dumping raw code into the composer.
  await idePane.locator(".monaco-editor .view-lines").first().click();
  await page.keyboard.press("ControlOrMeta+l");
  await expect(codingPanel.getByText(/^app\.ts:\d+/)).toBeVisible();
  await expect(codingPanel.locator('textarea[name="message"]')).toHaveValue("");
  // Both panes bind the same workspace-owned document, not a second text cache.
  await idePane.getByRole("button", { name: "Quick Open", exact: true }).click();
  await quickInput.fill("app.ts");
  await quickInput.press("ControlOrMeta+Enter");
  await expect(idePane.getByRole("tablist", { name: "Open files", exact: true })).toHaveCount(2);
  await expect(idePane.getByText("Hello from Native IDE")).toHaveCount(2);
  await idePane.getByRole("button", { name: "Close split editor", exact: true }).last().click();
  await expect(idePane.getByRole("tablist", { name: "Open files", exact: true })).toHaveCount(1);
  // Clean file has no Diff toggle; modified README.md does.
  await expect(idePane.getByRole("button", { name: "Compare with HEAD", exact: true })).toHaveCount(
    0,
  );
  await idePane.getByRole("tab", { name: /README\.md/ }).click();
  await expect(
    idePane.getByRole("button", { name: "Compare with HEAD", exact: true }),
  ).toBeVisible();

  // Verify real Git status reflects the saved README.md change in the Source Control sidebar.
  await idePane.getByRole("button", { name: "Source Control", exact: true }).click();
  await expect(idePane.getByRole("button", { name: "README.md", exact: true })).toBeVisible();
  await idePane.getByRole("button", { name: "Stage README.md", exact: true }).click();
  await expect(
    idePane.getByRole("button", { name: "Unstage README.md", exact: true }),
  ).toBeVisible();
  await idePane.getByRole("button", { name: "Unstage README.md", exact: true }).click();
  await expect(idePane.getByRole("button", { name: "Stage README.md", exact: true })).toBeVisible();

  // Workspace search uses the shared abortable read primitive and opens the live document.
  await idePane.getByRole("button", { name: "Search", exact: true }).click();
  await idePane
    .getByRole("textbox", { name: "Search workspace", exact: true })
    .fill("Edited live in Native Solid");
  await expect(idePane.getByText(/1 hits/)).toBeVisible();
  await idePane.getByRole("button", { name: /Edited live in Native Solid 2 IDE E2E/ }).click();
  await expect(idePane.getByRole("tab", { name: /README\.md/ })).toHaveAttribute(
    "aria-selected",
    "true",
  );

  // Verify Terminal opens cleanly via global Ctrl+` shortcut (full width, no side rail)
  // and "Ask Agent about terminal output" forwards terminal output cleanly to the Coding composer.
  await page.keyboard.press("Control+`");
  await expect(idePane.locator('[data-connection-state="connected"]')).toBeVisible();
  await expect(idePane.locator(".xterm").first()).toBeVisible();
  await idePane.locator(".xterm").first().click();
  await page.keyboard.type("echo KABIRO_TERM_AGENT_OK");
  await page.keyboard.press("Enter");
  await expect(idePane.locator(".xterm")).toContainText("KABIRO_TERM_AGENT_OK");
  await idePane
    .getByRole("button", { name: "Ask Agent about terminal output", exact: true })
    .click();
  await expect(codingPanel.locator('textarea[name="message"]')).toHaveValue(/KABIRO_TERM_AGENT_OK/);

  // Observed-channel fixture: Linux discovery is covered by connector tests; the
  // native source, Monaco, Git and terminal still use the live Actor on macOS.
  const workspaceID = await idePane
    .locator('[data-kabiro-ide="native"]')
    .getAttribute("data-workspace-id");
  expect(workspaceID).toBeTruthy();
  let previewPorts = [5174, 5175];
  const previewAttempt = {
    ...readyAttempt(session.userID, projectID, workspaceID as string),
    id: workspaceID as string,
  };
  const stopPreviewFixture = await mockKabiroRpc(page, {
    projectLifecycle: async () => ({
      changes: [],
      attempts: [previewAttempt],
      previews: previewPorts.map((port) => ({
        attemptID: workspaceID as string,
        projectID,
        channel: `app-port-${port}`,
        label: `Port ${port} · Development`,
        state: "ready",
        port,
        process: { state: "running" },
      })),
    }),
  });
  let discoveredPorts = [5174, 5175];
  await page.route(`**/api/workspaces/${workspaceID}/runtime`, async (route) => {
    const response = await route.fetch();
    const context = await response.json();
    await route.fulfill({ response, json: { ...context, adHocPorts: discoveredPorts } });
  });
  await notifyScope(session, projectID, "workspace", workspaceID as string);
  const livePreview = idePane.getByRole("button", { name: "Live preview", exact: true });
  await expect(livePreview).toBeVisible();
  await livePreview.click();
  await expect(page.getByRole("menuitem", { name: "Port 5174", exact: true })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "Port 5175", exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await page
    .locator("nav.top-dock-center")
    .getByRole("button", { name: "Preview", exact: true })
    .click();
  const previewPane = page.getByRole("region", { name: "Preview", exact: true });
  await previewPane.getByRole("combobox", { name: "Preview environment context" }).click();
  await page.getByRole("option", { name: "Port 5174 · Development", exact: true }).click();
  await expect(
    previewPane.getByRole("combobox", { name: "Preview environment context" }),
  ).toContainText("Port 5174 · Development");
  await expect(previewPane.getByRole("link", { name: "Open Preview in new tab" })).toHaveAttribute(
    "href",
    /app-port-5174/,
  );
  await expect(previewPane.locator("iframe")).toHaveAttribute("src", /app-port-5174/);
  // Closing the selected port must not silently select a different environment
  // while leaving the old frame or external link mounted in the ready workspace.
  previewPorts = [5175];
  await notifyScope(session, projectID, "lifecycle", projectID);
  await expect(previewPane.getByText("Port 5174 is closed.", { exact: true })).toBeVisible();
  await expect(previewPane.locator("iframe")).toHaveCount(0);
  await expect(previewPane.getByRole("link", { name: "Open Preview in new tab" })).toHaveCount(0);
  await expect(
    previewPane.getByRole("combobox", { name: "Preview environment context" }),
  ).toHaveText("");
  for (const theme of ["light", "dark"] as const) {
    await page.evaluate((value) => {
      localStorage.setItem("kabiro:theme", value);
      document.documentElement.dataset["theme"] = value;
    }, theme);
    await expect(previewPane).toHaveScreenshot(`closed-preview-port-${theme}.png`, {
      maxDiffPixels: 300,
    });
  }
  await page.evaluate(() => {
    localStorage.setItem("kabiro:theme", "light");
    document.documentElement.dataset["theme"] = "light";
  });
  await previewPane.getByRole("combobox", { name: "Preview environment context" }).click();
  await expect(
    page.getByRole("option", { name: "Port 5174 · Development", exact: true }),
  ).toHaveCount(0);
  await page.getByRole("option", { name: "Port 5175 · Development", exact: true }).click();
  await expect(
    previewPane.getByRole("combobox", { name: "Preview environment context" }),
  ).toContainText("Port 5175 · Development");
  await expect(previewPane.locator("iframe")).toHaveAttribute("src", /app-port-5175/);
  await expect(previewPane.getByRole("link", { name: "Open Preview in new tab" })).toHaveAttribute(
    "href",
    /app-port-5175/,
  );
  previewPorts = [];
  await notifyScope(session, projectID, "lifecycle", projectID);
  await expect(previewPane.getByText("Port 5175 is closed.", { exact: true })).toBeVisible();
  await expect(previewPane.locator("iframe")).toHaveCount(0);
  await expect(previewPane.getByRole("link", { name: "Open Preview in new tab" })).toHaveCount(0);
  await expect(
    previewPane.getByRole("combobox", { name: "Preview environment context" }),
  ).toHaveText("");
  previewPorts = [5174, 5175];
  await notifyScope(session, projectID, "lifecycle", projectID);
  await expect(
    previewPane.getByRole("combobox", { name: "Preview environment context" }),
  ).toContainText("Port 5175 · Development");
  await expect(previewPane.locator("iframe")).toHaveAttribute("src", /app-port-5175/);
  await expect(previewPane.getByRole("link", { name: "Open Preview in new tab" })).toHaveAttribute(
    "href",
    /app-port-5175/,
  );
  await ideBtn.click();

  // Verify Read-Only Companion Repos section in Explorer (@repos/<alias>) opens read-only files cleanly.
  await page.route(`**/api/workspaces/${workspaceID}/source/list`, async (route) => {
    const body = route.request().postDataJSON() as { path?: string } | null;
    if (body?.path === "@repos") {
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify([{ name: "smoke", kind: "directory", size: 0, mtime: 1 }]),
      });
    }
    if (body?.path === "@repos/smoke") {
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify([{ name: "COMPANION.md", kind: "file", size: 24, mtime: 1 }]),
      });
    }
    await route.continue();
  });
  await page.route(`**/api/workspaces/${workspaceID}/source/read`, async (route) => {
    const rawPath = route.request().headers()["x-kabiro-source-path"] ?? "";
    if (decodeURIComponent(rawPath) === "@repos/smoke/COMPANION.md") {
      return route.fulfill({
        status: 200,
        contentType: "application/octet-stream",
        headers: { "x-kabiro-source-version": "v1:companion" },
        body: "Read-only companion doc.",
      });
    }
    await route.continue();
  });
  await idePane.getByRole("button", { name: "Explorer", exact: true }).click();
  await idePane.getByRole("button", { name: "Refresh files", exact: true }).click();
  await expect(idePane.getByText("Companion repos", { exact: true })).toBeVisible();
  await expect(idePane.getByText("Read-only", { exact: true })).toBeVisible();
  await idePane.locator('[data-ide-path="@repos"]').click();
  await idePane.locator('[data-ide-path="@repos/smoke"]').click();
  await idePane.locator('[data-ide-path="@repos/smoke/COMPANION.md"]').click();
  await expect(idePane.getByText("Read-only companion doc.").first()).toBeVisible();

  // Verify Popout ("Open IDE in new tab") link routes to the full-bleed standalone IDE shell.
  const popoutHref = await idePane
    .getByRole("link", { name: "Open IDE in new tab", exact: true })
    .getAttribute("href");
  expect(popoutHref).toMatch(new RegExp(`^/projects/${projectID}/ide\\?workspace=`));
  await page.goto(popoutHref as string, { waitUntil: "domcontentloaded" });
  await expect(page.locator('[data-kabiro-ide="native"]')).toBeVisible();
  await expect(page.getByRole("link", { name: "Back to Kabiro", exact: true })).toBeVisible();
  // Standalone ADE chat panel is keyboard-resizable and opening Live Preview auto-collapses the sidebar.
  const chatResize = page.getByRole("separator", { name: "Resize chat panel", exact: true });
  await expect(chatResize).toBeVisible();
  const chatPane = page.locator("aside.stage-pane-chat");
  const initialChatWidth = await chatPane.evaluate((el) => el.getBoundingClientRect().width);
  await chatResize.focus();
  await page.keyboard.press("ArrowRight");
  await expect
    .poll(() => chatPane.evaluate((el) => el.getBoundingClientRect().width))
    .toBeGreaterThan(initialChatWidth);
  await expect(page.locator('[data-ide-path="README.md"]')).toBeVisible();
  await page.getByRole("button", { name: "Live preview", exact: true }).click();
  for (const theme of ["light", "dark"] as const) {
    await page.evaluate((value) => {
      localStorage.setItem("kabiro:theme", value);
      document.documentElement.dataset["theme"] = value;
    }, theme);
    await expect(page.getByRole("menu")).toHaveScreenshot(`ade-preview-ports-${theme}.png`, {
      maxDiffPixels: 300,
    });
  }
  await page
    .context()
    .route("**/api/runtime-access?**", (route) =>
      route.fulfill({ contentType: "text/html", body: "<h1>Ad-hoc Port Preview</h1>" }),
    );
  await page.getByRole("menuitem", { name: "Port 5174", exact: true }).click();
  const splitPreview = page.getByRole("region", { name: "Preview", exact: true });
  await expect(splitPreview).toBeVisible();
  await expect(page.locator('[data-ide-path="README.md"]')).toBeHidden();
  await expect(splitPreview.locator("iframe")).toHaveAttribute("src", /app-port-5174/);
  const popupWait = page.waitForEvent("popup");
  await splitPreview.getByRole("link", { name: "Open Preview in new tab", exact: true }).click();
  // Popping out to Ejected Preview collapses the local Split Preview to avoid duplicate iframes.
  await expect(splitPreview).toHaveCount(0);
  const popup = await popupWait;
  const stopPopupFixture = await mockKabiroRpc(popup, {
    projectLifecycle: async () => ({
      changes: [],
      attempts: [previewAttempt],
      previews: previewPorts.map((port) => ({
        attemptID: workspaceID as string,
        projectID,
        channel: `app-port-${port}`,
        label: `Port ${port} · Development`,
        state: "ready",
        port,
        process: { state: "running" },
      })),
    }),
  });
  await popup.reload({ waitUntil: "domcontentloaded" });
  expect(popup.url()).toContain(`/projects/${projectID}/preview`);
  expect(popup.url()).toContain("app-port-5174");
  const ejectedPreview = popup.getByRole("region", { name: "Preview", exact: true });
  await expect(ejectedPreview).toBeVisible();
  await expect(ejectedPreview.locator("iframe")).toHaveAttribute("src", /app-port-5174/);
  await expect(
    ejectedPreview.getByRole("link", { name: "Open raw app", exact: true }),
  ).toBeVisible();

  // Verify live cross-tab Theme sync (toggling theme in Ejected Preview updates Ejected IDE immediately)
  await popup.getByRole("button", { name: "Toggle theme", exact: true }).click();
  await expect
    .poll(() => page.evaluate(() => document.documentElement.dataset["theme"]))
    .toBe("light");
  await popup.getByRole("button", { name: "Toggle theme", exact: true }).click();
  await expect
    .poll(() => page.evaluate(() => document.documentElement.dataset["theme"]))
    .toBe("dark");
  await popup.getByRole("button", { name: "Toggle theme", exact: true }).click();

  // Verify cross-tab BroadcastChannel Element-Pick delivery from Ejected Preview -> Ejected IDE Coding chat
  await popup.evaluate(
    ([pid, ws]) => {
      const ch = new BroadcastChannel(`kabiro:workspace:${ws}`);
      ch.postMessage({
        kind: "preview-element-picked",
        requestId: "e2e-pick-1",
        projectId: pid,
        workspaceId: ws,
        prompt: 'Update the selected UI element on `/settings` (`button.save`, "Save"): ',
      });
      setTimeout(() => ch.close(), 100);
    },
    [projectID, workspaceID] as const,
  );
  await expect(page.locator('[data-companion-mode="coding"] textarea[name="message"]')).toHaveValue(
    /button\.save/,
  );

  await stopPopupFixture();
  await popup.close();
  discoveredPorts = [5174];
  await notifyScope(session, projectID, "workspace", workspaceID as string);
  const directPreview = page.getByRole("button", { name: "Live preview", exact: true });
  await expect(directPreview).not.toHaveAttribute("aria-haspopup", "menu");
  await directPreview.click();
  await expect(splitPreview).toBeVisible();
  await expect(splitPreview.locator("iframe")).toHaveAttribute("src", /app-port-5174/);
  await splitPreview.getByRole("button", { name: "Close", exact: true }).click();
  await expect(splitPreview).toHaveCount(0);
  await stopPreviewFixture();
});

test("Personal Coding panel supports hydrated sessions, Plan/Build toggle, inline diff, Undo/Ship, and SSE push refresh without polling", async ({
  page,
}) => {
  const { projectId: projectID } = await session.addProject({
    name: "System Coding Studio",
    slugPrefix: "system-coding",
  });
  const workspaceID = crypto.randomUUID();
  const sessionID = crypto.randomUUID();
  let panelViewCalls = 0;
  let undoCalls = 0;
  let shipCalls = 0;
  let compactCalls = 0;
  const diffedPaths: string[] = [];
  await mockReadyStart(page, session.userID, projectID, workspaceID);
  const store = await mountCodingStore(
    page,
    workspaceID,
    {
      sessionId: sessionID,
      sessionTitle: "Wire OpenTelemetry",
      modelId: "primary-model",
      availableModels: ["primary-model", "fast-model"],
      sessions: [sessionItem(sessionID, "Wire OpenTelemetry")],
      available: true,
      workspaceState: "ready",
      state: "idle",
      contextTokens: 42_000,
      todos: [
        { id: "todo-1", content: "Add OTLP exporter", status: "completed" },
        { id: "todo-2", content: "Verify alert rules", status: "in_progress" },
      ],
      messages: [
        msg("msg-u1", "user", "Wire OpenTelemetry exporter in infra/index.ts"),
        msg("msg-a1:tool:0", "tool", "edit", {
          name: "edit",
          status: "completed",
          detail: "Edit infra/index.ts",
        }),
        msg("msg-a1", "assistant", "Added OTLP exporter wiring to `infra/index.ts`."),
      ],
      dirtyFiles: [
        { path: "infra/index.ts", status: "modified", additions: 14, deletions: 3 },
        { path: "infra/otel.ts", status: "added", additions: 28, deletions: 0 },
      ],
      branch: "main",
      canUndoLast: true,
    },
    [
      msg("msg-a2:tool:0", "tool", "read", {
        name: "read",
        status: "completed",
        detail: "Read infra/otel.ts",
      }),
      msg("msg-a2", "assistant", "Proposed a 5xx alert policy for api-gateway."),
    ],
    {
      onView: (_v, q) => {
        if (q?.sessionId === sessionID) panelViewCalls += 1;
      },
      extra: {
        compactSession: async (_a: string, id: string) => {
          compactCalls += 1;
          store.set({ contextTokens: 12_000 });
          return expectReturn(id, workspaceID, structuredClone(store.get()));
        },
        diffFile: async (_a: string, id: string, path: string) => {
          diffedPaths.push(path);
          const diff =
            "@@ -1,2 +1,4 @@\n+export const otelEnabled = true;\n+export const serviceName = 'api';";
          return expectReturn(id, workspaceID, { path, diff });
        },
        revertToMessage: async (_a: string, id: string) => {
          undoCalls += 1;
          store.set({
            dirtyFiles: [{ path: "infra/index.ts", status: "modified" }],
            canUndoLast: false,
          });
          return expectReturn(id, workspaceID, structuredClone(store.get()));
        },
        shipToReview: async (_a: string, id: string) => {
          shipCalls += 1;
          store.set({ dirtyFiles: [], canUndoLast: false });
          return expectReturn(id, workspaceID, {
            ticketId: crypto.randomUUID(),
            changeId: crypto.randomUUID(),
            branch: "kabiro/system-otel",
            commitSha: "b".repeat(40),
          });
        },
      },
    },
  );
  const panel = await openIdeCodingPanel(page, projectID);
  const btn = (name: string | RegExp, exact = typeof name === "string") =>
    panel.getByRole("button", { name, exact });
  const text = (value: string, exact = false) => panel.getByText(value, { exact });
  await expect(text("Wire OpenTelemetry exporter in infra/index.ts")).toBeVisible();
  await btn(/^edit Done/).click();
  await expect(text("Edit infra/index.ts")).toBeVisible();
  await expect(text("Added OTLP exporter wiring to")).toBeVisible();
  // Verify Live Plan / Todo checklist, Context-Window Meter + 1-click compact, and +additions/-deletions diff stats.
  await btn(/Plan \(1\/2\)/).click();
  await expect(text("Add OTLP exporter")).toBeVisible();
  await expect(text("Verify alert rules")).toBeVisible();
  const ctxMeter = btn(/Context window:/);
  await expect(ctxMeter).toHaveText("42k");
  await ctxMeter.click();
  await expect(ctxMeter).toHaveText("12k");
  expect(compactCalls).toBe(1);
  await expect(text("+42", true)).toBeVisible();
  await expect(text("-3", true)).toBeVisible();
  const modeTrigger = btn("Coding mode");
  await expect(modeTrigger).toHaveText("Build");
  const modelTrigger = btn("Choose coding model");
  await expect(modelTrigger).toHaveText("primary-model");
  await modelTrigger.click();
  await page.getByRole("menuitem", { name: "fast-model", exact: true }).click();
  await expect(modelTrigger).toHaveText("fast-model");
  for (const theme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: theme });
    await modelTrigger.click();
    await expect(page.getByRole("menuitem", { name: "fast-model", exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
  }
  await expect(text("main", true)).toBeVisible();
  await expect(text("Build · main")).toHaveCount(0);
  await modeTrigger.click();
  await page.getByRole("menuitem", { name: /Plan/ }).click();
  await expect(modeTrigger).toHaveText("Plan");
  const composer = panel.locator('textarea[name="message"]');
  await expect(composer).toHaveAttribute("placeholder", "Plan IDE changes…");
  await composer.fill("Plan an alert rule for 5xx spikes");
  await btn("Send").click();
  await expect(text("Proposed a 5xx alert policy for api-gateway.")).toBeVisible();
  await btn(/^read Done/).click();
  await expect(text("Read infra/otel.ts")).toBeVisible();
  expect(store.prompts).toEqual([
    { text: "Plan an alert rule for 5xx spikes", mode: "plan", modelId: "fast-model" },
  ]);
  await modeTrigger.click();
  await page.getByRole("menuitem", { name: /Build/ }).click();
  await expect(modeTrigger).toHaveText("Build");
  await expect(composer).toHaveAttribute("placeholder", "Edit IDE live…");
  await expect(text("2 files", true)).toBeVisible();
  await btn("Diff").click();
  await expect(btn(/^[+~-]\s*infra\/index\.ts$/)).toBeVisible();
  await expect(btn(/^[+~-]\s*infra\/otel\.ts$/)).toBeVisible();
  await btn(/^[+~-]\s*infra\/index\.ts$/).click();
  await expect(panel.getByText("export const otelEnabled = true;")).toBeVisible();
  expect(diffedPaths).toEqual(["infra/index.ts"]);
  await btn("Undo last").click();
  await expect(text("1 file", true)).toBeVisible();
  await expect(btn("Undo last")).toHaveCount(0);
  expect(undoCalls).toBe(1);
  await btn("Ship to Review").click();
  await expect(text("Shipped to Review (kabiro/system-otel)")).toBeVisible();
  await expect(btn(/Open ticket/)).toBeVisible();
  await expect(btn("Ship to Review")).toHaveCount(0);
  expect(shipCalls).toBe(1);
  const callsBeforePush = store.calls();
  const panelCallsBeforePush = panelViewCalls;
  await notifyScope(session, projectID, "lifecycle", projectID);
  const sseText = "Scoped personal-coding SSE refreshed workspace state.";
  store.set({ messages: [...store.get().messages, msg("msg-a3", "assistant", sseText)] });
  await notifyScope(session, projectID, "personal-coding", workspaceID, session.userID);
  await expect(text(sseText)).toBeVisible();
  expect(panelViewCalls).toBe(panelCallsBeforePush + 1);
  expect(store.calls()).toBeLessThanOrEqual(callsBeforePush + 2);
  expect(await page.evaluate(() => (window as ProbeWin).__activeCodingIntervals?.size ?? -1)).toBe(
    0,
  );
});

test("Personal Coding loads older messages and sessions without losing history on live updates", async ({
  page,
}) => {
  const { projectId } = await session.addProject({
    name: "Coding history",
    slugPrefix: "coding-history",
  });
  const workspaceId = crypto.randomUUID();
  const sessionId = crypto.randomUUID();
  const oldSessionId = crypto.randomUUID();
  const recent = Array.from({ length: 8 }, (_, index) =>
    msg(
      `recent-${index}`,
      "assistant",
      `Recent message ${index}\n\n${"Readable context. ".repeat(80)}`,
    ),
  );
  await mockReadyStart(page, session.userID, projectId, workspaceId);
  const store = await mountCodingStore(
    page,
    workspaceId,
    {
      sessionId,
      sessionTitle: "Coding history",
      available: true,
      workspaceState: "ready",
      state: "idle",
      messages: recent,
      hasMoreMessages: true,
      olderCursor: "native-older",
      sessions: Array.from({ length: 50 }, (_, index) =>
        sessionItem(index === 0 ? sessionId : crypto.randomUUID(), `Session ${index}`),
      ),
      hasMoreSessions: true,
      olderSessionsCursor: { updatedAt: "2026-01-01T00:00:00.123456Z", id: sessionId },
    },
    [],
    {
      onView: (view, options) => {
        if (options?.beforeCursor) {
          expect(options.beforeCursor).toBe("native-older");
          view.messages = [msg("ancient", "assistant", "Ancient message recovered")];
          view.hasMoreMessages = false;
          view.olderCursor = undefined;
        }
        if (options?.beforeUpdatedAt) {
          expect(options.beforeUpdatedAt).toBe("2026-01-01T00:00:00.123456Z");
          view.sessions = [sessionItem(oldSessionId, "Old session recovered")];
          view.hasMoreSessions = false;
        }
      },
    },
  );
  const panel = await openIdeCodingPanel(page, projectId);
  const viewport = panel.locator(".conversation-history");
  await expect(panel.getByText("Recent message 0", { exact: false })).toBeVisible();
  await viewport.evaluate((element) => {
    element.scrollTop = 0;
  });
  const anchor = panel.getByText("Recent message 0", { exact: false });
  const y = (await anchor.boundingBox())?.y ?? 0;
  await panel.getByRole("button", { name: "Load older messages", exact: true }).click();
  await expect(panel.getByText("Ancient message recovered")).toHaveCount(1);
  await expect
    .poll(async () => Math.abs(((await anchor.boundingBox())?.y ?? 0) - y))
    .toBeLessThan(3);
  store.set({
    messages: [...recent, msg("live", "assistant", "Live message received")],
    hasMoreMessages: true,
    olderCursor: "head-native",
  });
  await notifyScope(session, projectId, "personal-coding", workspaceId, session.userID);
  await expect(panel.getByText("Live message received")).toHaveCount(1);
  await expect(panel.getByText("Ancient message recovered")).toHaveCount(1);
  await expect(panel.getByRole("button", { name: "Load older messages", exact: true })).toHaveCount(
    0,
  );
  await panel.locator(".chat-header-switcher-trigger").click();
  await page.getByRole("button", { name: "Load older sessions", exact: true }).click();
  await expect(page.getByText("Old session recovered", { exact: true })).toBeVisible();
  for (const theme of ["light", "dark"]) {
    await page.evaluate((value) => {
      document.documentElement.dataset["theme"] = value;
    }, theme);
    await expect(page.locator(".chat-thread-switcher")).toHaveScreenshot(
      `coding-history-sessions-${theme}.png`,
      { maxDiffPixels: 300 },
    );
  }
});

test("Personal Coding silently auto-wakes and self-heals after a transient start failure without polling or manual Retry", async ({
  page,
}) => {
  const { projectId: projectID } = await session.addProject({
    name: "Personal Coding Auto-Wake",
    slugPrefix: "personal-auto-wake",
  });
  const workspaceID = crypto.randomUUID();
  const sessionID = crypto.randomUUID();
  let startCalls = 0;
  let firstFailedAt = 0;
  let secondAttemptAt = 0;
  const firstStartObserved = Promise.withResolvers<void>();
  const firstStartGate = Promise.withResolvers<void>();
  const wakingViewObserved = Promise.withResolvers<void>();
  await mockKabiroRpc(page, {
    runtime: {
      start: async (id) => {
        expect(id).toBe(projectID);
        startCalls += 1;
        if (startCalls === 1) {
          firstStartObserved.resolve();
          await firstStartGate.promise;
          firstFailedAt = Date.now();
          throw new CommandError("unavailable", "Transient workspace start failure");
        }
        if (secondAttemptAt === 0) secondAttemptAt = Date.now();
        return readyAttempt(session.userID, projectID, workspaceID);
      },
    },
    workspaces: unavailableCompute,
  });
  const replyText = "Workspace auto-woke cleanly and processed your prompt.";
  const store = await mountCodingStore(
    page,
    workspaceID,
    {},
    msg("msg-a1", "assistant", replyText),
    {
      onView: (v) => {
        if (!v.available) wakingViewObserved.resolve();
      },
      onPrompt: () => ({
        sessionId: sessionID,
        sessionTitle: "Verify silent wake",
        sessions: [sessionItem(sessionID, "Verify silent wake")],
      }),
    },
  );
  const panel = await openIdeCodingPanel(page, projectID);
  await firstStartObserved.promise;
  firstStartGate.resolve();
  const retryButtons = panel.getByRole("button", { name: /retry/i });
  await expect(retryButtons).toHaveCount(0);
  await wakingViewObserved.promise;
  expect(startCalls).toBeGreaterThanOrEqual(2);
  expect(secondAttemptAt - firstFailedAt).toBeGreaterThanOrEqual(2_500);
  await expect(panel.getByText("main", { exact: true })).toHaveCount(0);
  store.set({ available: true, workspaceState: "ready", state: "idle", branch: "main" });
  await notifyScope(session, projectID, "personal-coding", workspaceID, session.userID);
  await expect(panel.getByText("main", { exact: true })).toBeVisible();
  await expect(retryButtons).toHaveCount(0);
  const promptText = "Confirm workspace is ready after silent auto-wake";
  await panel.locator('textarea[name="message"]').fill(promptText);
  await panel.getByRole("button", { name: "Send", exact: true }).click();
  await expect(panel.getByText(replyText)).toBeVisible();
  expect(store.prompts).toEqual([{ text: promptText, mode: "build" }]);
  expect(store.calls()).toBeGreaterThanOrEqual(2);
  expect(await page.evaluate(() => (window as ProbeWin).__activeCodingIntervals?.size ?? -1)).toBe(
    0,
  );
});

test("Standalone Ticket ADE binds the single Companion to the Ticket Build session for live steering, takeover, rewind, and handback", async ({
  page,
}) => {
  const { projectId: projectID } = await session.addProject({
    name: "Ticket ADE Handover",
    slugPrefix: "ticket-ade-handover",
    membership: { role: "developer", manageProject: true },
  });
  const ticketID = crypto.randomUUID();
  const workspaceID = crypto.randomUUID();
  const steered: string[] = [];
  const rewound: Array<string | undefined> = [];
  let tookOver = 0;
  let handedBack = 0;
  let submitted = 0;
  let agentView: AgentView = {
    state: "working",
    runtimeState: "ready",
    messages: [
      msg("msg_turn_1", "user", "Implement OAuth callback validation"),
      msg("msg_turn_1_tool", "tool", "Updated src/auth.ts", {
        name: "edit",
        status: "completed",
        navigation: { path: "src/auth.ts", hasDiff: true, line: 4 },
      }),
      msg("msg_turn_1_asst", "assistant", "Updating token verification flow."),
    ],
    messagesAvailable: true,
    sessionAvailable: true,
    runtimeConnected: true,
    canRewind: false,
  };
  await mockKabiroRpc(page, {
    workspaces: {
      sources: {
        ensure: async () => ({
          workspaceID,
          ticketID,
          label: "Ticket · OAuth callback validation",
          state: "ready",
          failure: null,
        }),
      },
      submission: {
        submitTicket: async () => {
          submitted += 1;
          agentView = {
            ...agentView,
            state: "committed",
            humanControl: undefined,
            canRewind: true,
          };
          return {
            requestID: crypto.randomUUID(),
            workspaceID,
            changeID: ticketID,
            attemptID: workspaceID,
            state: "succeeded" as const,
            commitSHA: "b".repeat(40),
            submittedBy: session.userID,
          };
        },
      },
    },
    conversations: {
      get: async () => ({
        id: crypto.randomUUID(),
        projectId: projectID,
        ticketId: ticketID,
        title: "OAuth callback validation",
        mode: "build",
        entries: [],
      }),
      listSessions: async () => ({ sessions: [], hasMore: false }),
    },
    agent: {
      get: async () => structuredClone(agentView),
      prompt: async (_u, _id, input: { text: string }) => {
        steered.push(input.text);
        agentView = {
          ...agentView,
          admittedMessages: [{ id: "msg_steer_1", role: "user", text: input.text, at: Date.now() }],
        };
        return structuredClone(agentView);
      },
      takeOver: async () => {
        tookOver += 1;
        agentView = {
          ...agentView,
          state: "waiting",
          canRewind: true,
          humanControl: {
            userId: session.userID,
            userName: "Developer",
            takenOverAt: new Date().toISOString(),
          },
        };
        return structuredClone(agentView);
      },
      rewind: async (_u, _id, input: { messageId?: string | undefined }) => {
        rewound.push(input.messageId);
        agentView = {
          ...agentView,
          messages: [msg("msg_turn_1", "user", "Implement OAuth callback validation")],
          admittedMessages: undefined,
        };
        return structuredClone(agentView);
      },
      handBack: async () => {
        handedBack += 1;
        agentView = {
          ...agentView,
          state: "working",
          canRewind: false,
          humanControl: undefined,
        };
        return structuredClone(agentView);
      },
    },
  });
  await page.route("**/api/workspaces/*/source/**", (r) => r.fulfill({ status: 200, json: {} }));
  await page.route("**/api/workspaces/*/runtime/processes/**", (r) =>
    r.fulfill({ status: 200, json: { processes: [] } }),
  );

  await page.goto(`/projects/${projectID}/ide?workspace=${workspaceID}`, {
    waitUntil: "domcontentloaded",
  });
  const companion = page.locator("aside.stage-pane-chat");
  await expect(companion).toBeVisible();
  await expect(companion).toHaveAttribute("data-companion-mode", "build");
  await expect(companion.getByText("Updating token verification flow.")).toBeVisible();

  // 1. Live Steering while Build is running (no hard stop).
  const composer = companion.locator("textarea");
  await expect(composer).toHaveAttribute("placeholder", "Send a steering note without stopping…");
  await composer.fill("Use constant-time comparison for state tokens");
  await composer.press("Enter");
  await expect(companion.getByText("Use constant-time comparison for state tokens")).toBeVisible();
  expect(steered).toEqual(["Use constant-time comparison for state tokens"]);

  // 2. 1-Click Take over -> calm human-control bar with Submit & Verify and Hand back to Agent.
  await companion.getByRole("button", { name: "Take over in ADE" }).click();
  expect(tookOver).toBe(1);
  await expect(companion.getByText("You have control of this Workspace")).toBeVisible();
  await expect(companion.getByRole("button", { name: "Submit & Verify" })).toBeVisible();
  await expect(companion.getByRole("button", { name: "Hand back to Agent" })).toBeVisible();

  // 3. Linear Checkpoint Rewind on a Ticket Build user message.
  await companion
    .getByRole("button", { name: "Revert workspace & chat to before this message" })
    .first()
    .click();
  expect(rewound).toEqual(["msg_turn_1"]);
  await expect(companion.getByText("Updating token verification flow.")).toHaveCount(0);

  // 4. Hand back to Agent resumes working state cleanly, and Submit & Verify works without inference.
  await companion.getByRole("button", { name: "Hand back to Agent" }).click();
  expect(handedBack).toBe(1);
  await expect(companion.getByRole("button", { name: "Take over in ADE" })).toBeVisible();

  await companion.getByRole("button", { name: "Take over in ADE" }).click();
  await companion.getByRole("button", { name: "Submit & Verify" }).click();
  expect(submitted).toBe(1);
  await expect(companion.getByText("You have control of this Workspace")).toHaveCount(0);
});
