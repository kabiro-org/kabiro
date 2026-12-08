import { describe, expect, test } from "bun:test";
import { createRoot, createSignal, flush, untrack } from "solid-js";
import type { AgentView } from "../../agents/agent/contracts";
import { splitInlineCode } from "../../agents/conversations/client";
import type { ConversationView } from "../../agents/project-agent/contracts";
import { createConversationSelection } from "../../agents/project-agent/selection";
import { createAssistantPresentation } from "./assistant-presentation";
import { createDesktopCommandState } from "./command-state";
import {
  clearProvisionalUserMessage,
  createConversationState,
  markProvisionalUserMessageFailed,
  publishProvisionalUserMessage,
} from "./conversation-state";
import {
  clampSplitRatio,
  planSplitDrop,
  resolveDesktopSpace,
  resolveSplitLayout,
  resolveTimelineItemChapter,
  shouldSwapForLeftSlot,
} from "./desktop-space-state";
import { DesktopWorkspaceProvider, useDesktopWorkspace } from "./desktop-workspace-context";
import type { KabiroViewModels } from "./kabiro-view-models";
import {
  createBackgroundPickerState,
  createDesktopLifecycleGuard,
  createInitialDesktopChromeState,
  deferEffect,
  resolveDesktopTitle,
  selectWorkspaceFocusSelector,
  shouldCancelWorkspaceFocusHandoff,
  shouldRestoreWorkspaceFocus,
  transitionDesktopChrome,
  updateBackgroundPickerExpanded,
} from "./window-state-machine";

function withConversationState<T>(
  fn: (ctx: {
    state: ReturnType<typeof createConversationState>;
    selection: ReturnType<typeof createConversationSelection>;
    setProject: (v: string | undefined) => void;
    dispose: () => void;
  }) => T,
): T {
  const owned = createRoot((dispose) => {
    const [project, setProject] = createSignal<string | undefined>("project-one");
    const ticket = () => undefined;
    const selection = createConversationSelection("owned-user", project, ticket);
    const state = createConversationState({
      projectID: project,
      ticketID: ticket,
      selection,
      onEntry() {},
    });
    return { dispose, state, selection, setProject };
  });
  try {
    return fn(owned);
  } finally {
    owned.dispose();
  }
}

async function runFixtureScript(scriptRelPath: string, scenario: string, passPrefix: string) {
  const child = Bun.spawn(
    [process.execPath, "--no-env-file", new URL(scriptRelPath, import.meta.url).pathname, scenario],
    { stdout: "pipe", stderr: "pipe", env: process.env },
  );
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  expect({ code, stderr }, stdout).toEqual({ code: 0, stderr: "" });
  expect(stdout).toContain(`PASS ${passPrefix} ${scenario}`);
}

