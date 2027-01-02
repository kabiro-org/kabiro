import { describe, expect, test } from "bun:test";
import { createRoot, createSignal, flush } from "solid-js";
import type { TurnObservation } from "#domain/conversation";
import type { AgentView } from "../../agents/agent/contracts";
import type { ConversationView } from "../../agents/orchestrator/contracts";
import { buildPersonalThreadItems } from "../../coding/workspace/personal-coding-state";
import { attachmentCount } from "../../planning/attachments/composer";
import { createSettingsAction } from "../../shared/settings-action";
import { resolveChatHeaderIdentity } from "./assistant-presentation";
import { createComposerQueueStore, normalizeContextItems } from "./companion-context";
import {
  clearDraftText,
  conversationScopeKey,
  createConversationState,
  useDraftText,
} from "./conversation-state";
import {
  activeOrchestratorConversationId,
  type ChatTarget,
  defaultStageSlot,
  desktopSpaceLabel,
  isIslandSuppressed,
  isRunningProjectChange,
  resolveSmartFollowTarget,
  resolveStageDropAction,
  type StageDropAction,
  selectOpenTicketPills,
  sidebarDefaultRatio,
} from "./desktop-space-state";
import {
  buildAgentActivityStopped,
  buildAgentEmptyMessage,
  buildAgentHint,
  buildAgentNeedsStart,
} from "./kabiro-agent-state";
import {
  createProjectPanes,
  readStoredDesktopState,
  writeStoredDesktopState,
} from "./kabiro-window-state";
import { desktopQueryError } from "./reads";

const withRoot = <T>(fn: () => T): T =>
  createRoot((dispose) => {
    try {
      return fn();
    } finally {
      dispose();
    }
  });
const makeConv = (overrides: Record<string, unknown> = {}) =>
  ({ projectId: "p1", ticketId: null, entries: [], ...overrides }) as unknown as ConversationView;

