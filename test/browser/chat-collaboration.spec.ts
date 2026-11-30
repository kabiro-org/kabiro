import { mkdir, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { expect } from "@playwright/test";
import solid from "@solidjs/vite-plugin";
import { createServer, type ViteDevServer } from "vite";
import { inheritedModelSettingsView } from "#conversation-domain/model-inheritance";
import { writerViewSchema } from "../../apps/kabiro/src/agent/contracts";
import { test } from "../fixtures/browser-test";
import { chooseConversation, startNewConversation } from "../fixtures/conversation-navigation";
import { mockFactoryFunctions } from "../fixtures/server-functions";
import { factoryFixtureStart } from "../fixtures/start-plugins";
import { fixtureValue } from "../fixtures/value";

const evidence = ".kabiro/test-results/chat-collaboration";
const cacheDirectory = resolve(
  ".kabiro/test-results/vite",
  `chat-collaboration-${crypto.randomUUID()}`,
);
let server: ViteDevServer;
let origin: string;
const ownershipFixture = resolve("test/fixtures/assistant-ownership.tsx");
// This local fixture renders the real panel and presentation owner, without a Factory build,
// database, runtime, or a new on-disk fixture outside this regression's write scope.
const ownershipSource = `
import { render } from "@solidjs/web";
import { createSignal, untrack } from "solid-js";
import { agentViewSchema } from "../../apps/kabiro/src/agent/contracts";
import { AssistantPanel } from "../../apps/kabiro/src/desktop/assistant-panel";
import { createAssistantPresentation } from "../../apps/kabiro/src/desktop/assistant-presentation";
import { conversationViewSchema } from "../../apps/kabiro/src/project-agent/contracts";
import "../../apps/kabiro/src/tokens.css";
import "../../apps/kabiro/src/style.css";
import "@fontsource-variable/inter";
import "@fontsource/sansita/400-italic.css";

function Surface() {
  const projectID = "10000000-0000-4000-8000-000000000001";
  const ticketID = "10000000-0000-4000-8000-000000000002";
  const changeID = "10000000-0000-4000-8000-000000000003";
  const researchID = "10000000-0000-4000-8000-000000000005";
  const freshID = "10000000-0000-4000-8000-000000000006";
  const fresh = new URLSearchParams(location.search).has("fresh");
  const [selections, setSelections] = createSignal({ ticket: researchID });
  const [ticketScope, setTicketScope] = createSignal(true);
  const [stopPending, setStopPending] = createSignal(false);
  const [working, setWorking] = createSignal(fresh);
  const [research, setResearch] = createSignal(0);
  const [coding, setCoding] = createSignal(0);
  const [creates, setCreates] = createSignal(0);
  const [stops, setStops] = createSignal(0);
  const [reads, setReads] = createSignal(0);
  const drafts = new Map();
  const scope = () => ticketScope() ? "ticket" : "project";
  const selected = () => selections()[scope()] ?? researchID;
  const conversation = () => conversationViewSchema.parse({
    id: "owned-conversation", projectId: projectID,
    ticketId: ticketScope() ? ticketID : null,
    contextId: selected() === "original" ? null : selected(),
    activeCodingContextId: fresh ? freshID : null,
    isActiveCoding: selected() === (fresh ? freshID : "original"),
    mode: selected() === researchID ? "investigate" : "build",
    version: 1, entries: [],
    contexts: [
      { id: researchID, kind: "research", title: "What is this app?",
        ordinal: 2, original: false, createdAt: new Date(0).toISOString() },
      ...(fresh ? [{ id: freshID, kind: "coding", title: "Fresh Coding",
        ordinal: 3, original: false, createdAt: new Date(0).toISOString() }] : []),
    ],
  });
  const agent = () => agentViewSchema.parse({
    state: working() ? "working" : "starting", runtimeConnected: true, runtimeState: "ready",
    sessionAvailable: true, messagesAvailable: true,
    messages: [{ id: "coding-output", role: "assistant",
      text: "Implementing the approved Ticket.", at: 1 }],
    stopPending: stopPending(), stopId: null,
  });
  const change = { id: changeID, projectId: projectID, ticketId: ticketID,
    branchName: "factory/owned", baseSha: "a".repeat(40), state: "active",
    branchState: "succeeded" };
  const presentation = createAssistantPresentation({
    selectedTicketID: () => ticketID, changeFor: () => change,
    observedAgentChangeID: () => changeID, implementationPreparation: () => undefined,
    selectedProjectID: () => projectID,
    assistantTicketID: () => ticketScope() ? ticketID : undefined,
    detail: () => undefined, canDevelopProject: () => true, conversation,
    correctionTarget: () => undefined, workspaceView: () => "ticket",
    activeWorkspaceTab: () => undefined, pendingInterviewAnswer: () => undefined,
    assistantKey: () => selected(), clarificationPaused: () => false,
    assistantPending: () => false, clarificationOrigins: new Set(),
    agentOpen: () => true, agent, codingWriter: () => undefined,
    agentCommandScope: (kind) => kind + ":" + scope() + ":" + selected(),
    messageDrafts: new Map(), userID: "owned-user",
    agentCommandIds: { latest: () => undefined },
  });
  const dispatch = (counter) => (event) => { event?.preventDefault(); counter(v => v + 1); };
  const model = {
    ...presentation, conversation, agent,
    agentPresence: { present: () => true, closing: () => false },
    agentOpen: () => true, agentOverlay: () => false, dismissAgent: () => {},
    inboxSourceActive: () => false, setupVisible: () => false,
    conversationScope: scope, setConversationSelections: setSelections,
    assistantTicketID: () => ticketScope() ? ticketID : undefined,
    ticketList: () => [{ id: ticketID, title: "Original Ticket" }],
    selectedProject: () => ({ id: projectID, name: "Owned Project" }),
    selectedProjectID: () => projectID, selectedTicketID: () => ticketID,
    canDevelopProject: () => true, assistantPending: () => false,
    assistantContextLoading: () => false, pending: () => false,
    detail: () => undefined, workspaceView: () => "ticket",
    ticketWorkspaceReady: () => true, ticketWorkspaceStatus: () => "Ready",
    newConversation: dispatch(setCreates), setCodingWriter: () => {},
    restoredMessageScope: () => undefined,
    agentCommandScope: (kind) => kind + ":" + scope() + ":" + selected(),
    streamedAnswer: () => undefined, setError: () => {},
    bootstrap: { session: { user: { id: "owned-user" } } },
    stopAgent: dispatch(setStops), startAgent: dispatch(setCoding),
    promptAgent: dispatch(setCoding), implementTicket: dispatch(setCoding),
    sendConversationMessage: dispatch(setResearch),
    restoreMessageDraft: (element, key) => {
      const current = untrack(key);
      element.value = drafts.get(current) ?? "";
      element.addEventListener("input", () => drafts.set(current, element.value));
    },
    modelRelayConfigured: () => true, chosenCodingReasoning: () => undefined,
    blockersFor: () => [], conversationPlaceholder: () => "Ask about this Ticket…",
    nextInboxItem: () => undefined,
    ticketArtifactMode: () => "document",
    openTicketDocument: () => {},
    collapseTicketChat: () => {},
  };
  return <main class="factory-desktop agent-is-open" data-background="seaport-at-sunrise">
    <section class="workspace-window">
      <button onClick={() => setStopPending(true)}>Mark Stop unconfirmed</button>
      <button onClick={() => setWorking(true)}>Observe working Coding</button>
      <button onClick={() => setTicketScope(false)}>Open Project research</button>
      <button onClick={() => setReads(v => v + 1)}>Refresh saved state</button>
      <p>{"Research sends: " + research() + " · Coding sends: " + coding() +
        " · New contexts: " + creates() + " · Stops: " + stops() + " · Reads: " + reads()}</p>
    </section>
    <AssistantPanel model={model} surface="full" />
  </main>;
}
render(() => <Surface />, document.getElementById("root"));
`;
test.setTimeout(45_000);
test.beforeAll(async () => {
  server = await createServer({
    configFile: false,
    root: resolve("test/fixtures"),
    cacheDir: cacheDirectory,
    publicDir: resolve("apps/kabiro/public"),
    optimizeDeps: { entries: ["chat-collaboration.html"] },
    plugins: [
      {
        name: "owned-assistant-ownership-fixture",
        resolveId: (id) => (id === "/assistant-ownership.tsx" ? ownershipFixture : undefined),
        load: (id) => (id === ownershipFixture ? ownershipSource : undefined),
        configureServer(server) {
          server.middlewares.use(async (request, response, next) => {
            if (!request.url?.startsWith("/assistant-ownership.html")) return next();
            response.setHeader("Content-Type", "text/html");
            response.end(
              await server.transformIndexHtml(
                "/assistant-ownership.html",
                '<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="root"></div><script type="module" src="/assistant-ownership.tsx"></script></body></html>',
              ),
            );
          });
        },
      },
      factoryFixtureStart(),
      solid({ ssr: false }),
    ],
    server: { host: "127.0.0.1", port: 0 },
  });
  await server.listen();
  origin = fixtureValue(
    fixtureValue(server.resolvedUrls, "server.resolvedUrls").local[0],
    "server.resolvedUrls!.local[0]",
  ).replace(/\/$/, "");
  await mkdir(evidence, { recursive: true });
});
test.afterAll(async () => {
  await server?.close();
  await rm(cacheDirectory, { recursive: true, force: true });
});
test.beforeEach(async ({ page }) => {
  await mockFactoryFunctions(page, {
    writer: {
      status: async () =>
        writerViewSchema.parse({
          state: "agent",
          epoch: 1,
          canWrite: false,
          yours: false,
          commandID: null,
          actor: {
            kind: "agent",
            user: { id: "10000000-0000-4000-8000-000000000004", name: "Anna" },
            delegated: false,
            workState: "running",
          },
          requester: null,
        }),
    },
  });
});

for (const fresh of [false, true])
  test.describe(`${fresh ? "touch with fresh" : "keyboard with original"} Coding ownership`, () => {
    test.use({ hasTouch: fresh });
    test(`research chat identifies its separate ${fresh ? "fresh" : "original"} Coding owner without dispatch`, async ({
      page,
    }) => {
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      const role = { modelId: "owned-model", models: ["owned-model"], allowOverride: true };
      const rule = { models: role.models, allowOverride: role.allowOverride };
      const effective = {
        ...role,
        source: "system",
        lockedReason: null,
        ignoredReason: null,
        available: true,
      };
      await mockFactoryFunctions(page, {
        models: {
          inherited: async () =>
            inheritedModelSettingsView.parse({
              system: {
                version: 0,
                planningModelId: role.modelId,
                buildModelId: role.modelId,
                rules: { planning: rule, build: rule },
                source: "administrator",
                models: role.models,
                connection: { configured: true, host: null },
              },
              project: { version: 0, planning: role, build: role },
              personal: { version: 0, planningModelId: null, buildModelId: null },
              effective: { planning: effective, build: effective },
              projectEffective: { planning: effective, build: effective },
              canManageProject: false,
            }),
        },
        skills: {
          library: async () => ({
            sharedVersions: [],
            entries: [],
            choices: [],
            proposals: [],
            canManageProject: false,
            canManageSystem: false,
          }),
        },
      });
      await page.goto(`${origin}/assistant-ownership.html${fresh ? "?fresh" : ""}`);
      const panel = page.getByRole("complementary", { name: "Agent panel", exact: true });
      const heading = panel.getByRole("button", { name: "Conversation", exact: true });
      const draft = panel.getByRole("textbox", { name: "Message conversation", exact: true });
      const notice = panel.getByRole("status", { name: "Ticket implementation", exact: true });
      const editing = panel.getByRole("region", { name: "Ticket Workspace editing", exact: true });
      const counts = page.getByText(
        "Research sends: 0 · Coding sends: 0 · New contexts: 0 · Stops: 0 · Reads: 0",
        { exact: true },
      );
      await expect(heading).toContainText("What is this app?");
      await expect(notice).toContainText("Implementation in another conversation");
      await expect(notice).toContainText(fresh ? "Working" : "Starting");
      await expect(editing).toContainText("Shared across this Ticket's conversations");
      await expect(editing).toContainText("Agent working · requested by Anna");
      await expect(panel.getByRole("button", { name: "Stop coding", exact: true })).toHaveCount(0);
      await expect(
        panel.getByText("Implementing the approved Ticket.", { exact: true }),
      ).toHaveCount(0);
      await expect(counts).toBeVisible();
      await expect(panel.getByRole("alert")).toHaveCount(0);
      await draft.fill("Keep this research draft.");
      const openCoding = notice.getByRole("button", { name: "Open active Coding", exact: true });
      for (const width of [1440, 390]) {
        await page.setViewportSize({ width, height: 900 });
        await expect(openCoding).toBeInViewport();
        await expect(draft).toBeEnabled();
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
          width,
        );
        await page.screenshot({
          path: `${evidence}/ownership-${fresh ? "fresh" : "original"}-${width}.png`,
        });
      }
      if (fresh) {
        expect((await openCoding.boundingBox())?.height).toBeGreaterThanOrEqual(44);
        await openCoding.tap();
      } else {
        await openCoding.focus();
        await openCoding.press("Enter");
      }
      await expect(heading).toContainText(fresh ? "Fresh Coding" : "Original Ticket");
      await expect(
        panel.getByText("Implementing the approved Ticket.", { exact: true }),
      ).toBeVisible();
      await expect(panel.getByRole("button", { name: "Stop coding", exact: true })).toBeVisible();
      await expect(notice).toHaveCount(0);
      await expect(counts).toBeVisible();
      await chooseConversation(page, "10000000-0000-4000-8000-000000000005");
      await expect(draft).toHaveValue("Keep this research draft.");
      await draft.press("Enter");
      await expect(
        page.getByText(/Research sends: 1 · Coding sends: 0 · New contexts: 0 · Stops: 0/),
      ).toBeVisible();
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.getByRole("button", { name: "Observe working Coding", exact: true }).click();
      await expect(notice).toContainText("Working");
      await page.getByRole("button", { name: "Mark Stop unconfirmed", exact: true }).click();
      await expect(notice).toContainText("Stop unconfirmed");
      await mockFactoryFunctions(page, {
        writer: {
          status: async () =>
            writerViewSchema.parse({
              state: "agent",
              epoch: 1,
              canWrite: false,
              yours: false,
              commandID: null,
              stopPending: true,
              actor: null,
              requester: null,
            }),
        },
      });
      await expect(editing).toContainText("Agent Stop unconfirmed. Check Stop in this Ticket.");
      await page.getByRole("button", { name: "Refresh saved state", exact: true }).click();
      await expect(
        page.getByText(
          /Research sends: 1 · Coding sends: 0 · New contexts: 0 · Stops: 0 · Reads: 1/,
        ),
      ).toBeVisible();
      await page.getByRole("button", { name: "Open Project research", exact: true }).click();
      await expect(notice).toHaveCount(0);
      await expect(editing).toHaveCount(0);
      await expect(panel.getByRole("button", { name: "Stop coding", exact: true })).toHaveCount(0);
      expect(errors).toEqual([]);
    });
  });