describe("conversation-state and selection", () => {
  test("owns read fences, provisional turns/messages, streaming flags, liveProgress, and RAF coalescing", () => {
    withConversationState(({ state, selection, setProject, dispose }) => {
      const view = {
        projectId: "project-one",
        ticketId: null,
        contextId: "original",
        entries: [],
      } as unknown as ConversationView;
      const read = state.beginRead();
      state.publish(view);
      flush();
      expect(state.currentRead(read)).toBe(false);
      expect(untrack(state.current)).toBe(view);

      const scope = untrack(selection.key);
      state.publishProvisional(scope, "second-turn", "Retained partial answer");
      flush();
      state.clearProvisional(scope, "first-turn");
      flush();
      expect(untrack(state.provisional)?.text).toBe("Retained partial answer");
      state.clearProvisional(scope, "second-turn");
      flush();
      expect(untrack(state.provisional)).toBeUndefined();

      expect(untrack(() => state.isStreamingTurn("turn-live"))).toBe(false);
      const streamAbort = new AbortController();
      const detach = state.trackStream(streamAbort, () => "turn-live");
      flush();
      expect(untrack(() => state.isStreamingTurn("turn-live"))).toBe(true);
      expect(untrack(state.activeStreamTurnId)).toBe("turn-live");
      state.publishProgress(scope, "turn-live", { phase: "reading", completedLookups: 2 });
      flush();
      expect(untrack(state.liveProgress)).toEqual({ phase: "reading", completedLookups: 2 });
      state.publish({
        id: "conv-1",
        projectId: "project-one",
        mode: "plan",
        version: 1,
        contextId: null,
        activeCodingContextId: null,
        isActiveCoding: false,
        contexts: [],
        codingHistory: null,
        entries: [],
        turn: {
          id: "turn-live",
          commandId: crypto.randomUUID(),
          state: "stopped",
          engine: "mastra",
          mode: "plan",
          modelId: "test-model",
          usage: {
            source: "unavailable",
            coverage: "unavailable",
            inputTokens: null,
            outputTokens: null,
            reasoningTokens: null,
            cacheReadTokens: null,
            cacheWriteTokens: null,
            observedAt: null,
          },
          skills: [],
        },
      });
      flush();
      expect(untrack(state.liveProgress)).toBeUndefined();
      detach();
      flush();
      expect(untrack(() => state.isStreamingTurn("turn-live"))).toBe(false);
      expect(untrack(state.activeStreamTurnId)).toBeUndefined();

      publishProvisionalUserMessage(scope, {
        commandId: "cmd-optimistic",
        text: "Plan the onboarding flow",
        createdAt: "2026-12-03T10:00:00.000Z",
        state: "sending",
      });
      flush();
      expect(untrack(state.provisionalUserMessages)).toEqual([
        {
          commandId: "cmd-optimistic",
          text: "Plan the onboarding flow",
          createdAt: "2026-12-03T10:00:00.000Z",
          state: "sending",
        },
      ]);
      markProvisionalUserMessageFailed(scope, "cmd-optimistic");
      flush();
      expect(untrack(state.provisionalUserMessages)[0]?.state).toBe("failed");
      state.publish({
        projectId: "project-one",
        ticketId: null,
        contextId: "original",
        entries: [
          {
            id: "entry-1",
            ordinal: 1,
            kind: "user-message",
            actor: "user",
            mode: "plan",
            body: "Plan the onboarding flow",
            payload: { commandId: "cmd-optimistic" },
            citations: [],
            createdAt: "2026-12-03T10:00:01.000Z",
          },
        ],
      } as unknown as ConversationView);
      flush();
      expect(untrack(state.provisionalUserMessages)).toEqual([]);
      publishProvisionalUserMessage(scope, {
        commandId: "cmd-clearable",
        text: "Follow up",
        createdAt: "2026-12-03T10:00:02.000Z",
        state: "sending",
      });
      flush();
      expect(untrack(state.provisionalUserMessages)).toHaveLength(1);
      clearProvisionalUserMessage(scope, "cmd-clearable");
      flush();
      expect(untrack(state.provisionalUserMessages)).toEqual([]);

      setProject("project-two");
      flush();
      expect(untrack(state.current)).toBeUndefined();
      const ctrl = new AbortController();
      state.trackStream(ctrl);
      dispose();
      expect(ctrl.signal.aborted).toBe(true);
      expect(untrack(state.current)).toBeUndefined();
    });
  });

  test.each(["uncertain", "failed", "stopped", "completed"] as const)(
    "settled %s turn aborts tracked stream and clears provisional text",
    (terminalState) => {
      withConversationState(({ state, selection }) => {
        const turnId = "turn-settled";
        const controller = new AbortController();
        state.trackStream(controller, () => turnId);
        const scope = untrack(selection.key);
        state.publishProvisional(scope, turnId, "Partial text");
        flush();
        expect(untrack(state.provisional)?.text).toBe("Partial text");
        expect(controller.signal.aborted).toBe(false);
        state.publish({
          projectId: "project-one",
          ticketId: null,
          contextId: "original",
          entries: [],
          turn: {
            id: turnId,
            commandId: "cmd-1",
            state: terminalState,
            engine: "mastra",
            mode: "plan",
            modelId: "test-model",
            skills: [],
          },
        } as unknown as ConversationView);
        flush();
        expect(controller.signal.aborted).toBe(true);
        expect(untrack(state.provisional)).toBeUndefined();
      });
    },
  );

  test("publishProvisional coalesces chunks into one RAF and clearProvisional cancels pending frame", () => {
    const frames = new Map<number, FrameRequestCallback>();
    let nextId = 1;
    const origRAF = globalThis.requestAnimationFrame;
    const origCancel = globalThis.cancelAnimationFrame;
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      const id = nextId++;
      frames.set(id, cb);
      return id;
    }) as typeof requestAnimationFrame;
    globalThis.cancelAnimationFrame = ((id: number) => {
      frames.delete(id);
    }) as typeof cancelAnimationFrame;
    try {
      withConversationState(({ state, selection }) => {
        const scope = untrack(selection.key);
        state.publishProvisional(scope, "turn-1", "Chunk 1");
        state.publishProvisional(scope, "turn-1", "Chunk 1 + 2");
        state.publishProvisional(scope, "turn-1", "Chunk 1 + 2 + 3");
        flush();
        expect(frames.size).toBe(1);
        expect(untrack(state.provisional)).toBeUndefined();
        for (const [id, cb] of [...frames.entries()]) {
          frames.delete(id);
          cb(16);
        }
        flush();
        expect(untrack(state.provisional)).toEqual({ turnId: "turn-1", text: "Chunk 1 + 2 + 3" });
        state.publishProvisional(scope, "turn-1", "Stale chunk");
        state.clearProvisional(scope, "turn-1");
        for (const [id, cb] of [...frames.entries()]) {
          frames.delete(id);
          cb(32);
        }
        flush();
        expect(untrack(state.provisional)).toBeUndefined();
      });
    } finally {
      globalThis.requestAnimationFrame = origRAF;
      globalThis.cancelAnimationFrame = origCancel;
    }
  });

  test("splitInlineCode and createConversationSelection scope isolation", () => {
    expect(splitInlineCode("Use `apps/kabiro/src` and `bun test` here.")).toEqual([
      { code: false, text: "Use " },
      { code: true, text: "apps/kabiro/src" },
      { code: false, text: " and " },
      { code: true, text: "bun test" },
      { code: false, text: " here." },
    ]);
    for (const plain of [
      "Plain question without code",
      "Keep `unclosed literal",
      "Keep `` empty literal",
    ])
      expect(splitInlineCode(plain)).toEqual([{ code: false, text: plain }]);

    createRoot((dispose) => {
      try {
        const [project] = createSignal<string | undefined>("project-1");
        const [ticket] = createSignal<string | undefined>(undefined);
        const [space, setSpace] = createSignal<"project" | "system" | "agents">("project");
        const sel = createConversationSelection("user-1", project, ticket, space);
        expect(untrack(sel.scope)).toBe("project-1:none");
        sel.setSelections({ [untrack(sel.scope)]: "ctx-main" });
        setSpace("system");
        expect(untrack(sel.scope)).toBe("project-1:space:system");
        expect(untrack(sel.selected)).toBeUndefined();
        sel.setSelections((prev) => ({ ...prev, [untrack(sel.scope)]: "ctx-sys" }));
        setSpace("agents");
        expect(untrack(sel.scope)).toBe("project-1:space:agents");
        expect(untrack(sel.selected)).toBeUndefined();
        setSpace("project");
        expect(untrack(sel.selected)).toBe("ctx-main");
      } finally {
        dispose();
      }
    });
  });
});

