import { expect } from "@playwright/test";
import { CommandError } from "../../apps/kabiro/src/shared/command-error";
import { developerIDEOrigin } from "../../apps/kabiro/src/shared/runtime-origins";
import { test } from "../fixtures/browser-test";
import { mockKabiroFunctions } from "../fixtures/server-functions";
import { createBrowserSession } from "./support/browser-seed";
import {
  expectReturn,
  installIntervalProbe,
  mockIDEHtml,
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

test("Static Theia IDE boots directly from Kabiro, opens and saves real workspace files, updates Git status, and opens a live terminal", async ({
  page,
}) => {
  const { projectId: projectID } = await session.addProject({
    name: "Live Static Theia",
    slugPrefix: "live-theia",
    membership: { role: "developer", manageProject: true },
  });

  await page.goto(`/projects/${projectID}`, { waitUntil: "domcontentloaded" });
  const ideBtn = page
    .locator("nav.top-dock-center")
    .getByRole("button", { name: "IDE", exact: true });
  await expect(ideBtn).toBeEnabled();
  await ideBtn.click();

  const idePane = page.getByRole("region", { name: "IDE" });
  const frame = idePane.frameLocator("iframe").first();
  await expect(frame.locator("#theia-app-shell")).toBeVisible();
  await expect(frame.getByText("README.md").first()).toBeVisible();
  await expect(frame.getByText("package.json").first()).toBeVisible();

  // Open README.md in real Monaco editor and verify its live file contents.
  await frame.getByText("README.md").first().click();
  await expect(frame.getByText("Live Static Theia workspace repository.").first()).toBeVisible();

  // Edit and save README.md via Monaco keyboard input -> persisted to disk via RuntimeHub /source/write.
  const editor = frame.locator(".monaco-editor .view-lines").first();
  await editor.click();
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await page.keyboard.type("Edited live in Static Theia E2E.");
  await page.keyboard.press("ControlOrMeta+s");
  await expect(frame.getByText("Edited live in Static Theia E2E.").first()).toBeVisible();

  // Verify real Git status reflects the saved README.md change in Theia's Source Control view.
  const scmTab = frame.locator("#shell-tab-scm-view-container");
  await expect(scmTab).toBeVisible();
  await scmTab.click();
  await expect(frame.locator("#scm-view-container").getByText("README.md").first()).toBeVisible();

  // Verify Terminal opens cleanly via real child WebSocket stream.
  const newTermBtn = frame.getByText("New terminal").first();
  await expect(newTermBtn).toBeVisible();
  await newTermBtn.click();
  await expect(frame.locator(".theia-terminal-container, .xterm").first()).toBeVisible();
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
  const diffedPaths: string[] = [];
  await mockReadyStart(page, session.userID, projectID, workspaceID);
  const store = await mountCodingStore(
    page,
    workspaceID,
    {
      sessionId: sessionID,
      sessionTitle: "Wire OpenTelemetry",
      sessions: [sessionItem(sessionID, "Wire OpenTelemetry")],
      available: true,
      workspaceState: "ready",
      state: "idle",
      messages: [
        msg("msg-u1", "user", "Wire OpenTelemetry exporter in infra/index.ts"),
        msg("msg-a1", "assistant", "Added OTLP exporter wiring to `infra/index.ts`.", [
          { name: "edit", status: "completed", title: "Edit infra/index.ts" },
        ]),
      ],
      dirtyFiles: [
        { path: "infra/index.ts", status: "modified" },
        { path: "infra/otel.ts", status: "added" },
      ],
      branch: "main",
      canUndoLast: true,
    },
    msg("msg-a2", "assistant", "Proposed a 5xx alert policy for api-gateway.", [
      { name: "read", status: "completed", title: "Read infra/otel.ts" },
    ]),
    {
      onView: (_v, q) => {
        if (q?.sessionId === sessionID) panelViewCalls += 1;
      },
      extra: {
        diffFile: async (_a: string, id: string, path: string) => {
          diffedPaths.push(path);
          const diff =
            "@@ -1,2 +1,4 @@\n+export const otelEnabled = true;\n+export const serviceName = 'api';";
          return expectReturn(id, workspaceID, { path, diff });
        },
        undoLast: async (_a: string, id: string) => {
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
  const modeTrigger = btn("Coding mode");
  await expect(modeTrigger).toHaveText("Build");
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
  expect(store.prompts).toEqual([{ text: "Plan an alert rule for 5xx spikes", mode: "plan" }]);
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
  await mockKabiroFunctions(page, {
    runtime: {
      startPersonal: async (_a, id) => {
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

test("Developer IDE self-heals a dropped kabiro:select-workspace postMessage handshake without manual Retry", async ({
  page,
}) => {
  const { projectId: projectID } = await session.addProject({
    name: "Developer IDE Handshake",
    slugPrefix: "ide-handshake",
  });
  const workspaceID = crypto.randomUUID();
  const kabiroOrigin = new URL(page.url()).origin;
  const editorOrigin = developerIDEOrigin(kabiroOrigin, session.userID, 1);
  const sourceView = {
    workspaceID,
    label: "Personal · IDE Self-Heal",
    state: "ready" as const,
    serviceID: "source-test",
    epoch: 1,
    failure: null,
  };
  await mockReadyStart(page, session.userID, projectID, workspaceID, {
    sources: {
      ensurePersonal: async (id) => expectReturn(id, projectID, sourceView),
      ensure: async (id) => expectReturn(id, workspaceID, sourceView),
      get: async (id) => expectReturn(id, workspaceID, sourceView),
      ensureChange: async (id) => expectReturn(id, workspaceID, sourceView),
    },
  });
  let accessRequests = 0;
  const mockIDEURL = `${editorOrigin}/editor/${session.userID}/1/mock-ide`;
  const html = (body: string) => ({ status: 200, contentType: "text/html; charset=utf-8", body });
  await page.route("**/api/developer-ide/access*", async (route) => {
    accessRequests += 1;
    const redirect = `<!doctype html><html><head><script>window.location.replace(${JSON.stringify(mockIDEURL)});</script></head><body></body></html>`;
    await route.fulfill(html(redirect));
  });
  await page.route(
    (url) => url.origin === editorOrigin && url.pathname.endsWith("/mock-ide"),
    async (route) => route.fulfill(html(mockIDEHtml(kabiroOrigin))),
  );
  await page.goto(`/projects/${projectID}`, { waitUntil: "domcontentloaded" });
  const ideBtn = page
    .locator("nav.top-dock-center")
    .getByRole("button", { name: "IDE", exact: true });
  await expect(ideBtn).toBeEnabled();
  await ideBtn.click();
  const idePane = page.getByRole("region", { name: "IDE" });
  const ideFrame = idePane.locator("iframe");
  await expect(ideFrame).toBeVisible();
  const status = idePane.frameLocator("iframe").locator("#mock-ide-status");
  await expect(status).toBeVisible();
  const selectCount = async () => Number((await status.getAttribute("data-select-count")) ?? "0");
  await expect.poll(selectCount).toBeGreaterThanOrEqual(2);
  await expect(ideFrame).toHaveAttribute("data-workspace-id", workspaceID);
  await expect(idePane.locator(".runtime-frame-state")).toHaveCount(0);
  const openingOverlay = idePane.getByText(/Opening your workspace…|Workspace wird geöffnet…/);
  await expect(openingOverlay).toHaveCount(0);
  await expect(idePane.getByRole("button", { name: /retry/i })).toHaveCount(0);
  expect(accessRequests).toBeGreaterThanOrEqual(1);
});