test("chat creation lives in history; the compact header and long menu stay keyboard-accessible", async ({
  browser,
}) => {
  for (const touch of [false, true]) {
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      hasTouch: touch,
      reducedMotion: "reduce",
    });
    const page = await context.newPage();
    try {
      await mockFactoryFunctions(page, {
        writer: {
          status: async () =>
            writerViewSchema.parse({
              state: "human",
              epoch: 1,
              canWrite: true,
              yours: true,
              actor: null,
              requester: null,
              commandID: null,
            }),
        },
      });
      await page.goto(`${origin}/chat-collaboration.html?long`);
      const header = page.getByRole("region", { name: "Ticket conversations", exact: true });
      const title = header.getByRole("button", { name: "Conversation", exact: true });
      const menu = page.getByRole("menu", { name: "Conversation history", exact: true });
      const history = page.getByRole("dialog", { name: "Conversation history", exact: true });
      const create = menu.getByRole("menuitem", { name: "New chat", exact: true });
      const minimize = header.getByRole("button", { name: "Minimize Agent panel" });
      for (const width of [1440, 760, 390, 320]) {
        await page.setViewportSize({ width, height: 844 });
        await expect.poll(() => page.evaluate(() => innerWidth)).toBe(width);
        await page.evaluate(
          () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())),
        );
        await expect(header).toBeVisible();
        await expect(create).toBeHidden();
        await expect(header.locator(".conversation-switcher-row button")).toHaveCount(2);
        const bounds = await title.boundingBox();
        const close = await minimize.boundingBox();
        if (!bounds || !close) throw new Error("Chat header controls are missing");
        expect(Math.abs(bounds.y - close.y)).toBeLessThanOrEqual(6);
        expect(close.x + close.width).toBeLessThanOrEqual(width);
        expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBe(
          0,
        );
        if (touch) {
          expect(bounds.height).toBeGreaterThanOrEqual(44);
          for (const control of await page
            .locator(
              ".agent-activity-heading:visible, .activity-group-toggle:visible, .agent-message-actions .copy-feedback:visible",
            )
            .all())
            await expect(control).toHaveCSS("min-height", "44px");
          await title.tap();
        } else {
          await title.focus();
          await title.press("ArrowDown");
        }
        await expect(create).toBeVisible();
        await expect(header.getByRole("searchbox", { name: "Find conversation" })).toBeFocused();
        await page.keyboard.press("ArrowDown");
        await expect(menu.getByRole("menuitemradio").first()).toBeFocused();
        await page.keyboard.press("Home");
        await expect(create).toBeFocused();
        await expect(create).toBeInViewport({ ratio: 1 });
        await page.keyboard.press("ArrowDown");
        await expect(menu.getByRole("menuitemradio").first()).toBeFocused();
        await expect
          .poll(() => history.evaluate((node) => node.getBoundingClientRect().right))
          .toBeLessThanOrEqual(width);
        const menuBounds = await history.boundingBox();
        if (!menuBounds) throw new Error("Conversation history is missing");
        expect(menuBounds.x).toBeGreaterThanOrEqual(0);
        expect(menuBounds.x + menuBounds.width).toBeLessThanOrEqual(width);
        expect(menuBounds.y + menuBounds.height).toBeLessThanOrEqual(844);
        expect(Math.abs(menuBounds.y - bounds.y - bounds.height - 8)).toBeLessThanOrEqual(1);
        await page.screenshot({
          path: `${evidence}/history-${width}-${touch ? "touch" : "pointer"}.png`,
        });
        await page.keyboard.press("End");
        await expect(menu.getByRole("menuitem", { name: "Ask about this Project" })).toBeFocused();
        await page.keyboard.press("ArrowUp");
        const last = menu.getByRole("menuitemradio").last();
        await expect(last).toBeFocused();
        await expect(last).toBeInViewport({ ratio: 1 });
        await page.keyboard.press("Escape");
        await expect(title).toBeFocused();
        await expect(menu).toBeHidden();
        await expect(page.getByText("Opened activity: none · Fresh contexts: 0")).toBeAttached();
        await page.screenshot({
          path: `${evidence}/header-${width}-${touch ? "touch" : "pointer"}.png`,
        });
      }
    } finally {
      await context.close();
    }
  }
});