describe("desktop-space-state and workspace provider", () => {
  const split = (overrides: Partial<Parameters<typeof resolveSplitLayout>[0]>) =>
    resolveSplitLayout({
      space: "ticket",
      runtimeSplit: "none",
      ticketArtifactMode: "document",
      ticketChatOpen: false,
      ...overrides,
    });

  test("maps tabs to spaces, resolves split layouts/drops, clamps ratios, resolves chapters, and wires provider", () => {
    for (const [visible, tab, expected] of [
      [false, undefined, "board"],
      [false, { id: "knowledge", view: "knowledge" as const, label: "Wiki" }, "board"],
      [true, { id: "knowledge", view: "knowledge" as const, label: "Wiki" }, "wiki"],
      [true, { id: "preview:staging:p1", view: "preview" as const, label: "Live App" }, "live-app"],
      [true, { id: "ide:personal:p1", view: "ide" as const, label: "My IDE" }, "my-ide"],
      [
        true,
        {
          id: "ide:change:c1",
          view: "ide" as const,
          label: "IDE · Branch",
          changeID: "c1",
          ticketID: "t1",
        },
        "my-ide",
      ],
      [
        true,
        {
          id: "preview:app:a1:web",
          view: "preview" as const,
          label: "Preview · Branch",
          attemptID: "a1",
          appChannel: "web",
          changeID: "c1",
          ticketID: "t1",
        },
        "live-app",
      ],
      [true, { id: "chat:p1", view: "chat" as const, label: "Chat" }, "chat"],
      [true, { id: "ticket:t1", view: "ticket" as const, label: "T1", ticketID: "t1" }, "ticket"],
      [true, { id: "settings:p1", view: "settings" as const, label: "Settings" }, "settings"],
    ] as const) {
      expect(resolveDesktopSpace(visible, tab)).toBe(expected);
    }

    for (const [opts, expected] of [
      [
        { space: "my-ide", runtimeSplit: "ide-preview" },
        { split: true, primary: "ide", secondary: "preview" },
      ],
      [
        { ticketArtifactMode: "none", ticketChatOpen: true },
        { split: false, primary: "chat", secondary: null },
      ],
      [{ ticketChatOpen: true }, { split: true, primary: "chat", secondary: "document" }],
      [
        { ticketArtifactMode: "preview", ticketChatOpen: true },
        { split: true, primary: "chat", secondary: "preview" },
      ],
      [
        { ticketArtifactMode: "split-ide-preview", ticketChatOpen: true },
        { split: true, primary: "ide", secondary: "preview" },
      ],
      [{}, { split: false, primary: "document", secondary: null }],
      [
        { space: "wiki", secondaryPane: "chat", panesSwapped: true },
        { split: true, primary: "document", secondary: "chat" },
      ],
      [
        { space: "board", secondaryPane: "board" },
        { split: false, primary: "board", secondary: null },
      ],
      [
        { space: "board", secondaryPane: "chat", panesSwapped: true },
        {
          split: true,
          primary: "board",
          secondary: "chat",
          primaryLabel: "Home",
          secondaryLabel: "Assistant",
        },
      ],
      [
        { secondaryPane: "ide", panesSwapped: true, ticketLabel: "TCK-123456" },
        {
          split: true,
          primary: "ide",
          secondary: "document",
          primaryLabel: "Branch IDE",
          secondaryLabel: "TCK-123456",
        },
      ],
    ] as const) {
      expect(split(opts)).toMatchObject(expected);
    }
    for (const space of ["board", "chat", "my-ide", "live-app"] as const)
      expect(split({ space, secondaryPane: "document" })).toMatchObject({
        split: false,
        secondary: null,
      });

    expect(clampSplitRatio(10, 1010, 320, 10)).toBeCloseTo(32, 1);
    expect(clampSplitRatio(90, 1010, 320, 10)).toBeCloseTo(68, 1);
    expect(clampSplitRatio(55, 1010, 320, 10)).toBe(55);
    expect(clampSplitRatio(20, 600, 320, 10)).toBe(50);

    expect(
      resolveTimelineItemChapter(
        { kind: "conversation", entry: { mode: "plan", kind: "question" } },
        false,
      ),
    ).toBe("Planning");
    expect(resolveTimelineItemChapter({ kind: "change-agent" }, false)).toBe("Implementation");
    expect(resolveTimelineItemChapter({ kind: "activity-group" }, true)).toBe("Implementation");
    expect(
      resolveTimelineItemChapter(
        { kind: "conversation", entry: { mode: "plan", kind: "user-message" } },
        true,
      ),
    ).toBe("Review & revisions");

    const soloBoard = split({ space: "board", ticketArtifactMode: "none" });
    expect(planSplitDrop(soloBoard, "document", "left")).toEqual({
      companion: "board",
      desiredLeft: "document",
      desiredRight: "board",
    });
    expect(planSplitDrop(soloBoard, "document", "right")).toEqual({
      companion: "board",
      desiredLeft: "board",
      desiredRight: "document",
    });
    const chatBoard = split({ space: "board", ticketArtifactMode: "none", secondaryPane: "chat" });
    expect(planSplitDrop(chatBoard, "document", "left")).toEqual({
      companion: "board",
      desiredLeft: "document",
      desiredRight: "board",
    });
    expect(planSplitDrop(chatBoard, "document", "right")).toEqual({
      companion: "chat",
      desiredLeft: "chat",
      desiredRight: "document",
    });
    expect(planSplitDrop(chatBoard, "chat", "right")).toEqual({
      companion: "board",
      desiredLeft: "board",
      desiredRight: "chat",
    });
    const wikiBoard = split({
      space: "wiki",
      ticketArtifactMode: "none",
      secondaryPane: "board",
      panesSwapped: false,
    });
    expect(shouldSwapForLeftSlot(wikiBoard, "document")).toBe(false);
    expect(shouldSwapForLeftSlot(wikiBoard, "board")).toBe(true);

    expect(() =>
      createRoot((dispose) => {
        try {
          useDesktopWorkspace();
        } finally {
          dispose();
        }
      }),
    ).toThrow("useDesktopWorkspace must be used within a DesktopWorkspaceProvider");
    const viewModels = {
      documentWindowModel: { tag: "doc" },
      assistantPanelModel: { tag: "assistant" },
      projectBoardModel: { tag: "board" },
      topDockModel: { tag: "dock" },
    } as unknown as KabiroViewModels;
    let observed: KabiroViewModels | undefined;
    createRoot((dispose) => {
      const provided = DesktopWorkspaceProvider({
        value: viewModels,
        get children() {
          observed = useDesktopWorkspace();
          return null;
        },
      });
      if (typeof provided === "function") (provided as () => unknown)();
      dispose();
    });
    expect(observed).toBe(viewModels);
  });
});