async function runReactiveDesktopTest(script: string) {
  const child = Bun.spawn(
    [
      process.execPath,
      "--conditions=development",
      "--conditions=browser",
      "--no-env-file",
      "-e",
      script,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const [status, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  expect({ status, stderr }).toEqual({ status: 0, stderr: "" });
}

test.each(["success", "lifecycle-error", "delivery-error", "agent-error"])(
  "desktop refreshes existing scopes concurrently and propagates errors (%s)",
  async (kind) => {
    await runReactiveDesktopTest(`
      import assert from "node:assert/strict";
      import { mock } from "bun:test";
      import { createRoot } from "solid-js";
      const started = [], pending = [];
      const read = name => ({ data: () => undefined, error: () => ${JSON.stringify(kind)} === name + "-error" ? name : "", reload: () => { started.push(name); return new Promise(resolve => pending.push(resolve)); } });
      mock.module(${JSON.stringify(new URL("../realtime/reads.ts", import.meta.url).pathname)}, () => ({ createAsyncRead: () => read("agent") }));
      const { createDesktopReads } = await import(${JSON.stringify(new URL("./reads.ts", import.meta.url).pathname)});
      const { reads, dispose } = createRoot(dispose => ({ dispose, reads: createDesktopReads({ core: { lifecycleQuery: read("lifecycle"), deliveryQuery: read("delivery") }, agentState: {}, presentation: {} }) }));
      const refresh = reads.refreshLifecycleState();
      assert.deepEqual(started, ["lifecycle", "delivery", "agent", "agent"]);
      pending.forEach(resolve => resolve());
      ${kind === "success" ? "await refresh;" : `await assert.rejects(refresh, { message: ${JSON.stringify(kind.replace("-error", ""))} });`}
      dispose();
    `);
  },
);

test.each(["ticket", "delivery"])(
  "desktop %s dedupe keys include both resource and project",
  async (kind) => {
    await runReactiveDesktopTest(`
    import assert from "node:assert/strict";
    import { mock } from "bun:test";
    const options = [];
    mock.module(${JSON.stringify(new URL("../realtime/reads.ts", import.meta.url).pathname)}, () => ({ createAsyncRead: option => { options.push(option); return { data: () => undefined }; } }));
    const { createPrimaryDesktopQueries } = await import(${JSON.stringify(new URL("./reads.ts", import.meta.url).pathname)});
    createPrimaryDesktopQueries({ selectedProjectID: () => "p", selectedTicketID: () => "t", panes: {}, recordRecentTicket() {} });
    const key = options[${kind === "ticket" ? 0 : 2}].dedupeKey;
    const scope = { projectId: "p", ticketId: "t", changeId: "t" };
    assert.equal(key(scope), key({ ...scope }));
    assert.notEqual(key(scope), key({ ...scope, projectId: "other" }));
    assert.notEqual(key(scope), key({ ...scope, ticketId: "other", changeId: "other" }));
  `);
  },
);

test.each(["ticket", "session"])(
  "stream admission is reactive and owned by its %s scope",
  async (kind) => {
    await runReactiveDesktopTest(`
    import assert from "node:assert/strict";
    import { createMemo, createRoot, createSignal, flush } from "solid-js";
    import { createConversationState } from ${JSON.stringify(new URL("./conversation-state.ts", import.meta.url).pathname)};
    let state, active, scope, setScope;
    const dispose = createRoot(end => {
      [scope, setScope] = createSignal(${JSON.stringify(`${kind}:A`)});
      state = createConversationState({ scopeKey: scope, current: () => undefined, setCurrent() {} });
      active = createMemo(state.activeStreamTurnId); return end;
    });
      const stream = state.trackStream(new AbortController(), scope());
      flush(); assert.equal(state.hasActiveStream(), true); assert.equal(active(), undefined);
      stream.admit("turn-A"); flush(); assert.equal(active(), "turn-A");
      setScope(${JSON.stringify(`${kind}:B`)}); flush();
      assert.equal(active(), undefined); assert.equal(state.hasActiveStream(), false); assert.equal(state.isStreamingTurn("turn-A"), false);
      setScope(${JSON.stringify(`${kind}:A`)}); flush(); assert.equal(active(), "turn-A");
      stream.detach(); flush(); assert.equal(active(), undefined); dispose();
  `);
  },
);

test.each(["separate", "shared"])(
  "Agent snapshots/read ownership stays %s and bounded",
  async (ownership) => {
    await runReactiveDesktopTest(`
    import assert from "node:assert/strict";
    import { createRoot, createSignal, flush } from "solid-js";
    import { createKabiroAgentState } from ${JSON.stringify(new URL("./kabiro-agent-state.ts", import.meta.url).pathname)};
    import { createAssistantPresentation } from ${JSON.stringify(new URL("./assistant-presentation.ts", import.meta.url).pathname)};
    import { deriveTicketPhase } from ${JSON.stringify(new URL("../../planning/tickets/ticket-section-state.ts", import.meta.url).pathname)};
    let state, presentation, setChat, setTicket;
    const change = id => ({ id, projectId: "project", state: "active", headSha: "head" });
    const dispose = createRoot(end => {
      const [ticket, st] = createSignal("A"), [chat, sc] = createSignal(${JSON.stringify(ownership === "shared" ? "A" : "B")}); setChat = sc; setTicket = st;
      const c = { selectedProjectID: () => "project", selectedTicketID: ticket, assistantTicketID: chat,
        panes: { ide: () => undefined }, permissions: { canDevelopProject: () => true }, windowState: { desktopSpace: () => "ticket" },
        conversationState: { current: () => undefined }, board: { changeFor: change }, store: {} };
      state = createKabiroAgentState({ core: c, sessionUserID: () => "user" });
      presentation = createAssistantPresentation({ core: c, agentState: state }); return end;
    }); flush();
    const view = { state: "committed", messages: [{ id: "A-message", role: "assistant", text: "A", at: 1 }], messagesAvailable: true, sessionAvailable: true, runtimeConnected: true };
    state.publishAgentView("A", view);
    state.publishAgentView(${JSON.stringify(ownership === "shared" ? "A" : "B")}, { ...view, state: "working", messages: [{ id: "B-message", role: "tool", text: "B", at: 2 }] }); flush();
    const phase = deriveTicketPhase({ ticket: { id: "A", state: "in-progress" }, change: change("A"), delivery: { verificationState: "succeeded", reviewState: "passed" }, hasRequirement: true, canDevelop: true, buildInProgress: presentation.agentTurnBusy("A") });
    assert.equal(phase.stage, ${JSON.stringify(ownership === "shared" ? "building" : "review")}); assert.equal(phase.canDeliver, ${ownership === "separate"});
    if (${ownership === "separate"}) {
      assert.equal(state.agent("A").messages[0].text, "A"); assert.equal(presentation.agentTurnBusy("B"), true);
      const oldA = state.currentReadSignal("A"), oldB = state.currentReadSignal("B");
      state.publishAgentView("A", { ...view, state: "stopped" }); flush();
      assert.equal(oldA.aborted, true); assert.equal(oldB.aborted, false);
      state.publishAgentView("A", { ...view, state: "working" }, { readSignal: oldA }); flush(); assert.equal(state.agent("A").state, "stopped");
      state.publishAgentView("B", { ...view, messages: [], messagesAvailable: false }, { historyRequested: false, readSignal: oldB }); flush(); assert.equal(state.agent("B").messages[0].text, "B");
      setChat("C"); flush(); assert.equal(oldB.aborted, true); assert.equal(state.agentViewLoaded("B"), false);
      state.publishAgentView("B", view); flush(); assert.equal(state.agentViewLoaded("B"), false);
    }
    setTicket("D"); setChat("D"); flush(); assert.equal(state.agentViewLoaded("A"), false); dispose();
  `);
  },
);

test.each(["A", "B"])(
  "Ticket Stop explicitly targets %s while Chat B is pinned",
  async (changeID) => {
    await runReactiveDesktopTest(`
    import assert from "node:assert/strict";
    import { createChatCommands } from ${JSON.stringify(new URL("./conversation-commands.ts", import.meta.url).pathname)};
    const calls = [], published = [];
    globalThis.fetch = async (_url, init) => { calls.push(JSON.parse(init.body)); return Response.json({ result: { state: "stopped", messages: [] } }); };
    const commands = createChatCommands({ core: { assistantTicketID: () => "B", selectedProjectID: () => "project", changes: () => ["A", "B"].map(id => ({ id, projectId: "project" })), mutate: async run => { await run(); return { ok: true }; } },
      agentState: { publishAgentView: id => published.push(id) }, presentation: { threadChange: () => ({ id: "B" }) }, reads: {} });
    await commands.coding.stopAgent(${JSON.stringify(changeID)});
    assert.deepEqual(calls, [${JSON.stringify(changeID)}]); assert.deepEqual(published, [${JSON.stringify(changeID)}]);
  `);
  },
);

test("Agent reads share a matching Ticket/Chat and keep distinct targets separate", async () => {
  await runReactiveDesktopTest(`
    import assert from "node:assert/strict";
    import { mock } from "bun:test";
    const specs = [];
    mock.module(${JSON.stringify(new URL("../realtime/reads.ts", import.meta.url).pathname)}, () => ({ createAsyncRead(spec) { specs.push(spec); return { error: () => "", reload: async () => {} }; } }));
    const { createDesktopReads } = await import(${JSON.stringify(new URL("./reads.ts", import.meta.url).pathname)});
    let chat = "B", space = "board";
    createDesktopReads({ core: { selectedProjectID: () => "project", assistantTicketID: () => chat, windowState: { agentOpen: () => true, desktopSpace: () => space }, store: {} },
      presentation: { selectedChange: () => ({ id: "A" }), threadChange: () => ({ id: chat }) }, agentState: {} });
    assert.deepEqual(specs.map(s => s.scope()), [{ projectId: "project", agentId: "A", history: false }, { projectId: "project", agentId: "B", history: true }]);
    space = "ticket"; assert.deepEqual(specs.map(s => s.scope()), [{ projectId: "project", agentId: "A", history: true }, { projectId: "project", agentId: "B", history: true }]);
    chat = "A"; assert.deepEqual(specs.map(s => s.scope()), [{ projectId: "project", agentId: "A", history: true }, undefined]);
  `);
});

test.each(["success", "failure"])(
  "IDE/Preview preparation A cannot replace selected B on %s",
  async (outcome) => {
    await runReactiveDesktopTest(`
    import assert from "node:assert/strict";
    import { createRoot, createSignal, flush } from "solid-js";
    import { mock } from "bun:test";
    mock.module("@solidjs/web/jsx-dev-runtime", () => ({ jsxDEV() {}, Fragment() {} }));
    mock.module("@solidjs/web/jsx-runtime", () => ({ jsx() {}, jsxs() {}, Fragment() {} }));
    mock.module(${JSON.stringify(new URL("../ui/select.tsx", import.meta.url).pathname)}, () => ({ ChoiceSelect() {} }));
    mock.module(${JSON.stringify(new URL("./thread-switcher.tsx", import.meta.url).pathname)}, () => ({ CompanionCollapsedPill() {} }));
    mock.module(${JSON.stringify(new URL("./window-header.tsx", import.meta.url).pathname)}, () => ({ WindowHeader() {} }));
    mock.module(${JSON.stringify(new URL("../ui/workspace-chrome.tsx", import.meta.url).pathname)}, () => ({ StageWindowDragContext() {} }));
    mock.module(${JSON.stringify(new URL("../../coding/ide/ide-chrome.tsx", import.meta.url).pathname)}, () => ({ IDEChromeCenterPill() {}, IDEChromeLayoutToggles() {} }));
    const { createRuntimeNavigation } = await import(${JSON.stringify(new URL("./desktop-runtime-panes.tsx", import.meta.url).pathname)});
     const gates = new Map(); const errors = []; const store = {};
    globalThis.fetch = async (url, init) => {
      const key = JSON.parse(init.body); const id = typeof key === "string" ? key : key.id;
      const gate = Promise.withResolvers(); gates.set(id, gate); return gate.promise;
    };
    let navigation, ide, preview;
    const dispose = createRoot(end => {
      const [i, si] = createSignal(), [p, sp] = createSignal(); ide = i; preview = p;
      navigation = createRuntimeNavigation({
        core: { selectedProjectID: () => "project", permissions: { canDevelopProject: () => true }, changes: () => ["A", "B"].map(id => ({ id })), store, setStore: run => run(store),
          panes: { ide: i, preview: p, personalWorkspaceID: () => undefined, setIDE: si, setPreview: sp },
          mutate: async (run, owns) => { try { await run(); return { ok: true }; } catch(e) { if (owns()) errors.push(e.message); return { ok: false }; } } },
        agentState: { ideTargets: () => ["A", "B"].map(id => ({ tabID: "ide:" + id, label: id, changeId: id })) }, presentation: { selectedChange: () => ({ id: "A" }) }, nav: { openPane() {} }, reads: { async refreshLifecycleState() {} },
      }); return end;
    });
    const respond = value => Response.json({ result: value });
    for (const pane of ["ide", "preview"]) {
      const open = pane === "ide" ? navigation.openIDETarget : navigation.openPreviewTarget;
      const a = open({ tabID: pane + ":A", label: "A", ...(pane === "ide" ? { workspaceId: "A" } : { projectId: "A" }) }); flush();
      const b = open({ tabID: pane + ":B", label: "B", ...(pane === "ide" ? { workspaceId: "B" } : { projectId: "B" }) }); flush();
      gates.get("B").resolve(respond(pane === "ide" ? { workspaceID: "workspace-B" } : { id: "attempt-B" })); await b; flush();
      ${outcome === "failure" ? 'gates.get("A").reject(new Error("stale A"));' : 'gates.get("A").resolve(respond(pane === "ide" ? { workspaceID: "workspace-A" } : { id: "attempt-A" }));'}
      await a; flush(); const current = pane === "ide" ? ide() : preview();
      assert.equal(current.id, pane + ":B"); assert.equal(current.preparationFailure, undefined);
      assert.equal(pane === "ide" ? current.workspaceID : current.attemptID, pane === "ide" ? "workspace-B" : "attempt-B");
    }
    const openingB = navigation.openChatActivity("B", { activity: { navigation: { path: "src/B.ts", line: 7 } } }, "file"); flush();
    gates.get("B").resolve(respond({ workspaceID: "workspace-B" })); await openingB; flush();
    assert.equal(ide().changeID, "B"); assert.equal(store.ideNavigation.workspaceID, "workspace-B"); assert.equal(store.ideNavigation.path, "src/B.ts");
    const openingWikiFile = navigation.openIDEFile("/docs/architecture.md", 12); flush();
    gates.get("project").resolve(respond({ workspaceID: "workspace-personal" })); await openingWikiFile; flush();
    assert.equal(ide().workspaceID, "workspace-personal"); assert.equal(store.ideNavigation.workspaceID, "workspace-personal"); assert.equal(store.ideNavigation.path, "docs/architecture.md"); assert.equal(store.ideNavigation.line, 12);
    assert.deepEqual(errors, []); dispose();
  `);
  },
);

test.each([
  ["build", "success"],
  ["build", "failure"],
  ["plan", "success"],
  ["plan", "failure"],
] as const)(
  "Island %s sends explicit B before selection flush and fences %s",
  async (mode, outcome) => {
    await runReactiveDesktopTest(`
    import assert from "node:assert/strict";
    import { createRoot, createSignal, createStore, flush } from "solid-js";
    import { createChatCommands, conversationCommandTarget } from ${JSON.stringify(new URL("./conversation-commands.ts", import.meta.url).pathname)};
    import { conversationScopeKey, createConversationState, useDraftText } from ${JSON.stringify(new URL("./conversation-state.ts", import.meta.url).pathname)};
    const gate = Promise.withResolvers(), calls = [], errors = [], published = [];
    globalThis.document = { hidden: false };
    globalThis.fetch = async (url, init) => { calls.push(JSON.parse(init.body)); return gate.promise; };
    let c, commands, draft, setDraft, admission = 0;
    const dispose = createRoot(end => {
      const [store, setStore] = createStore({ chatTarget: { kind: "ticket", ticketID: "A" }, session: { kind: "latest" } });
      const [view, setView] = createSignal();
      c = { store, setStore, selectedProjectID: () => "project", assistantTicketID: () => store.chatTarget.ticketID, isDisposed: () => false,
        changes: () => ["A", "B", "C"].map(id => ({ id, projectId: "project", state: "active" })),
        conversationScopeKey: () => conversationScopeKey("project", store.chatTarget.ticketID),
        studio: { clearPinnedContextItems() {}, pinnedContextItems: () => [] },
        mutate: async (run, owns) => { try { await run(); return { ok: true }; } catch(e) { if (owns()) errors.push(e.message); return { ok: false }; } },
      };
      c.conversationState = createConversationState({ scopeKey: c.conversationScopeKey, current: view, setCurrent: setView });
      [draft, setDraft] = useDraftText(() => "draft:" + c.assistantTicketID());
      commands = createChatCommands({ core: c, agentState: { agentCommandScope: (_kind, id) => "draft:" + id, publishAgentView: (id) => published.push(id) }, presentation: {}, reads: {} });
      return end;
    });
    const target = conversationCommandTarget(c, "B");
    setDraft(${JSON.stringify(mode === "build" ? "Build B" : "Plan B")}); flush();
    c.setStore(s => { s.chatTarget = { kind: "ticket", ticketID: "B" }; });
    assert.equal(c.assistantTicketID(), "A");
    const sending = ${mode === "build" ? 'commands.coding.sendBuildText(target, "Build B", () => admission++, { draftScope: "draft:A" })' : 'commands.conversation.sendProjectMessage(target, "Plan B", undefined, undefined, () => admission++, { prevDraftScope: "draft:A" })'};
    assert.equal(${mode === "build" ? "calls[0].id" : "calls[0].input.ticketId"}, "B"); flush();
    c.setStore(s => { s.chatTarget = { kind: "ticket", ticketID: "C" }; }); flush();
    setDraft("unsent C"); flush();
    ${outcome === "failure" ? 'gate.reject(new Error("B failed late"));' : mode === "build" ? 'gate.resolve(Response.json({ result: { state: "working", messages: [] } }));' : 'gate.resolve(new Response([{ type: "admitted", turnId: "turn-B" }, { type: "complete", conversation: { id: "conversation-B", ticketId: "B", entries: [], turn: { id: "turn-B", state: "completed" } } }].map(d => JSON.stringify({d}) + "\\n").join(""), { headers: { "content-type": "application/x-ndjson" } }));'}
    assert.equal(await sending, ${outcome === "success"}); flush();
    assert.deepEqual(errors, []); assert.deepEqual(published, []); assert.equal(admission, 0); assert.equal(c.assistantTicketID(), "C"); assert.equal(draft(), "unsent C");
    c.setStore(s => { s.chatTarget = { kind: "ticket", ticketID: "A" }; }); flush();
    assert.equal(draft(), ${JSON.stringify(outcome === "success" ? "" : mode === "build" ? "Build B" : "Plan B")}); dispose();
  `);
  },
);

describe("desktop state", () => {
  test("compiled transcript accessors preserve card identity across history updates", async () => {
    const source = `
      import assert from "node:assert/strict";
      import { createMemo, createRoot, createSignal, flatten, flush, Match, Switch } from "solid-js";
      let mounts = 0;
      function Card(p) { return { local: ++mounts, get text() { return p.entry.body; }, get grouped() { return p.grouped; } }; }
      const { view, setRow, dispose } = createRoot(dispose => {
        const [row, setRow] = createSignal({ kind: "conversation", entry: { id: "Q", body: "before" }, grouped: false });
        const p = { renderEntry: (entry, grouped) => <Card entry={entry()} grouped={grouped()} /> };
        const output = <Switch><Match when={row().kind === "conversation"}>{() => p.renderEntry(() => row().entry, () => row().grouped)}</Match></Switch>;
        return { view: createMemo(() => flatten(output)), setRow, dispose };
      });
      try {
        const before = view(); assert.equal(before.text, "before"); assert.equal(mounts, 1); before.local = 42;
        setRow({ kind: "conversation", entry: { id: "Q", body: "after" }, grouped: true }); flush();
        const after = view(); assert.equal(after, before); assert.equal(after.text, "after"); assert.equal(after.grouped, true); assert.equal(after.local, 42); assert.equal(mounts, 1);
      } finally { dispose(); }
    `;
    await runReactiveDesktopTest(`
      import { transform } from "@solidjs/compiler";
      const { code } = transform(${JSON.stringify(source)}, { filename: "transcript-regression.tsx", generate: "dom" });
      await import("data:text/javascript;base64," + Buffer.from(code).toString("base64"));
    `);
  });

  test.each([
    ["answer", "entry"],
    ["answer", "turn"],
    ["answer", "newer-turn"],
    ["planning-intent", "entry"],
    ["planning-intent", "turn"],
    ["planning-intent", "newer-turn"],
  ] as const)(
    "lost ACK for %s recovers through %s without an optimistic user bubble",
    async (kind, match) => {
      await runReactiveDesktopTest(`
      import assert from "node:assert/strict";
      import { createRoot, createSignal, flush } from "solid-js";
      import { createConversationCommandOwner } from ${JSON.stringify(new URL("./conversation-commands.ts", import.meta.url).pathname)};
      import { createConversationState } from ${JSON.stringify(new URL("./conversation-state.ts", import.meta.url).pathname)};
      const calls = [], results = [], errors = []; let commandId, owner, state;
      globalThis.fetch = async (url, init) => {
        calls.push(String(url));
        if (String(url).includes("getConversation")) return Response.json({ result: { id: "conversation-A", ticketId: "A", entries: ${match === "turn" ? "[]" : '[{ id: "saved", payload: { commandId }, kind: "answer" }]'}, turn: { id: ${JSON.stringify(match === "newer-turn" ? "newer-turn" : "turn-A")}, commandId: ${match === "turn" ? "commandId" : '"other-command"'}, state: "completed" } } });
        commandId = JSON.parse(init.body).input.commandId;
        return new Response(JSON.stringify({ d: { type: "admitted", turnId: "turn-A" } }) + "\\n", { headers: { "content-type": "application/x-ndjson" } });
      };
      const dispose = createRoot(end => {
        const [view, setView] = createSignal(); state = createConversationState({ scopeKey: () => "A", current: view, setCurrent: setView });
        owner = createConversationCommandOwner({ convState: state, onError: e => errors.push(e), onResult: (_v, id) => { results.push(id); } }); return end;
      });
      const target = { projectID: "project", ticketID: "A", scopeKey: "A" };
      await ${kind === "answer" ? 'owner.answer(target, "question-A", { selectedOptionIds: ["yes"], customText: "" }, { isCurrent: () => true })' : 'owner.send(target, "Interview", { intent: "requirements-interview", isCurrent: () => true })'};
      flush(); assert.equal(calls.length, 2); assert.deepEqual(results, ["turn-A"]); ${match === "turn" ? 'assert.deepEqual(errors, [""]);' : "assert.equal(errors.length, 1); assert.ok(errors[0]);"} assert.deepEqual(state.provisionalUserMessages(), []); dispose();
    `);
    },
  );

  test.each(["desktop", "standalone"])(
    "%s shares admission, draft clearing, and lost-ACK recovery without resending",
    async (host) => {
      await runReactiveDesktopTest(`
      import assert from "node:assert/strict";
      import { mock } from "bun:test";
      import { createRoot, createSignal, flush } from "solid-js";
      mock.module(${JSON.stringify(new URL("./reads.ts", import.meta.url).pathname)}, () => ({ createConversationRead() {
        const [data, mutate] = createSignal({ id: "conversation-A", ticketId: "A", entries: [] });
        return { data, mutate, error: () => "", loading: () => false };
      } }));
      const { createConversationCommandOwner, createStandaloneConversation, conversationDraftAdmission } = await import(${JSON.stringify(new URL("./conversation-commands.ts", import.meta.url).pathname)});
      const { createConversationState, useDraftText, conversationScopeKey } = await import(${JSON.stringify(new URL("./conversation-state.ts", import.meta.url).pathname)});
      const scope = conversationScopeKey("project", "A"), target = { projectID: "project", ticketID: "A", scopeKey: scope };
      let state, send, draft, setDraft, admissions = 0; const errors = [], calls = []; let commandId;
      const saved = () => ({ id: "conversation-A", ticketId: "A", entries: [{ id: "user-A", kind: "user-message", actor: "user", payload: { commandId }, body: "hello", ordinal: 1, createdAt: "2026-01-01T00:00:00Z" }], turn: { id: "turn-A", commandId, state: "completed" } });
      globalThis.fetch = async (url, init) => {
        calls.push(url); const input = JSON.parse(init.body);
        if (String(url).includes("sendConversationMessage")) { commandId = input.input.commandId; throw new Error("Lost ACK"); }
        return Response.json({ result: saved() });
      };
      const dispose = createRoot(end => {
        [draft, setDraft] = useDraftText(() => scope);
        ${host === "standalone" ? `const conv = createStandaloneConversation({ projectID: () => "project", target: () => ({ kind: "ticket", ticketID: "A" }), onAdmittedSend: () => admissions++, onSessionCreated() {}, onSessionsChanged() {} }); state = conv.convState; send = () => conv.send("hello");` : `const [view, setView] = createSignal(); state = createConversationState({ scopeKey: () => scope, current: view, setCurrent: setView }); const owner = createConversationCommandOwner({ convState: state, onError: e => errors.push(e) }); send = () => owner.send(target, "hello", { isCurrent: () => true, clearDraft: conversationDraftAdmission("hello", [scope], () => admissions++) });`}
        return end;
      }); flush(); setDraft("hello"); flush(); await send(); flush();
      assert.equal(calls.filter(url => String(url).includes("sendConversationMessage")).length, 1);
      assert.equal(calls.filter(url => String(url).includes("getConversation")).length, 1);
      assert.equal(state.current().entries[0].id, "user-A"); assert.equal(draft(), ""); assert.equal(admissions, 1); assert.deepEqual(state.provisionalUserMessages(), []);
      setDraft("hello"); flush();
      const clear = conversationDraftAdmission("hello", [scope], () => admissions++); setDraft("hello"); flush(); clear(); flush(); assert.equal(draft(), "hello"); assert.equal(admissions, 1);
      dispose();
    `);
    },
  );

  test.each(["answer", "stop"])(
    "shared owner %s preserves its captured target",
    async (command) => {
      await runReactiveDesktopTest(`
      import assert from "node:assert/strict";
      import { createRoot, createSignal, flush } from "solid-js";
      import { createConversationCommandOwner } from ${JSON.stringify(new URL("./conversation-commands.ts", import.meta.url).pathname)};
      import { createConversationState } from ${JSON.stringify(new URL("./conversation-state.ts", import.meta.url).pathname)};
      let owner, state, setScope; const calls = [], gate = Promise.withResolvers();
      globalThis.fetch = async (url, init) => { calls.push({ url, body: JSON.parse(init.body) }); return gate.promise; };
      const dispose = createRoot(end => { const [scope, ss] = createSignal("A"), [view, sv] = createSignal({ id: "A", entries: [], turn: { id: "turn-A", state: "running" } }); setScope = ss;
        state = createConversationState({ scopeKey: scope, current: view, setCurrent: sv }); owner = createConversationCommandOwner({ convState: state, onError() {} }); return end; });
      const target = { projectID: "project", scopeKey: "A", ticketID: "A" };
      const request = ${command === "answer" ? 'owner.answer(target, "question-A", { selectedOptionIds: ["yes"], customText: "" }, { isCurrent: () => state.scopeKey() === "A" })' : 'owner.stop(target, () => state.scopeKey() === "A")'};
      setScope("B"); flush();
      const value = { id: "conversation-A", ticketId: "A", entries: [] };
      gate.resolve(${command === "answer" ? 'new Response([{ type: "admitted", turnId: "turn-A" }, { type: "complete", conversation: value }].map(d => JSON.stringify({d}) + "\\n").join(""), { headers: { "content-type": "application/x-ndjson" } })' : "Response.json({ result: value })"});
      await request; flush(); assert.equal(calls.length, 1); assert.equal(calls[0].body.input.ticketId, "A");
      assert.notEqual(state.current()?.id, "conversation-A"); dispose();
    `);
    },
  );

  test.each(["answered", "superseded", "mixed-build"])(
    "shared transcript projects %s history",
    async (scenario) => {
      await runReactiveDesktopTest(`
      import assert from "node:assert/strict";
      import { projectConversationTimeline } from ${JSON.stringify(new URL("./assistant-presentation.ts", import.meta.url).pathname)};
      import { indexInterviewAnswers } from ${JSON.stringify(new URL("./conversation-state.ts", import.meta.url).pathname)};
      const entry = (id, ordinal, kind, extra = {}) => ({ id, ordinal, kind, actor: "assistant", body: id, payload: {}, createdAt: new Date(ordinal * 1000).toISOString(), ...extra });
      const q = entry("question", 1, "question"), answer = entry("answer", 2, "answer", { inReplyToEntryId: "question" });
      const entries = ${scenario === "answered" ? "[q, answer]" : scenario === "superseded" ? '[q, entry("new-question", 2, "question")]' : '[entry("user", 1, "user-message", { actor: "user", payload: { commandId: "same" } }), entry("reply", 3, "assistant-message")]'};
      const messages = ${scenario === "mixed-build" ? '[{ id: "duplicate", role: "user", text: "user", commandId: "same", at: 1 }, { id: "build", role: "assistant", text: "building", at: 2 }]' : "[]"};
      const items = projectConversationTimeline(entries, messages);
      assert.deepEqual(items.map(item => item.id), ${JSON.stringify(scenario === "answered" ? ["question"] : scenario === "superseded" ? ["new-question"] : ["user", "change-agent:build", "reply"])});
      ${scenario === "answered" ? 'assert.equal(indexInterviewAnswers(entries).get("question").summary, "answer");' : ""}
    `);
    },
  );

  test.each(["ticket", "latest"])(
    "%s admission/completion retain a retyped draft and its new context",
    async (kind) => {
      await runReactiveDesktopTest(`
      import assert from "node:assert/strict";
      import { createRoot, createSignal, createStore, flush } from "solid-js";
      import { createChatCommands, conversationCommandTarget } from ${JSON.stringify(new URL("./conversation-commands.ts", import.meta.url).pathname)};
      import { conversationScopeKey, createConversationState, useDraftText } from ${JSON.stringify(new URL("./conversation-state.ts", import.meta.url).pathname)};
      let c, commands, draft, setDraft, pins, setPins, stream; let cleared = 0; const calls = [];
      const turn = async () => { await new Promise(setImmediate); flush(); };
      globalThis.document = { hidden: false };
      globalThis.fetch = async (url, init) => {
        calls.push(JSON.parse(init.body));
        return new Response(new ReadableStream({ start(ctrl) { stream = ctrl; } }), { headers: { "content-type": "application/x-ndjson" } });
      };
      const dispose = createRoot(end => {
        const [store, setStore] = createStore({ chatTarget: ${kind === "ticket" ? '{ kind: "ticket", ticketID: "A" }' : '{ kind: "orchestrator" }'}, session: { kind: "latest" } });
        const [view, setView] = createSignal({ id: "conversation-A", ticketId: ${kind === "ticket" ? '"A"' : "null"}, entries: [] });
        [pins, setPins] = createSignal([{ kind: "file", id: "old.ts", label: "Old" }]);
        c = { store, setStore, selectedProjectID: () => "project", assistantTicketID: () => store.chatTarget.ticketID, isDisposed: () => false,
          conversationScopeKey: () => conversationScopeKey("project", store.chatTarget.ticketID, store.session.kind === "session" ? store.session.id : undefined),
          windowState: { desktopSpace: () => "ticket" }, studio: { pinnedContextItems: pins, activeContextItem: () => undefined, clearPinnedContextItems() { cleared++; setPins([]); } },
          mutate: async (run) => { await run(); return { ok: true }; }, reloadSessions() {},
        };
        c.conversationState = createConversationState({ scopeKey: c.conversationScopeKey, current: view, setCurrent: setView });
        const agentState = { agentCommandScope: (_kind, id) => "draft:" + id };
        [draft, setDraft] = useDraftText(() => agentState.agentCommandScope("project-message", c.assistantTicketID() ?? (store.session.kind === "session" ? store.session.id : null)));
        commands = createChatCommands({ core: c, agentState, presentation: {}, reads: { async refreshConversation() {}, async refreshTicketDetail() {} } }); return end;
      });
      setDraft("repeat"); flush();
      const target = conversationCommandTarget(c, c.assistantTicketID());
      const sending = commands.conversation.sendProjectMessage(target, "repeat"); await turn();
      assert.equal(calls[0].input.${kind === "ticket" ? "ticketId" : "conversationId"}, ${JSON.stringify(kind === "ticket" ? "A" : "conversation-A")});
      const emit = d => stream.enqueue(new TextEncoder().encode(JSON.stringify({d}) + "\\n"));
      emit({ type: "admitted", turnId: "turn-A" }); await turn(); assert.equal(draft(), ""); assert.equal(cleared, 1);
      setDraft("repeat"); setPins([{ kind: "file", id: "new.ts", label: "New" }]); flush();
      emit({ type: "complete", conversation: { id: "conversation-A", ticketId: ${kind === "ticket" ? '"A"' : "null"}, entries: [], turn: { id: "turn-A", state: "completed" } } });
      await sending; await turn(); assert.equal(draft(), "repeat"); assert.equal(pins()[0].id, "new.ts"); assert.equal(cleared, 1); dispose();
    `);
    },
  );

  test.each([
    [["ticket failed", ""], "ticket failed"],
    [["", "conversation failed"], "conversation failed"],
    [["ticket failed", "conversation failed"], "ticket failed"],
    [["", ""], ""],
  ])("sync errors follow all active queries: %j", (errors, expected) => {
    withRoot(() => {
      const [first, setFirst] = createSignal(errors[0] ?? "");
      const [second, setSecond] = createSignal(errors[1] ?? "");
      const queries = [{ error: first }, { error: second }];
      expect(desktopQueryError(queries)).toBe(expected);
      setFirst("");
      flush();
      expect(desktopQueryError(queries)).toBe(errors[1] ?? "");
      setSecond("");
      flush();
      expect(desktopQueryError(queries)).toBe("");
    });
  });
  test("conversation-state scopes, provisional messages, streams, and cleanup", () => {
    withRoot(() => {
      const [project, setProject] = createSignal<string | undefined>("p1");
      const [ticket, setTicket] = createSignal<string | undefined>(undefined);
      const [view, setView] = createSignal<ConversationView | undefined>(undefined);
      const scopeKey = () => conversationScopeKey(project(), ticket());
      const state = createConversationState({
        scopeKey,
        current: view,
        setCurrent: setView,
      });
      const projView = makeConv();
      state.publish(projView);
      expect(state.current()).toEqual(projView);

      setTicket("t1");
      flush();
      expect(scopeKey()).toBe("assistant:p1:t1:original");
      const ticketView = makeConv({ ticketId: "t1" });
      state.publish(ticketView);
      expect(state.current()).toEqual(ticketView);

      const scope = scopeKey();
      state.publishProvisionalUserMessage(scope, {
        commandId: "c1",
        text: "Hi",
        createdAt: "2026-01-01T00:00:00Z",
        state: "sending",
      });
      state.markProvisionalUserMessageFailed(scope, "c1");
      expect(state.provisionalUserMessages()[0]?.state).toBe("failed");

      const ac = new AbortController();
      const stream = state.trackStream(ac, scope);
      stream.admit("turn-1");
      state.publishProvisional(scope, "turn-1", "Draft");
      state.publishProgress(scope, "turn-1", { phase: "searching", completedLookups: 2 });
      expect([
        state.isStreamingTurn("turn-1"),
        state.provisional()?.text,
        state.liveProgress()?.phase,
      ]).toEqual([true, "Draft", "searching"]);

      state.publish(makeConv({ turn: { id: "turn-1", state: "completed", commandId: "c1" } }));
      expect([ac.signal.aborted, state.provisional(), state.liveProgress()]).toEqual([
        true,
        undefined,
        undefined,
      ]);
      stream.detach();
      setProject("p2");
      flush();
      expect(scopeKey()).toBe("assistant:p2:t1:original");
    });
  });

  test("agent hints and command fencing", async () => {
    const loaded: AgentView = {
      state: "working",
      messagesAvailable: true,
      sessionAvailable: true,
      runtimeConnected: true,
      messages: [{ id: "o", role: "assistant", text: "out", at: 1 }],
    };
    const reviewTurn: TurnObservation = {
      id: "1",
      commandId: "1",
      state: "running",
      engine: "opencode",
      mode: "build",
      modelId: "m",
      skills: [],
      purpose: "review",
    };
    expect(
      buildAgentActivityStopped({ ...loaded, state: "stopped", runtimeState: "stopped" }),
    ).toBe(true);
    expect(buildAgentHint({ ...loaded, turn: reviewTurn })).toContain("Product code is read-only");
    expect(buildAgentEmptyMessage({ ...loaded, turn: reviewTurn })).toContain("Auto-review");
    expect([
      buildAgentNeedsStart({ ...loaded, state: "stopped", sessionAvailable: false }),
      buildAgentNeedsStart({
        ...loaded,
        state: "failed",
        turn: { ...reviewTurn, state: "failed" },
      }),
    ]).toEqual([true, false]);

    await withRoot(async () => {
      let context = "a";
      const cmds = createSettingsAction({ scope: () => context });
      const d = Promise.withResolvers<string>();
      const p = cmds.mutate(() => d.promise);
      context = "b";
      d.reject(new Error("stale"));
      expect([await p, cmds.error()]).toEqual([{ ok: false }, ""]);
    });
  });

  test.each([
    ["board", undefined, false],
    ["board", "preview", false],
    ["board", "ide", true],
    ["knowledge", "ide", true],
    ["ticket", "ide", true],
    ["ide", undefined, true],
    ["ide", "board", true],
    ["settings", undefined, true],
    ["trash", undefined, true],
  ] as const)("island suppression for %s beside %s", (space, beside, suppressed) => {
    expect(isIslandSuppressed(space, beside)).toBe(suppressed);
  });

  test.each([
    [
      "split beside IDE dragged left puts IDE left",
      {
        payload: { kind: "window" as const, region: "ide" as const },
        zone: "left" as const,
        space: "board" as const,
        beside: "ide" as const,
      },
      { kind: "set-beside-side", besideSide: "left" },
    ],
    [
      "split beside IDE dragged right puts IDE right",
      {
        payload: { kind: "window" as const, region: "ide" as const },
        zone: "right" as const,
        space: "board" as const,
        beside: "ide" as const,
      },
      { kind: "set-beside-side", besideSide: undefined },
    ],
    [
      "split primary wiki dragged right moves beside left",
      {
        payload: { kind: "window" as const, region: "document" as const },
        zone: "right" as const,
        space: "knowledge" as const,
        beside: "ide" as const,
      },
      { kind: "set-beside-side", besideSide: "left" },
    ],
    [
      "split beside IDE dragged to fullwidth opens IDE pane",
      {
        payload: { kind: "window" as const, region: "ide" as const },
        zone: "full" as const,
        space: "board" as const,
        beside: "ide" as const,
      },
      { kind: "open-pane", pane: "ide" },
    ],
    [
      "split primary wiki dragged to fullwidth closes beside",
      {
        payload: { kind: "window" as const, region: "document" as const },
        zone: "full" as const,
        space: "knowledge" as const,
        beside: "ide" as const,
      },
      { kind: "close-beside" },
    ],
    [
      "split beside board dragged to fullwidth opens board",
      {
        payload: { kind: "window" as const, region: "board" as const },
        zone: "full" as const,
        space: "ide" as const,
        beside: "board" as const,
      },
      { kind: "open-board" },
    ],
    [
      "fullwidth IDE dragged left splits with board on right",
      {
        payload: { kind: "window" as const, region: "ide" as const },
        zone: "left" as const,
        space: "ide" as const,
        beside: undefined,
      },
      { kind: "set-beside", beside: "board", besideSide: undefined },
    ],
    [
      "fullwidth IDE dragged right splits with board on left",
      {
        payload: { kind: "window" as const, region: "ide" as const },
        zone: "right" as const,
        space: "ide" as const,
        beside: undefined,
      },
      { kind: "set-beside", beside: "board", besideSide: "left" },
    ],
    [
      "fullwidth IDE dragged to fullwidth is a no-op",
      {
        payload: { kind: "window" as const, region: "ide" as const },
        zone: "full" as const,
        space: "ide" as const,
        beside: undefined,
      },
      { kind: "none" },
    ],
    [
      "dock wiki dragged to fullwidth clears split",
      {
        payload: { kind: "space" as const, space: "wiki" as const },
        zone: "full" as const,
        space: "ide" as const,
        beside: "board" as const,
      },
      { kind: "navigate-space", space: "wiki", projectID: "p1" },
    ],
    [
      "dock IDE denied when developer permission missing",
      {
        payload: { kind: "beside" as const, pane: "ide" as const },
        zone: "right" as const,
        space: "board" as const,
        beside: undefined,
        canDevelop: false,
      },
      { kind: "none" },
    ],
  ] as const)("resolveStageDropAction: %s", (_name, overrides, expected: StageDropAction) => {
    expect(
      resolveStageDropAction({
        canDevelop: true,
        projectID: "p1",
        ...overrides,
      }),
    ).toEqual(expected);
  });

  test.each([
    ["board", "board"],
    ["ticket", "document"],
    ["ide", "ide"],
    ["preview", "preview"],
    ["knowledge", "document"],
    ["system", "document"],
  ] as const)("stage slot for %s", (space, slot) => {
    expect(defaultStageSlot(space)).toBe(slot);
  });

  test.each([
    [
      "ticket stage",
      { space: "ticket" as const, selectedTicketID: "t1" },
      { kind: "ticket", ticketID: "t1" },
    ],
    [
      "home board",
      { space: "board" as const, currentTarget: { kind: "ticket" as const, ticketID: "t1" } },
      { kind: "orchestrator" },
    ],
    ["ADE switches to coding", { space: "ide" as const }, { kind: "coding" }],
    [
      "knowledge returns to orchestrator",
      { space: "knowledge" as const, currentTarget: { kind: "ticket" as const, ticketID: "t1" } },
      { kind: "orchestrator" },
    ],
    [
      "system returns to orchestrator",
      { space: "system" as const, currentTarget: { kind: "ticket" as const, ticketID: "t1" } },
      { kind: "orchestrator" },
    ],
    [
      "ticket-draft returns to orchestrator",
      {
        space: "ticket-draft" as const,
        currentTarget: { kind: "ticket" as const, ticketID: "t1" },
      },
      { kind: "orchestrator" },
    ],
    [
      "draft blocks",
      { space: "ticket" as const, selectedTicketID: "t1", hasUnsentDraft: true },
      undefined,
    ],
    [
      "closed blocks",
      { splitChatOpen: false, space: "ticket" as const, selectedTicketID: "t1" },
      undefined,
    ],
  ])("resolveSmartFollowTarget: %s", (_name, overrides, expected) => {
    const base: Parameters<typeof resolveSmartFollowTarget>[0] = {
      splitChatOpen: true,
      space: "board",
      selectedTicketID: undefined,
      currentTarget: { kind: "orchestrator" },
      hasUnsentDraft: false,
      hasActiveReply: false,
      hasActiveStream: false,
    };
    expect(resolveSmartFollowTarget({ ...base, ...overrides })).toEqual(
      expected as ChatTarget | undefined,
    );
  });

  test("sidebar ratio, drafts, pills, panes, and presentation", () => {
    expect([
      sidebarDefaultRatio("board", false),
      sidebarDefaultRatio("ticket", false),
      sidebarDefaultRatio("ticket", true),
      sidebarDefaultRatio("ide", false),
    ]).toEqual([32, 36, 58, 34]);

    expect(desktopSpaceLabel("ticket", { ticketRef: "TCK-1234" })).toBe("TCK-1234");
    expect(
      selectOpenTicketPills({
        drafts: [{ id: "ticket-draft:p1", label: "Draft" }],
        recentTickets: [
          { projectID: "p1", ticketID: "1", title: "1" },
          { projectID: "p1", ticketID: "2", title: "2" },
          { projectID: "p1", ticketID: "3", title: "3" },
          { projectID: "p1", ticketID: "4", title: "4" },
        ],
        desktopSpace: "ticket",
        activeDraftID: undefined,
        selectedTicketID: "4",
      }).map((p) => p.id),
    ).toEqual(["ticket-draft:p1", "ticket:2", "ticket:3", "ticket:4"]);
    expect(
      isRunningProjectChange(
        { projectId: "p1", state: "active", buildTurnState: "running" } as never,
        "p1",
      ),
    ).toBe(true);
    expect(
      buildPersonalThreadItems([
        { id: "u1", role: "user", text: "Fix", at: 1 },
        {
          id: "a1:tool:0",
          role: "tool",
          text: "edit",
          at: 2,
          activity: { name: "edit", status: "completed", detail: "Edit" },
        },
        { id: "a1", role: "assistant", text: "Done", at: 2 },
      ]).map((i) => i.kind),
    ).toEqual(["message", "activity-group", "message"]);
    expect(
      resolveChatHeaderIdentity({
        target: { kind: "orchestrator" },
        companionVisible: false,
      }),
    ).toEqual({ icon: "agent", title: "Kabiro Assistant" });

    withRoot(() => {
      const [pid, setPid] = createSignal<string | undefined>("p1");
      const panes = createProjectPanes(pid);
      panes.setPreview({
        id: "preview:staging:p1:app",
        label: "Staging",
        attemptID: "old",
        appChannel: "app",
      });
      panes.followStaging("p1", "new");
      expect(panes.preview()?.attemptID).toBe("new");
      panes.upsertDraft("draft:1", "Keep");
      panes.upsertDraft("draft:1", "Renamed");
      expect(panes.drafts()).toEqual([{ id: "draft:1", label: "Renamed" }]);
      setPid("p2");
      flush();
      expect(panes.drafts()).toEqual([]);
      setPid("p1");
      flush();
      expect(panes.closeDraft("draft:1")).toBe(true);
      expect(panes.drafts()).toEqual([]);
    });
  });

  test("desktop state localStorage persistence", () => {
    const [uid, pid] = [
      "00000000-0000-4000-8000-000000000001",
      "00000000-0000-4000-8000-000000000002",
    ];
    const map = new Map<string, string>();
    const prev = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (k: string) => map.get(k) ?? null,
        setItem: (k: string, v: string) => map.set(k, v),
      },
    });
    try {
      expect(readStoredDesktopState(uid, pid)).toEqual({
        chatOpen: false,
        activeThreadTicketId: null,
      });
      map.set(`kabiro:desktop-state:${uid}:${pid}`, "{bad");
      expect(readStoredDesktopState(uid, pid)).toEqual({
        chatOpen: false,
        activeThreadTicketId: null,
      });
      const saved = {
        chatOpen: true,
        activeThreadTicketId: "00000000-0000-4000-8000-000000000003",
      };
      writeStoredDesktopState(uid, pid, saved);
      expect(readStoredDesktopState(uid, pid)).toEqual(saved);
    } finally {
      if (prev) Object.defineProperty(globalThis, "localStorage", prev);
      else Reflect.deleteProperty(globalThis, "localStorage");
    }
  });

  test("session identity, queue store, and attachment-safe multiline queue edits", async () => {
    expect(
      activeOrchestratorConversationId({ kind: "latest" }, { id: "conv-t1", ticketId: "t1" }),
    ).toBeUndefined();
    expect(
      activeOrchestratorConversationId({ kind: "latest" }, { id: "conv-p1", ticketId: null }),
    ).toBe("conv-p1");
    expect(
      activeOrchestratorConversationId(
        { kind: "session", id: "conv-explicit" },
        { id: "conv-t1", ticketId: "t1" },
      ),
    ).toBe("conv-explicit");

    const att = "![shot.png](/api/attachments/00000000-0000-4000-8000-000000000099)";
    const rawWithAtt = `Line 1\nLine 2\n\n${att}`;
    expect(attachmentCount(rawWithAtt)).toBe(1);

    const normalized = normalizeContextItems([
      { kind: "file", id: "dup.ts", label: "a".repeat(200), subtitle: "b".repeat(200) },
      { kind: "file", id: "dup.ts", label: "duplicate" },
      ...Array.from({ length: 8 }, (_, i) => ({
        kind: "file" as const,
        id: `f${i}.ts`,
        label: `f${i}.ts`,
      })),
    ]);
    expect(normalized).toHaveLength(6);
    expect(normalized[0]?.label.length).toBeLessThanOrEqual(160);
    expect(normalized[0]?.subtitle?.length).toBeLessThanOrEqual(160);

    const queue = createComposerQueueStore();
    for (let i = 0; i < 5; i += 1) {
      expect(queue.enqueue("s1", { text: `msg-${i}` })).toBe(true);
    }
    expect(queue.enqueue("s1", { text: "overflow" })).toBe(false);
    const first = queue.items("s1")[0];
    expect(first).toBeDefined();
    if (!first) return;
    queue.setEditingId("s1", first.id);
    expect(queue.editingId("s1")).toBe(first.id);
    expect(queue.popNext("s1")).toBeUndefined();
    queue.update("s1", first.id, "Line A\nLine B");
    expect(queue.items("s1")[0]?.text).toBe("Line A\nLine B");
    queue.remove("s1", first.id);
    expect(queue.editingId("s1")).toBeUndefined();
    const dispatched: string[] = [];
    const second = queue.items("s1")[0];
    expect(second).toBeDefined();
    if (!second) return;
    await queue.sendNow("s1", second.id, async (entry) => {
      expect(queue.isDraining("s1")).toBe(true);
      expect(queue.popNext("s1")).toBeUndefined();
      dispatched.push(entry.text);
    });
    expect([queue.isDraining("s1"), dispatched]).toEqual([false, [second.text]]);
  });

  test("useDraftText isolates per-scope signals and shares state within a scope", () => {
    withRoot(() => {
      const [scopeA] = createSignal("draft-test:a");
      const [scopeB] = createSignal("draft-test:b");
      const [draftA1, setDraftA1] = useDraftText(scopeA);
      const [draftA2] = useDraftText(scopeA);
      const [draftB, setDraftB] = useDraftText(scopeB);
      setDraftB("keep-b");
      setDraftA1("hello-a");
      expect([draftA1(), draftA2(), draftB()]).toEqual(["hello-a", "hello-a", "keep-b"]);
      clearDraftText("draft-test:a");
      expect([draftA1(), draftA2(), draftB()]).toEqual(["", "", "keep-b"]);
      clearDraftText("draft-test:b");
      expect(draftB()).toBe("");
    });
  });
});