test("long history filters by name without creating or retargeting Coding", async ({ page }) => {
  await page.goto(`${origin}/chat-collaboration.html?long`);
  const title = page.getByRole("button", { name: "Conversation", exact: true });
  const history = page.getByRole("dialog", { name: "Conversation history", exact: true });
  const menu = history.getByRole("menu", { name: "Conversation history", exact: true });
  await title.click();
  const search = history.getByRole("searchbox", { name: "Find conversation" });
  await expect(search).toBeFocused();
  await search.fill("research 24");
  await expect(menu.getByRole("menuitemradio")).toHaveCount(1);
  await search.press("ArrowDown");
  await expect(
    menu.getByRole("menuitemradio", { name: "Research conversation 24 Research" }),
  ).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(history).toBeHidden();
  await expect(title).toBeFocused();
  await expect(title).toContainText("Research conversation 24");
  await title.click();
  await expect(search).toHaveValue("");
  await expect(
    menu.getByRole("menuitemradio", { name: "Fresh Coding Active Coding" }),
  ).toBeVisible();
  await search.fill("no such discussion");
  await expect(menu.getByRole("menuitemradio")).toHaveCount(0);
  await expect(history.getByRole("status")).toHaveText(
    "No matching conversations. Try another name.",
  );
  await search.press("ArrowDown");
  await expect(search).toBeFocused();
  await search.press("Escape");
  await expect(title).toBeFocused();
  await expect(page.getByText("Opened activity: none · Fresh contexts: 0")).toBeAttached();
  await page.setViewportSize({ width: 390, height: 844 });
  await title.click();
  await search.fill("coding");
  await expect(menu.getByRole("menuitemradio")).toHaveCount(1);
  await expect(menu.getByRole("menuitemradio")).toContainText("Active Coding");
  await page.screenshot({ path: `${evidence}/filtered-history-390.png` });
});