describe("assistant-presentation", () => {
  const ticketA = "00000000-0000-4000-8000-00000000000a";
  const ticketB = "00000000-0000-4000-8000-00000000000b";
  const changeBId = "00000000-0000-4000-8000-0000000000bb";

  test.each([
    [
      "Home -> Build ticket thread",
      undefined,
      ticketB,
      {
        selectedChangeID: undefined,
        threadChangeID: changeBId,
        conversationMode: "build",
        agentViewLoaded: true,
        agentCanRun: true,
        canPromptBuild: true,
        visibleCount: 1,
      },
    ],
    [
      "Ticket A viewed while Chat stays on Build Ticket B",
      ticketA,
      ticketB,
      {
        selectedChangeID: undefined,
        threadChangeID: changeBId,
        conversationMode: "build",
        agentViewLoaded: true,
        agentCanRun: true,
        canPromptBuild: true,
        visibleCount: 1,
      },
    ],
    [
      "Build Ticket B viewed while Chat stays on Main Orchestrator",
      ticketB,
      undefined,
      {
        selectedChangeID: changeBId,
        threadChangeID: undefined,
        conversationMode: "plan",
        agentViewLoaded: true,
        agentCanRun: false,
        canPromptBuild: false,
        visibleCount: 0,
      },
    ],
  ] as const)(
    "decoupled threadChange vs selectedChange: %s",
    (_label, selectedTicketID, assistantTicketID, expected) => {
      const changeB = {
        id: changeBId,
        projectId: "proj-1",
        ticketId: ticketB,
        branchName: `ticket/${ticketB.slice(0, 6)}`,
        baseSha: "a".repeat(40),
        state: "active",
        branchState: "ready",
        runtimeState: "ready",
      };
      const agent: AgentView = {
        state: "waiting",
        messages: [
          {
            id: "msg-1",
            role: "assistant",
            text: "Implemented warm palette tokens.",
            at: 1_700_000_000_000,
          },
        ],
        admittedMessages: [],
        messagesAvailable: true,
        sessionAvailable: true,
        runtimeConnected: true,
        runtimeState: "ready",
        stopPending: false,
        stopId: null,
      };
      const conversation = {
        id: "conv-b",
        projectId: "proj-1",
        ticketId: assistantTicketID ?? null,
        mode: assistantTicketID === ticketB ? "build" : "plan",
        version: 1,
        entries: [],
        contexts: [],
        isActiveCoding: assistantTicketID === ticketB,
        activeCodingContextId: null,
        contextId: null,
        turn: null,
      } as unknown as ConversationView;

      const observed = createRoot((dispose) => {
        try {
          const [selTicket] = createSignal(selectedTicketID);
          const [obsChange] = createSignal<string | undefined>(changeB.id);
          const [prep] = createSignal<undefined>(undefined);
          const [proj] = createSignal<string | undefined>("proj-1");
          const [corr] = createSignal<string | undefined>(undefined);
          const [ans] = createSignal<undefined>(undefined);
          const [open] = createSignal(true);
          const [writer] = createSignal<undefined>(undefined);
          const p = createAssistantPresentation({
            selectedTicketID: selTicket,
            changeFor: (id) => (id === ticketB ? changeB : undefined),
            observedAgentChangeID: obsChange,
            implementationPreparation: prep,
            selectedProjectID: proj,
            assistantTicketID: () => assistantTicketID,
            detail: () => undefined,
            canDevelopProject: () => true,
            conversation: () => conversation,
            correctionTarget: corr,
            pendingInterviewAnswer: ans,
            assistantKey: () => `proj-1:${assistantTicketID ?? "none"}:original`,
            assistantPending: () => false,
            agentOpen: open,
            agent: () => agent,
            codingWriter: writer,
            agentCommandScope: (kind, id) => `${kind}:${id ?? "none"}`,
            messageDrafts: new Map(),
            userID: "user-1",
            agentCommandIds: {
              forInput: () => "cmd-1",
              latest: () => undefined,
              forget: () => false,
            },
          });
          return {
            selectedChangeID: p.selectedChange()?.id,
            threadChangeID: p.threadChange()?.id,
            conversationMode: p.conversationMode(),
            agentViewLoaded: p.agentViewLoaded(),
            agentCanRun: p.agentCanRun(),
            canPromptBuild: p.canPromptBuild(),
            visibleCount: p.visibleConversation().length,
          };
        } finally {
          dispose();
        }
      });
      expect(observed).toEqual(expected);
    },
  );
});

