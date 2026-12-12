import { expect, type Page } from "@playwright/test";
import { createDatabase } from "#db/client";
import type {
  PersonalCodingMessage,
  PersonalCodingView,
} from "../../apps/kabiro/src/coding/workspace/contracts";
import { developerIDEOrigin } from "../../apps/kabiro/src/coding/workspace/developer-ide-origin";
import type { KabiroServices } from "../../apps/kabiro/src/platform/server-functions/context";
import { CommandError } from "../../apps/kabiro/src/shared/command-error";
import { test } from "../fixtures/browser-test";
import {
  browserBootstrap,
  compiledKabiroEndpoint,
  kabiroFunctionMatcher,
  mockKabiroFunctions,
} from "../fixtures/server-functions";
import { deleteKabiroProject, signIn } from "../support/kabiro-fixture";

test.use({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
test.setTimeout(120_000);
type ProbeWin = Window & {
  __trackCodingIntervals?: boolean;
  __codingIntervalCount?: number;
  __activeCodingIntervals?: Set<number>;
};
type QueryOpts = { space?: string; sessionId?: string };
type PromptLog = { text: string; mode?: string | undefined; space?: string | undefined };
let database: ReturnType<typeof createDatabase> | undefined;
let userID = "";
let errors: string[] = [];
const createdProjects: string[] = [];
const expectReturn = <T>(actual: string, expected: string, value: T): T => {
  expect(actual).toBe(expected);
  return value;
};
const failCompute = async () => {
  throw new CommandError("unavailable", "Compute is outside this UI fixture.");
};
const unavailableCompute = { ensurePersonalSource: failCompute, ensureEditor: failCompute };
const readyAttempt = (projectId: string, workspaceId: string) => ({
  id: crypto.randomUUID(),
  projectId,
  workspaceId,
  workspaceKind: "personal" as const,
  runtimeKind: "personal" as const,
  ownerUserId: userID,
  state: "ready" as const,
  generation: "1",
  revision: "a".repeat(40),
});
const msg = (
  id: string,
  role: "user" | "assistant",
  text: string,
  tools: PersonalCodingMessage["tools"] = [],
): PersonalCodingMessage => ({ id, role, text, tools });
const sessionItem = (id: string, title: string) => ({
  id,
  space: "system" as const,
  title,
  state: "idle" as const,
  updatedAt: new Date().toISOString(),
});
const mockReadyStart = (
  page: Page,
  projectID: string,
  workspaceID: string,
  workspaces: Parameters<typeof mockKabiroFunctions>[1]["workspaces"] = unavailableCompute,
) =>
  mockKabiroFunctions(page, {
    runtime: {
      startPersonal: async (_a, id) =>
        expectReturn(id, projectID, readyAttempt(projectID, workspaceID)),
    },
    workspaces,
  });
async function openSystemPanel(page: Page, projectID: string) {
  await page.goto(`/projects/${projectID}/system`, { waitUntil: "domcontentloaded" });
  await expect(page.getByRole("navigation", { name: "System studio navigation" })).toBeVisible();
  await page.evaluate(() => {
    const p = window as ProbeWin;
    p.__codingIntervalCount = 0;
    p.__activeCodingIntervals?.clear();
    p.__trackCodingIntervals = true;
  });
  await page.locator(".dock-orchestrator-button").click();
  await expect(page.locator(".stage-pane-chat")).toBeVisible();
  return page.locator(".agent-panel");
}
const mockIDEHtml = (parentOrigin: string) =>
  `<!doctype html><html><body><div id="mock-ide-status" data-select-count="0">Mock IDE Ready</div><script>const p=${JSON.stringify(parentOrigin)};let n=0;const el=document.getElementById("mock-ide-status");window.addEventListener("message",(e)=>{if(e.origin!==p)return;const d=e.data;if(!d||typeof d!=="object"||d.type!=="kabiro:select-workspace")return;n+=1;if(el){el.dataset.selectCount=String(n);el.textContent="select-workspace:"+n;}if(n>=2)window.parent.postMessage({type:"kabiro:workspace-selected",workspaceID:d.workspaceID},p);});window.parent.postMessage({type:"kabiro:ide-ready"},p);</script></body></html>`;
async function addProject(name: string, slug: string) {
  if (!database) throw new Error("Database not initialized");
  const id = crypto.randomUUID();
  createdProjects.push(id);
  await database.client`INSERT INTO kabiro.project(id,slug,name,repository_url,default_branch,actor_template_path,created_by,desktop_background_key)
    VALUES(${id},${`${slug}-${id.slice(0, 8)}`},${name},'https://example.invalid/personal-coding.git','main','.kabiro/actor-template.json',${userID},'seaport-at-sunrise')`;
  return id;
}
async function notify(projectID: string, scope: string, resourceID: string, targetUser?: string) {
  if (!database) throw new Error("Database not initialized");
  await (targetUser
    ? database.client`SELECT kabiro.notify_read_invalidation(${projectID}::uuid,${scope},${resourceID}::uuid,${targetUser}::text)`
    : database.client`SELECT kabiro.notify_read_invalidation(${projectID}::uuid,${scope},${resourceID}::uuid)`);
}

async function mountCodingStore(
  page: Page,
  workspaceID: string,
  initial: Partial<PersonalCodingView>,
  reply: PersonalCodingMessage,
  opts: {
    onView?: (view: PersonalCodingView, q?: QueryOpts) => void;
    onPrompt?: () => Partial<PersonalCodingView>;
    extra?: Record<string, unknown>;
  } = {},
) {
  let view: PersonalCodingView = {
    workspaceID,
    space: "system",
    sessionId: null,
    sessionTitle: "",
    sessions: [],
    available: false,
    workspaceState: "waking",
    state: "unavailable",
    lastError: null,
    messages: [],
    dirtyFiles: [],
    branch: null,
    canUndoLast: false,
    pendingForm: null,
    ...initial,
  };
  let calls = 0;
  const prompts: PromptLog[] = [];
  const workspaces = {
    personalCodingView: async (_a: string, id: string, q?: QueryOpts) => {
      expect(id).toBe(workspaceID);
      calls += 1;
      opts.onView?.(view, q);
      return structuredClone(view);
    },
    sendPersonalCodingPrompt: async (
      _a: string,
      id: string,
      input: { text: string; mode?: string; space?: string },
    ) => {
      expect(id).toBe(workspaceID);
      prompts.push({ text: input.text, mode: input.mode, space: input.space });
      view = {
        ...view,
        ...(opts.onPrompt?.() ?? {}),
        messages: [...view.messages, msg(`msg-u-${prompts.length + 1}`, "user", input.text), reply],
      };
      return structuredClone(view);
    },
    ...opts.extra,
  } as unknown as KabiroServices["workspaces"];

  const fnNames = [
    "getPersonalCodingView",
    "sendPersonalCodingPrompt",
    ...Object.keys(opts.extra ?? {}),
  ];
  const matchers = await Promise.all(fnNames.map((name) => kabiroFunctionMatcher(name)));
  let cachedOrigin = "";
  let endpoint: ((request: Request) => Promise<Response>) | undefined;
  await page.route("**/_server/**", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (!matchers.some((match) => match(url))) return route.fallback();
    if (!endpoint || cachedOrigin !== url.origin) {
      cachedOrigin = url.origin;
      endpoint = await compiledKabiroEndpoint({
        origin: url.origin,
        services: { workspaces } as KabiroServices,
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
    const raw = req.postDataBuffer();
    const init = { method: req.method(), headers, body: raw ? new Uint8Array(raw).buffer : null };
    const res = await endpoint(new Request(url, init));
    const buf = Buffer.from(await res.arrayBuffer());
    await route.fulfill({
      status: res.status,
      headers: Object.fromEntries(res.headers),
      body: buf,
    });
  });
  const set = (p: Partial<PersonalCodingView>) => {
    view = { ...view, ...p };
  };
  return { prompts, calls: () => calls, get: () => view, set };
}

test.beforeEach(async ({ page }) => {
  errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.addInitScript(() => {
    const origSet = window.setInterval.bind(window);
    const origClear = window.clearInterval.bind(window);
    const p = window as ProbeWin;
    p.__trackCodingIntervals = false;
    p.__codingIntervalCount = 0;
    p.__activeCodingIntervals = new Set<number>();
    window.setInterval = ((...args: Parameters<typeof window.setInterval>) => {
      const id = origSet(...args);
      if (p.__trackCodingIntervals) {
        p.__codingIntervalCount = (p.__codingIntervalCount ?? 0) + 1;
        p.__activeCodingIntervals?.add(Number(id));
      }
      return id;
    }) as typeof window.setInterval;
    window.clearInterval = ((id?: Parameters<typeof window.clearInterval>[0]) => {
      if (id !== undefined) p.__activeCodingIntervals?.delete(Number(id));
      return origClear(id);
    }) as typeof window.clearInterval;
  });
  await signIn(page);
  userID = (await browserBootstrap(page)).session.user.id;
  database = createDatabase(1);
});

test.afterEach(async ({ page }) => {
  await page.close();
  try {
    for (const id of createdProjects.splice(0)) await deleteKabiroProject(id, database);
  } finally {
    await database?.client.end();
    database = undefined;
  }
});

test("Personal Coding panel supports hydrated sessions, Plan/Build toggle, inline diff, Undo/Ship, and SSE push refresh without polling", async ({
  page,
}) => {
  const projectID = await addProject("System Coding Studio", "system-coding");
  const workspaceID = crypto.randomUUID();
  const sessionID = crypto.randomUUID();
  let panelViewCalls = 0;
  let undoCalls = 0;
  let shipCalls = 0;
  const diffedPaths: string[] = [];
  await mockReadyStart(page, projectID, workspaceID);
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
        diffPersonalCodingFile: async (_a: string, id: string, path: string) => {
          diffedPaths.push(path);
          const diff =
            "@@ -1,2 +1,4 @@\n+export const otelEnabled = true;\n+export const serviceName = 'api';";
          return expectReturn(id, workspaceID, { path, diff });
        },
        undoPersonalCoding: async (_a: string, id: string) => {
          undoCalls += 1;
          store.set({
            dirtyFiles: [{ path: "infra/index.ts", status: "modified" }],
            canUndoLast: false,
          });
          return expectReturn(id, workspaceID, structuredClone(store.get()));
        },
        shipPersonalCoding: async (_a: string, id: string) => {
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
  const panel = await openSystemPanel(page, projectID);
  const btn = (name: string | RegExp, exact = typeof name === "string") =>
    panel.getByRole("button", { name, exact });
  const text = (value: string, exact = false) => panel.getByText(value, { exact });
  await expect(text("Wire OpenTelemetry exporter in infra/index.ts")).toBeVisible();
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
  await expect(composer).toHaveAttribute("placeholder", "Plan system changes…");
  await expect(text("main", true)).toBeVisible();
  await expect(text("Plan · main")).toHaveCount(0);
  await composer.fill("Plan an alert rule for 5xx spikes");
  await btn("Send").click();
  await expect(text("Proposed a 5xx alert policy for api-gateway.")).toBeVisible();
  await expect(text("Read infra/otel.ts")).toBeVisible();
  expect(store.prompts).toEqual([
    { text: "Plan an alert rule for 5xx spikes", mode: "plan", space: "system" },
  ]);
  await modeTrigger.click();
  await page.getByRole("menuitem", { name: /Build/ }).click();
  await expect(modeTrigger).toHaveText("Build");
  await expect(composer).toHaveAttribute("placeholder", "Edit system live…");
  await expect(text("main", true)).toBeVisible();
  await expect(text("2 files", true)).toBeVisible();
  await btn("Diff").click();
  await expect(btn(/infra\/index\.ts/)).toBeVisible();
  await expect(btn(/infra\/otel\.ts/)).toBeVisible();
  await btn(/infra\/index\.ts/).click();
  await expect(
    panel.locator("pre").filter({ hasText: "+export const otelEnabled = true;" }),
  ).toBeVisible();
  expect(diffedPaths).toEqual(["infra/index.ts"]);
  await btn("Undo last").click();
  await expect(text("1 files", true)).toBeVisible();
  await expect(btn("Undo last")).toHaveCount(0);
  expect(undoCalls).toBe(1);
  await btn("Ship to Review").click();
  await expect(text("Shipped to Review (kabiro/system-otel)")).toBeVisible();
  await expect(btn(/Open ticket/)).toBeVisible();
  await expect(btn("Ship to Review")).toHaveCount(0);
  expect(shipCalls).toBe(1);
  const callsBeforePush = store.calls();
  const panelCallsBeforePush = panelViewCalls;
  await notify(projectID, "lifecycle", projectID);
  const sseText = "Scoped personal-coding SSE refreshed workspace state.";
  store.set({ messages: [...store.get().messages, msg("msg-a3", "assistant", sseText)] });
  await notify(projectID, "personal-coding", workspaceID, userID);
  await expect(text(sseText)).toBeVisible();
  expect(panelViewCalls).toBe(panelCallsBeforePush + 1);
  expect(store.calls()).toBeLessThanOrEqual(callsBeforePush + 2);
  expect(await page.evaluate(() => (window as ProbeWin).__activeCodingIntervals?.size ?? -1)).toBe(
    0,
  );
  expect(errors).toEqual([]);
});

test("Personal Coding silently auto-wakes and self-heals after a transient start failure without polling or manual Retry", async ({
  page,
}) => {
  const projectID = await addProject("Personal Coding Auto-Wake", "personal-auto-wake");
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
        return readyAttempt(projectID, workspaceID);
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
  const panel = await openSystemPanel(page, projectID);
  await firstStartObserved.promise;
  firstStartGate.resolve();
  const retryButtons = panel.getByRole("button", { name: /retry/i });
  await expect(retryButtons).toHaveCount(0);
  await wakingViewObserved.promise;
  expect(startCalls).toBeGreaterThanOrEqual(2);
  expect(secondAttemptAt - firstFailedAt).toBeGreaterThanOrEqual(2_500);
  await expect(panel.getByText("main", { exact: true })).toHaveCount(0);
  store.set({ available: true, workspaceState: "ready", state: "idle", branch: "main" });
  await notify(projectID, "personal-coding", workspaceID, userID);
  await expect(panel.getByText("main", { exact: true })).toBeVisible();
  await expect(retryButtons).toHaveCount(0);
  const promptText = "Confirm workspace is ready after silent auto-wake";
  await panel.locator('textarea[name="message"]').fill(promptText);
  await panel.getByRole("button", { name: "Send", exact: true }).click();
  await expect(panel.getByText(replyText)).toBeVisible();
  expect(store.prompts).toEqual([{ text: promptText, mode: "build", space: "system" }]);
  expect(store.calls()).toBeGreaterThanOrEqual(2);
  expect(await page.evaluate(() => (window as ProbeWin).__codingIntervalCount ?? -1)).toBe(0);
  expect(errors).toEqual([]);
});

test("Developer IDE self-heals a dropped kabiro:select-workspace postMessage handshake without manual Retry", async ({
  page,
}) => {
  const projectID = await addProject("Developer IDE Handshake", "ide-handshake");
  const workspaceID = crypto.randomUUID();
  const kabiroOrigin = new URL(page.url()).origin;
  const editorOrigin = developerIDEOrigin(kabiroOrigin, userID, 1);
  const sourceView = {
    workspaceID,
    label: "Personal · IDE Self-Heal",
    state: "ready" as const,
    serviceID: "source-test",
    epoch: 1,
    failure: null,
  };
  const editorView = { serviceID: "ide-test", epoch: 1, state: "ready" as const, failure: null };
  await mockReadyStart(page, projectID, workspaceID, {
    ensurePersonalSource: async (_a, id) => expectReturn(id, projectID, sourceView),
    ensureSource: async (_a, id) => expectReturn(id, workspaceID, sourceView),
    getSource: async (_a, id) => expectReturn(id, workspaceID, sourceView),
    ensureEditor: async (_a, id) => expectReturn(id, projectID, editorView),
    getEditor: async () => editorView,
  });
  let accessRequests = 0;
  const mockIDEURL = `${editorOrigin}/editor/${userID}/1/mock-ide`;
  const html = (body: string) => ({ status: 200, contentType: "text/html; charset=utf-8", body });
  await page.route("**/api/developer-ide/access*", async (route) => {
    accessRequests += 1;
    const redirect = `<!doctype html><html><head><script>window.location.replace(${JSON.stringify(mockIDEURL)});</script></head><body></body></html>`;
    await route.fulfill(html(redirect));
  });
  await page.route(
    (url) => url.origin === editorOrigin,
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
  expect(errors).toEqual([]);
});