test("Skill selection is keyboard accessible and edits a draft without sending or enabling guidance", async ({
  page,
}) => {
  let reads = 0;
  await mockFactoryFunctions(page, {
    skills: {
      async invocations() {
        reads++;
        return {
          skills: [
            {
              id: "10000000-0000-4000-8000-000000000002",
              key: "review-ui",
              name: "Review the interface",
              description: "Inspect the current interface and its accessibility.",
            },
          ],
          conflicts: [],
        };
      },
    },
  });
  await page.goto(`${origin}/chat-collaboration.html`);
  await expect(page.getByText("Agent working · requested by Anna", { exact: true })).toBeVisible();
  const draft = page.getByRole("textbox", { name: "Message draft", exact: true });
  await draft.fill("Keep this draft /");
  await draft.press("End");
  await expect(page.getByRole("button", { name: "Choose a Skill for this message" })).toHaveCount(
    0,
  );
  const option = page.getByRole("option", { name: /Review the interface/ });
  await expect(option).toBeVisible();
  await expect(draft).toBeFocused();
  await draft.press("ArrowDown");
  await draft.press("Enter");
  await expect(draft).toHaveValue("Keep this draft /review-ui ");
  await expect(draft).toBeFocused();
  await expect(page.getByText("Messages sent: 0", { exact: true })).toBeAttached();
  expect(reads).toBe(1);
  await page.setViewportSize({ width: 390, height: 844 });
  await draft.press("/");
  await expect(option).toBeVisible();
  const box = await option.boundingBox();
  expect(fixtureValue(box, "box").x).toBeGreaterThanOrEqual(0);
  expect(fixtureValue(box, "box").x + fixtureValue(box, "box").width).toBeLessThanOrEqual(390);
  await page.screenshot({ path: `${evidence}/skills-narrow.png`, fullPage: true });
  await page.keyboard.press("Escape");
  await expect(option).not.toBeVisible();
  await expect(draft).toBeFocused();
});