describe("window-state-machine, command-state, and board-projection", () => {
  test("chrome overlays, focus handoff, titles, background picker, deferEffect, and lifecycle guard", () => {
    const init = createInitialDesktopChromeState();
    expect(init).toEqual({ activeMenu: "none", narrowViewport: false });
    const proj = transitionDesktopChrome(init, { type: "toggle-menu", menu: "project-menu" });
    expect(proj.activeMenu).toBe("project-menu");
    const prof = transitionDesktopChrome(proj, { type: "toggle-menu", menu: "profile-menu" });
    expect(prof.activeMenu).toBe("profile-menu");
    expect(
      transitionDesktopChrome(prof, { type: "toggle-menu", menu: "profile-menu" }).activeMenu,
    ).toBe("none");
    const wall = transitionDesktopChrome(init, { type: "set-menu", menu: "wallpaper-menu" });
    const narrow = transitionDesktopChrome(wall, { type: "viewport-changed", narrow: true });
    expect(narrow).toEqual({ activeMenu: "none", narrowViewport: true });
    const closed = transitionDesktopChrome(
      transitionDesktopChrome(narrow, { type: "set-menu", menu: "project-menu" }),
      { type: "close-menus" },
    );
    expect(closed).toEqual({ activeMenu: "none", narrowViewport: true });

    expect(shouldRestoreWorkspaceFocus(false, true, true)).toBe(true);
    expect(shouldRestoreWorkspaceFocus(false, false, true)).toBe(false);
    expect(shouldRestoreWorkspaceFocus(true, false, true)).toBe(false);
    expect(shouldRestoreWorkspaceFocus(false, true, false)).toBe(false);
    expect(selectWorkspaceFocusSelector("ticket-draft")).toBe(
      '.ticket-inline-title, [aria-label="Ticket title"]',
    );
    expect(selectWorkspaceFocusSelector("ticket")).toBe("article.ticket-document:not([hidden])");
    expect(selectWorkspaceFocusSelector("knowledge")).toBeNull();
    expect(selectWorkspaceFocusSelector(undefined)).toBeNull();
    expect(
      shouldCancelWorkspaceFocusHandoff({
        panelContainsActive: false,
        activeMenu: "none",
        activeIsExternalControl: false,
      }),
    ).toBe(false);
    expect(
      shouldCancelWorkspaceFocusHandoff({
        panelContainsActive: false,
        activeMenu: "project-menu",
        activeIsExternalControl: false,
      }),
    ).toBe(true);
    expect(
      shouldCancelWorkspaceFocusHandoff({
        panelContainsActive: true,
        activeMenu: "none",
        activeIsExternalControl: false,
      }),
    ).toBe(true);

    expect(resolveDesktopTitle("Ticket A", "Alpha")).toBe("Ticket A · Alpha · Kabiro");
    expect(resolveDesktopTitle(undefined, "Alpha")).toBe("Alpha · Kabiro");
    expect(resolveDesktopTitle(undefined, undefined)).toBe("Kabiro");

    const picker = createBackgroundPickerState("the-harvesters");
    expect(picker).toEqual({ firstKey: "the-harvesters", expanded: false });
    const expanded = updateBackgroundPickerExpanded(picker, (v) => !v);
    expect(expanded).toEqual({ firstKey: "the-harvesters", expanded: true });
    expect(updateBackgroundPickerExpanded(expanded, true)).toBe(expanded);

    const queue: Array<() => void> = [];
    const schedule = (cb: () => void) => void queue.push(cb);
    let ran = false;
    deferEffect(schedule, () => {
      ran = true;
      return undefined;
    })();
    for (const cb of queue.splice(0)) cb();
    expect(ran).toBe(false);
    let tornDown = false;
    const cancelAfter = deferEffect(schedule, (signal) => {
      expect(signal.aborted).toBe(false);
      return () => {
        tornDown = true;
      };
    });
    for (const cb of queue.splice(0)) cb();
    expect(tornDown).toBe(false);
    cancelAfter();
    expect(tornDown).toBe(true);

    const guard = createDesktopLifecycleGuard();
    expect(guard.disposed).toBe(false);
    expect(guard.bumpTicketReadGeneration()).toBe(1);
    expect(guard.ticketReadGeneration).toBe(1);
    const r1 = guard.beginModelAvailabilityRead();
    const r2 = guard.beginModelAvailabilityRead();
    expect(guard.isCurrentModelAvailabilityRead(r1)).toBe(false);
    expect(guard.isCurrentModelAvailabilityRead(r2)).toBe(true);
    guard.dispose();
    expect(guard.disposed).toBe(true);
    expect(guard.isCurrentModelAvailabilityRead(r2)).toBe(false);
  });

  test("command-state tracks pending ownership across navigation, failures, and explicit fences", async () => {
    let context = "project-a:ticket-a";
    const commands = createDesktopCommandState(() => context);
    const first = Promise.withResolvers<string>();
    const second = Promise.withResolvers<string>();
    const a = commands.mutate(() => first.promise);
    const b = commands.mutate(() => second.promise);
    expect(commands.pendingContexts()[context]).toBe(2);
    context = "project-b:ticket-b";
    first.resolve("saved");
    expect(await a).toEqual({ ok: true, value: "saved" });
    expect(commands.pendingContexts()["project-a:ticket-a"]).toBe(1);
    second.reject(new Error("old context failed"));
    expect(await b).toEqual({ ok: false });
    expect(commands.error()).toBe("");
    expect(commands.pendingContexts()["project-a:ticket-a"]).toBeUndefined();

    const c2 = createDesktopCommandState(() => "project-a");
    expect(
      await c2.mutate(async () => {
        throw new Error("Save failed");
      }),
    ).toEqual({ ok: false });
    expect(c2.error()).toBe("Save failed");
    expect(c2.pendingContexts()["project-a"]).toBeUndefined();
    expect(await c2.mutate(async () => 42)).toEqual({ ok: true, value: 42 });
    expect(c2.error()).toBe("");

    const c3 = createDesktopCommandState(() => "current");
    expect(
      await c3.mutate(
        async () => {
          throw "not an Error";
        },
        () => false,
        "admitted",
      ),
    ).toEqual({ ok: false });
    expect(c3.error()).toBe("");
    expect(c3.pendingContexts()["admitted"]).toBeUndefined();
    expect(c3.pendingContexts()["current"]).toBeUndefined();
  });

  test("Board projections initialize inside reactive computation and update prerequisites", async () => {
    const child = Bun.spawn(
      [
        process.execPath,
        "--conditions=browser",
        "--no-env-file",
        "-e",
        `
        import assert from "node:assert/strict";
        import { createRoot, createMemo, createSignal, flush } from "solid-js";
        import { createBoardProjection } from "./apps/kabiro/src/app/desktop/board-projection";
        const empty = { data: () => [], completeness: () => "complete", error: () => undefined, retry() {} };
        createRoot((dispose) => {
          const [tickets, setTickets] = createSignal([{ id: "prerequisite", title: "First", state: "inbox" }]);
          const [edges, setEdges] = createSignal([]);
          const [changes, setChanges] = createSignal([]);
          const view = createMemo(() => createBoardProjection({
            changes, dependencies: { ...empty, data: edges }, attempts: () => [],
            projects: empty, selectedProjectID: () => undefined, projectSearchQuery: () => "",
            tickets: { ...empty, data: tickets }, ticketLimit: () => 200, history: empty,
            historyLimit: () => 50, prerequisiteTickets: empty, foundTickets: empty,
            trashTickets: empty, detail: () => undefined, epics: empty, boardHistoryOpen: () => false,
          }));
          const projection = view();
          assert.deepEqual(projection.blockersFor("next"), []);
          setEdges([{ ticketId: "next", prerequisiteId: "prerequisite" }]);
          flush();
          assert.equal(view(), projection);
          assert.equal(projection.blockersFor("next")[0].title, "First");
          setTickets([{ id: "prerequisite", title: "Finished", state: "done" }]);
          setChanges([{ ticketId: "prerequisite", state: "delivered", verificationState: "succeeded",
            mergeState: "succeeded", promotionState: "succeeded" }]);
          flush();
          assert.deepEqual(projection.blockersFor("next"), []);
          assert.equal(projection.prerequisitesFor("next")[0].title, "Finished");
          dispose();
        });
        `,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    const [status, error] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    expect(error).toBe("");
    expect(status).toBe(0);
  });
});

describe("first-conversation and promotion-retry command fixtures", () => {
  test.each([
    "first",
    "before-completion",
    "recovered",
    "recovered-failed",
    "recovered-stopped",
    "recovered-uncertain",
    "recovered-running",
    "recovered-missing",
    "recovered-other",
  ] as const)("first-conversation scenario: %s", (scenario) =>
    runFixtureScript(
      "../../../../../test/fixtures/first-conversation.ts",
      scenario,
      "first-conversation",
    ),
  );

  test.each([
    "failed",
    "stopped",
    "cleanup-failed",
    "cleanup-retry",
    "switch-ticket",
    "ready",
    "starting",
    "another-ticket",
  ] as const)("promotion-retry scenario: %s", (scenario) =>
    runFixtureScript(
      "../../../../../test/fixtures/promotion-retry.ts",
      scenario,
      "promotion-retry",
    ),
  );
});