test("slash suggestions filter at the caret and an unknown command does not send", async ({
  page,
}) => {
  await mockFactoryFunctions(page, {
    skills: {
      async invocations() {
        return {
          skills: [
            {
              id: "10000000-0000-4000-8000-000000000002",
              key: "review-ui",
              name: "Review the interface",
              description: "Inspect the interface.",
            },
            {
              id: "10000000-0000-4000-8000-000000000005",
              key: "write-tests",
              name: "Write regression tests",
              description: "Cover the current behavior.",
            },
          ],
          conflicts: [],
        };
      },
    },
  });
  await page.goto(`${origin}/chat-collaboration.html`);
  const draft = page.getByRole("textbox", { name: "Message draft", exact: true });
  const suggestions = page.getByRole("listbox", { name: "Available Skills" });
  await draft.fill("/");
  const options = suggestions.getByRole("option");
  await expect(options).toHaveCount(2);
  await options.first().hover();
  await draft.press("ArrowDown");
  await expect(options.nth(1)).toHaveAttribute("aria-selected", "true");
  await expect(options.first()).not.toHaveCSS(
    "background-color",
    await options.nth(1).evaluate((element) => getComputedStyle(element).backgroundColor),
  );
  await page.screenshot({ path: `${evidence}/slash-keyboard-selection.png`, fullPage: true });
  await draft.fill("Please /write");
  await expect(suggestions.getByRole("option")).toHaveCount(1);
  await expect(suggestions.getByRole("option")).toContainText("Write regression tests");
  await draft.press("Enter");
  await expect(draft).toHaveValue("Please /write-tests ");
  await draft.fill("Use /rev after this.");
  await draft.evaluate((element) => {
    (element as HTMLTextAreaElement).setSelectionRange(8, 8);
    element.dispatchEvent(new Event("select"));
  });
  await suggestions.getByRole("option", { name: /Review the interface/ }).click();
  await expect(draft).toHaveValue("Use /review-ui  after this.");
  await expect(draft).toBeFocused();
  await draft.fill("/unknown");
  await expect(page.getByText("No matching Skills.", { exact: true })).toBeVisible();
  await draft.press("Enter");
  await expect(page.getByText("Messages sent: 0", { exact: true })).toBeAttached();
  await draft.press("Tab");
  await expect(suggestions).not.toBeVisible();
});

test("human and Assistant messages copy their Markdown; tool calls have no copy action", async ({
  page,
  context,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.goto(`${origin}/chat-collaboration.html`);
  const human = page.getByRole("button", { name: "Copy user message", exact: true });
  await human.focus();
  await human.press("Enter");
  await expect(human).toHaveAttribute("data-feedback", "success");
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
    "Keep the **current layout**.",
  );
  const assistant = page.getByRole("button", { name: "Copy Assistant message", exact: true });
  await page.locator(".agent-message.assistant").hover();
  await assistant.click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
    "I will keep the layout and inspect the affected files.",
  );
  await expect(page.locator(".agent-activity .copy-feedback")).toHaveCount(0);
  await expect(page.locator(".copy-feedback")).toHaveCount(2);
  for (const button of [human, assistant]) {
    await expect(button.locator(".feedback-mark")).toBeHidden();
    await expect(button.locator(".copy-feedback-reserve")).toBeHidden();
    await expect(button.locator(".copy-feedback-label")).toBeVisible();
  }
});

test("Copy appears for the hovered or keyboard-focused message and stays available without hover on touch", async ({
  page,
  context,
  browser,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.goto(`${origin}/chat-collaboration.html`);
  const humanMessage = page.locator(".agent-message.user");
  const human = humanMessage.getByRole("button", { name: "Copy user message", exact: true });
  const assistant = page.getByRole("button", { name: "Copy Assistant message", exact: true });
  await page.mouse.move(700, 40);
  await expect(human).toHaveCSS("opacity", "0");
  await expect(assistant).toHaveCSS("opacity", "0");
  await humanMessage.hover();
  await expect(human).toHaveCSS("opacity", "1");
  await expect(assistant).toHaveCSS("opacity", "0");
  await page.mouse.move(700, 40);
  await human.focus();
  await expect(human).toHaveCSS("opacity", "1");
  await human.press("Enter");
  await expect(human).toHaveAttribute("data-feedback", "success");
  await page.getByRole("textbox", { name: "Message draft", exact: true }).focus();
  await expect(human).toHaveCSS("opacity", "1");
  await expect(human).toHaveAttribute("data-feedback", "idle");
  await expect(human).toHaveCSS("opacity", "0");
  await assistant.focus();
  await expect(assistant).toHaveCSS("opacity", "1");

  const touch = await browser.newContext({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    reducedMotion: "reduce",
    permissions: ["clipboard-read", "clipboard-write"],
  });
  try {
    const phone = await touch.newPage();
    await mockFactoryFunctions(phone, {
      writer: {
        status: async () =>
          writerViewSchema.parse({
            state: "unassigned",
            epoch: 1,
            canWrite: false,
            yours: false,
            commandID: null,
            actor: null,
            requester: null,
          }),
      },
    });
    await phone.goto(`${origin}/chat-collaboration.html`);
    const copy = phone.getByRole("button", { name: "Copy user message", exact: true });
    await expect(copy).toHaveCSS("opacity", "1");
    await expect(copy).toHaveCSS("min-height", "44px");
    await copy.tap();
    await expect(copy).toHaveAttribute("data-feedback", "success");
    expect(await phone.evaluate(() => navigator.clipboard.readText())).toBe(
      "Keep the **current layout**.",
    );
  } finally {
    await touch.close();
  }
});

test("chat copy failure keeps an actionable explanation without restoring duplicate chrome", async ({
  page,
}) => {
  await page.goto(`${origin}/chat-collaboration.html`);
  await page.evaluate(() =>
    Object.defineProperty(navigator.clipboard, "writeText", {
      configurable: true,
      value: async () => {
        throw new Error("Clipboard unavailable");
      },
    }),
  );
  const copy = page.getByRole("button", { name: "Copy user message", exact: true });
  await page.locator(".agent-message.user").hover();
  await copy.click();
  await expect(copy).toHaveAttribute("data-feedback", "error");
  await expect(copy).toHaveText("Copy failed", { useInnerText: true });
  await expect(copy.locator(".feedback-mark")).toBeHidden();
  await expect(
    page.getByRole("alert").filter({ hasText: "Select the text to copy manually" }),
  ).toBeVisible();
  await expect(page.getByText("Messages sent: 0", { exact: true })).toBeAttached();
});

test("Skill slash choices stay a compact scrolling list without explanatory chrome", async ({
  page,
}) => {
  const skills = Array.from({ length: 16 }, (_, index) => ({
    id: crypto.randomUUID(),
    key: `review-${index}`,
    name: `Review ${index + 1}`,
    description:
      "Inspect the current interface and explain the relevant edge cases without changing unrelated source or starting implementation.",
  }));
  await mockFactoryFunctions(page, {
    skills: { invocations: async () => ({ skills, conflicts: ["duplicate-key"] }) },
  });
  await page.goto(`${origin}/chat-collaboration.html`);
  const draft = page.getByRole("textbox", { name: "Message draft", exact: true });
  const suggestions = page.getByRole("listbox", { name: "Available Skills", exact: true });
  for (const width of [1440, 390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    await draft.fill("/");
    await expect(suggestions.getByRole("option")).toHaveCount(16);
    await expect(suggestions.locator(":scope > p, :scope > small")).toHaveCount(0);
    const layout = await suggestions.evaluate((element) => {
      const options = Array.from(element.querySelectorAll<HTMLButtonElement>('[role="option"]'));
      return {
        padding: getComputedStyle(element).padding,
        heights: options.map((option) => option.getBoundingClientRect().height),
        descriptions: options.map((option) => {
          const description = option.querySelector("span");
          if (!description) throw new Error("Missing Skill description");
          return {
            nowrap: getComputedStyle(description).whiteSpace,
            overflow: getComputedStyle(description).textOverflow,
          };
        }),
        scrolling: element.scrollHeight > element.clientHeight,
        height: element.getBoundingClientRect().height,
        right: element.getBoundingClientRect().right,
      };
    });
    expect(layout.padding).toBe("4px");
    for (const height of layout.heights) expect(height).toBe(44);
    for (const description of layout.descriptions)
      expect(description).toEqual({ nowrap: "nowrap", overflow: "ellipsis" });
    expect(layout.scrolling).toBe(true);
    expect(layout.height).toBeLessThanOrEqual(320);
    expect(layout.right).toBeLessThanOrEqual(width);
    await page.screenshot({ path: `${evidence}/slash-compact-${width}.png`, fullPage: true });
    await draft.press("End");
    await draft.press("ArrowUp");
    await expect(suggestions.getByRole("option").last()).toHaveAttribute("aria-selected", "true");
    await expect(suggestions.getByRole("option").last()).toBeInViewport();
    await draft.press("Tab");
    await expect(draft).toHaveValue("/review-15 ");
    await expect(draft).toBeFocused();
    await expect(suggestions).toBeHidden();
    await expect(page.getByText("Messages sent: 0", { exact: true })).toBeAttached();
  }
});

test("structured Assistant questions and proposals also copy without answering or starting work", async ({
  page,
  context,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.goto(`${origin}/chat-collaboration.html`);
  await page.getByRole("button", { name: "Show structured messages", exact: true }).click();
  await page.locator(".conversation-question").hover();
  await page
    .locator(".conversation-question")
    .getByRole("button", { name: "Copy Assistant message", exact: true })
    .click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
    "A clarification\n\nWhich scope should change?",
  );
  await page.locator(".conversation-requirement").hover();
  await page
    .locator(".conversation-requirement")
    .getByRole("button", { name: "Copy Assistant message", exact: true })
    .click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
    "Review the **requirements**.",
  );
  await expect(page.getByText("Messages sent: 0")).toBeAttached();
});

test("grouping keeps active work and failures visible and preserves disclosure on reconnect", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(`${origin}/chat-collaboration.html`);
  const group = page.getByRole("group", { name: "Grouped tool activity" });
  const toggle = group.getByRole("button", { name: /1 file read · 2 commands/ });
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(group.getByTitle("Read src/view.tsx", { exact: true })).not.toBeVisible();
  const command = group.locator("details").filter({ hasText: "Running view checks." });
  await command.locator("summary").click();
  await expect(command).toHaveAttribute("open", "");
  await expect(
    group.getByText("This is a shortened activity preview", { exact: false }),
  ).toBeVisible();
  await expect(group.locator("details.error")).toBeVisible();
  await page.getByRole("button", { name: "Complete command", exact: true }).click();
  await expect(command).toHaveAttribute("open", "");
  await expect(command).toBeVisible();
  await page.getByRole("button", { name: "Reconnect snapshot", exact: true }).click();
  await expect(command).toHaveAttribute("open", "");
  await toggle.focus();
  await toggle.press("Enter");
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(group.getByTitle("Read src/view.tsx", { exact: true })).toBeVisible();
  await page.screenshot({ path: `${evidence}/activities-desktop.png`, fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: `${evidence}/activities-narrow.png`, fullPage: true });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  expect(errors).toEqual([]);
});

test("confirmed Stop interrupts retained tool indicators without claiming a passing result", async ({
  page,
}) => {
  await page.goto(`${origin}/chat-collaboration.html`);
  const group = page.getByRole("group", { name: "Grouped tool activity" });
  const command = group.locator("details").filter({ hasText: "Running view checks." });
  await expect(command.locator("summary")).toContainText("Running");
  await expect(group.locator(".activity-group-state")).toHaveText("1 active · 1 failed");
  await command.locator("summary").click();
  await page.getByRole("button", { name: "Confirm Workspace Stop", exact: true }).click();
  await expect(command).toHaveClass("agent-activity interrupted");
  await expect(command.locator("summary")).toContainText("Interrupted");
  await expect(group.locator(".activity-group-state")).toHaveText("1 interrupted · 1 failed");
  await expect(command.getByRole("note").filter({ hasText: "Workspace stopped" })).toContainText(
    "not a successful check",
  );
  await expect(group.locator(".agent-activity.running, .agent-activity.streaming")).toHaveCount(0);
  await expect(command.locator(".activity-indicator")).toHaveCSS("animation-name", "none");
  await expect(group.locator("details.error")).toBeVisible();
  await page.getByRole("button", { name: "Reconnect snapshot", exact: true }).click();
  await expect(command).toHaveClass("agent-activity interrupted");
  await expect(command).toHaveAttribute("open", "");
  for (const width of [1440, 900, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await expect(command).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      width,
    );
    await page.screenshot({ path: `${evidence}/interrupted-${width}.png`, fullPage: true });
  }
});

test("conversation selection is observational and a fresh Coding context needs a settled-work confirmation", async ({
  page,
}) => {
  await page.goto(`${origin}/chat-collaboration.html`);
  await chooseConversation(page, "10000000-0000-4000-8000-000000000008");
  await expect(page.getByText("Opened activity: none · Fresh contexts: 0")).toBeVisible();
  await page.getByRole("button", { name: "Toggle busy Coding", exact: true }).click();
  await startNewConversation(page);
  await expect(page.getByRole("button", { name: "Conversation", exact: true })).toBeFocused();
  await expect(
    page.getByRole("button", { name: "Start fresh conversation", exact: true }),
  ).toBeDisabled();
  await expect(
    page.getByText("Finish the current work or use Stop and wait for confirmation first."),
  ).toBeVisible();
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(page.getByRole("button", { name: "Conversation", exact: true })).toBeFocused();
  await page.getByRole("button", { name: "Toggle busy Coding", exact: true }).click();
  await startNewConversation(page);
  await page.getByRole("button", { name: "Start fresh conversation", exact: true }).click();
  await expect(page.getByText("Opened activity: none · Fresh contexts: 1")).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await page.screenshot({ path: `${evidence}/conversation-controls-narrow.png` });
});

test("recorded file and diff navigation happens only on a deliberate action", async ({ page }) => {
  await page.goto(`${origin}/chat-collaboration.html`);
  await expect(page.getByText("Opened activity: none · Fresh contexts: 0")).toBeVisible();
  await page.locator(".activity-group-toggle").click();
  await page.locator("details.agent-activity").first().locator("summary").click();
  await page.getByRole("button", { name: "Open file in IDE", exact: true }).click();
  await expect(
    page.getByText("Opened activity: file src/view.tsx · Fresh contexts: 0"),
  ).toBeVisible();
  await page.getByRole("button", { name: "Open recorded diff", exact: true }).click();
  await expect(
    page.getByText("Opened activity: diff src/view.tsx · Fresh contexts: 0"),
  ).toBeVisible();
});

test("a human editing request is explicit and releasing editing warns about unsaved buffers", async ({
  page,
}) => {
  let yours = false;
  let requests = 0;
  const current = () => ({
    state: "human",
    epoch: 3,
    canWrite: yours,
    yours,
    commandID: null,
    actor: {
      kind: "human",
      user: { id: "10000000-0000-4000-8000-000000000004", name: "Anna" },
      delegated: false,
      workState: null,
    },
    requester: null,
    presence: { idle: false, secondsSinceEdit: 4, connected: true },
    requests:
      requests && !yours
        ? [
            {
              id: "10000000-0000-4000-8000-000000000005",
              requester: { id: "10000000-0000-4000-8000-000000000006", name: "You" },
              epoch: 3,
            },
          ]
        : [],
  });
  await mockFactoryFunctions(page, {
    writer: {
      status: async () => writerViewSchema.parse(current()),
      async request(_actor, _change, input) {
        expect(input.epoch).toBe(3);
        requests++;
        return writerViewSchema.parse(current());
      },
      async release(_actor, _change, input) {
        expect(input.epoch).toBe(3);
        return writerViewSchema.parse({
          ...current(),
          state: "unassigned",
          canWrite: false,
          yours: false,
          actor: null,
        });
      },
    },
  });
  await page.goto(`${origin}/chat-collaboration.html`);
  const writerActions = page.locator(".agent-writer-actions");
  await expect(writerActions).toHaveCSS("row-gap", "4px");
  await expect(writerActions).toHaveCSS("column-gap", "10px");
  await page.getByRole("button", { name: "Request editing", exact: true }).click();
  await expect(page.getByText("Editing requested", { exact: true })).toBeVisible();
  expect(requests).toBe(1);
  yours = true;
  await expect(page.getByRole("button", { name: "Release editing", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Release editing", exact: true }).click();
  await expect(page.getByText("Save your files first.", { exact: false })).toBeVisible();
  const confirmation = page.locator(".agent-editing-confirmation");
  await expect(confirmation).toHaveCSS("margin-top", "8px");
  await expect(confirmation.locator("p")).toHaveCSS("margin-bottom", "8px");
  await page.screenshot({ path: `${evidence}/editing-release-desktop.png`, fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: `${evidence}/editing-release-narrow.png`, fullPage: true });
  await page.getByRole("button", { name: "Confirm", exact: true }).click();
  await expect(page.getByText("Editing is available", { exact: true })).toBeVisible();
});
