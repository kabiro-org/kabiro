import { describe, expect, test } from "bun:test";
import { createRoot, createSignal, flush, untrack } from "solid-js";
import type { NonTicketConversationSpace } from "#domain/conversation";
import type { AgentView } from "../../agents/agent/contracts";
import { splitInlineCode } from "../../agents/conversations/client";
import type { ConversationView } from "../../agents/orchestrator/contracts";
import { createConversationSelection } from "../../agents/orchestrator/selection";
import type { PersonalCodingSessionSummary } from "../../coding/workspace/contracts";
import { createWorkspaceState } from "../../coding/workspace/state";
import type { WorkspaceTab } from "../../shared/workspace-tabs";
import { createAssistantPresentation, resolveWorkerBroadcastState } from "./assistant-presentation";
import {
  clearProvisionalUserMessage,
  createConversationState,
  markProvisionalUserMessageFailed,
  publishProvisionalUserMessage,
} from "./conversation-state";
import {
  type ChatDock,
  type ChatTarget,
  clampSplitRatio,
  countRuntimeContextChoices,
  type DesktopSpaceKind,
  desktopSpaceLabel,
  isSplitSwappable,
  planSplitDrop,
  popChatHistory,
  pushChatHistory,
  type RuntimeContextOption,
  resolveDesktopSpace,
  resolvePersonalDraftOpen,
  resolveSelectedRuntimeContext,
  resolveSplitLayout,
  resolveTimelineItemChapter,
  shouldSwapForLeftSlot,
} from "./desktop-space-state";
import {
  DesktopWorkspaceProvider,
  type KabiroViewModels,
  selectOpenTicketPills,
  useDesktopWorkspace,
} from "./kabiro-view-models";
import {
  createBackgroundPickerState,
  createDesktopCommandState,
  createDesktopLifecycleGuard,
  createInitialDesktopChromeState,
  deferEffect,
  resolveDesktopTitle,
  selectWorkspaceFocusSelector,
  shouldCancelWorkspaceFocusHandoff,
  shouldRestoreWorkspaceFocus,
  transitionDesktopChrome,
  updateBackgroundPickerExpanded,
} from "./kabiro-window-state";
import { createKabiroWorkspaceActions } from "./kabiro-workspace-actions";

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

  test.each([
    ["project", "system", false],
    ["project", "agents", false],
    ["system", "project", false],
    ["system", "agents", false],
    ["agents", "project", false],
    ["agents", "system", false],
    ["project", "project", true],
    ["system", "system", true],
    ["agents", "agents", true],
  ] as const)(
    "fences conversation-state current() by space (%s stored while %s active -> visible=%s)",
    (storedSpace, activeSpace, visible) => {
      createRoot((dispose) => {
        try {
          const [project] = createSignal<string | undefined>("project-one");
          const [ticket] = createSignal<string | undefined>(undefined);
          const [space, setSpace] = createSignal<NonTicketConversationSpace>(storedSpace);
          const selection = createConversationSelection("user-1", project, ticket, space);
          const state = createConversationState({
            projectID: project,
            ticketID: ticket,
            space,
            selection,
            onEntry() {},
          });
          const view = {
            projectId: "project-one",
            ticketId: null,
            space: storedSpace,
            contextId: "original",
            entries: [],
          } as unknown as ConversationView;
          state.publish(view);
          flush();
          expect(untrack(state.current)).toBe(view);

          setSpace(activeSpace);
          flush();
          expect(untrack(state.current)).toBe(visible ? view : undefined);
        } finally {
          dispose();
        }
      });
    },
  );

  test("preserves cached threads and ready state across Orchestrator <-> Ticket switches", () => {
    createRoot((dispose) => {
      try {
        const [project] = createSignal<string | undefined>("project-one");
        const [ticket, setTicket] = createSignal<string | undefined>(undefined);
        const selection = createConversationSelection("user-cache", project, ticket);
        const state = createConversationState({
          projectID: project,
          ticketID: ticket,
          selection,
          onEntry() {},
        });
        const orchestratorView = {
          id: "conv-orch",
          projectId: "project-one",
          ticketId: null,
          space: "project",
          contextId: "original",
          entries: [],
        } as unknown as ConversationView;
        const ticketView = {
          id: "conv-t1",
          projectId: "project-one",
          ticketId: "ticket-1",
          space: "project",
          contextId: "original",
          entries: [],
        } as unknown as ConversationView;

        expect(untrack(() => selection.isReady())).toBe(false);
        state.publish(orchestratorView);
        flush();
        expect(untrack(() => selection.isReady())).toBe(true);
        expect(untrack(state.current)).toBe(orchestratorView);

        // Switch to unvisited ticket -> not ready yet, current is undefined
        setTicket("ticket-1");
        flush();
        expect(untrack(() => selection.isReady())).toBe(false);
        expect(untrack(state.current)).toBeUndefined();

        state.publish(ticketView);
        flush();
        expect(untrack(() => selection.isReady())).toBe(true);
        expect(untrack(state.current)).toBe(ticketView);

        // Switch back to Orchestrator -> 0ms instant hit from per-thread cache & still ready!
        setTicket(undefined);
        flush();
        expect(untrack(() => selection.isReady())).toBe(true);
        expect(untrack(state.current)).toBe(orchestratorView);

        // Switch back to Ticket -> also 0ms instant hit from cache!
        setTicket("ticket-1");
        flush();
        expect(untrack(() => selection.isReady())).toBe(true);
        expect(untrack(state.current)).toBe(ticketView);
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
      chatDock: "closed",
      runtimeSplit: "none",
      ticketArtifactMode: "document",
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
      [true, { id: "chat:p1", view: "chat" as const, label: "Chat" }, "board"],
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
      [{ chatDock: "expanded" }, { split: false, primary: "chat", secondary: null }],
      [{ chatDock: "docked" }, { split: true, primary: "chat", secondary: "document" }],
      [
        { ticketArtifactMode: "preview", chatDock: "docked" },
        { split: true, primary: "chat", secondary: "preview" },
      ],
      [
        { ticketArtifactMode: "split-ide-preview", chatDock: "closed" },
        { split: true, primary: "ide", secondary: "preview" },
      ],
      [{}, { split: false, primary: "document", secondary: null }],
      [
        { space: "wiki", chatDock: "docked", panesSwapped: true },
        { split: true, primary: "chat", secondary: "document" },
      ],
      [
        { space: "board", secondaryPane: "board" },
        { split: false, primary: "board", secondary: null },
      ],
      [
        { space: "board", chatDock: "docked", panesSwapped: true },
        {
          split: true,
          primary: "chat",
          secondary: "board",
          primaryLabel: "Assistant",
          secondaryLabel: "Home",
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
    for (const space of ["board", "my-ide", "live-app"] as const)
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

    const soloBoard = split({ space: "board" });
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
    const chatBoard = split({ space: "board", chatDock: "docked" });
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
      desiredLeft: "chat",
      desiredRight: "board",
    });
    expect(planSplitDrop(chatBoard, "board", "left")).toEqual({
      companion: "chat",
      desiredLeft: "chat",
      desiredRight: "board",
    });
    expect(isSplitSwappable(soloBoard)).toBe(false);
    expect(isSplitSwappable(chatBoard)).toBe(false);
    const wikiBoard = split({
      space: "wiki",
      secondaryPane: "board",
      panesSwapped: false,
    });
    expect(isSplitSwappable(wikiBoard)).toBe(true);
    expect(shouldSwapForLeftSlot(chatBoard, "board")).toBe(false);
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

  test.each([
    ["agents", "document", "Agents", "Alpha · Agents"],
    ["system", "document", "System", "Alpha · System"],
    ["ticket-draft", "document", "My Draft", "My Draft"],
    ["ticket", "document", "TCK-111111", "TCK-111111"],
    ["wiki", "document", "Wiki", "Wiki · Alpha"],
    ["board", "board", "Home", "Home · Alpha"],
    ["my-ide", "ide", "IDE", "IDE"],
    ["live-app", "preview", "Preview", "Preview"],
  ] as const)(
    "chatDock (closed | docked | expanded) and desktopSpaceLabel stay orthogonal for %s stage",
    (space, stageSlot, expectedStageLabel, expectedProjectTitle) => {
      const closed = resolveSplitLayout({
        space,
        chatDock: "closed",
        runtimeSplit: "none",
        ticketArtifactMode: "document",
      });
      expect(closed).toMatchObject({ split: false, primary: stageSlot, secondary: null });

      const docked = resolveSplitLayout({
        space,
        chatDock: "docked",
        runtimeSplit: "none",
        ticketArtifactMode: "document",
      });
      expect(docked).toMatchObject({ split: true, primary: "chat", secondary: stageSlot });

      const expanded = resolveSplitLayout({
        space,
        chatDock: "expanded",
        runtimeSplit: "none",
        ticketArtifactMode: "document",
      });
      expect(expanded).toMatchObject({ split: false, primary: "chat", secondary: null });

      expect(
        desktopSpaceLabel(space, {
          ticketRef: "TCK-111111",
          draftTitle: "My Draft",
        }),
      ).toBe(expectedStageLabel);

      expect(
        desktopSpaceLabel(space, {
          ticketRef: "TCK-111111",
          draftTitle: "My Draft",
          projectName: "Alpha",
          includeProject: true,
        }),
      ).toBe(expectedProjectTitle);
    },
  );

  test.each([
    [
      "draft tab stays visible alongside 3+ open tickets",
      [
        { id: "ticket-draft:p1", view: "ticket-draft", label: "Auth redesign" },
        { id: "ticket:t1", view: "ticket", label: "One", ticketID: "t1" },
        { id: "ticket:t2", view: "ticket", label: "Two", ticketID: "t2" },
        { id: "ticket:t3", view: "ticket", label: "Three", ticketID: "t3" },
        { id: "ticket:t4", view: "ticket", label: "Four", ticketID: "t4" },
      ] satisfies WorkspaceTab[],
      "ticket-draft" as DesktopSpaceKind,
      { id: "ticket-draft:p1", view: "ticket-draft", label: "Auth redesign" } as WorkspaceTab,
      ["ticket-draft:p1", "ticket:t2", "ticket:t3", "ticket:t4"],
      "ticket-draft:p1",
    ],
    [
      "ticket pill active while draft remains accessible",
      [
        { id: "ticket:t1", view: "ticket", label: "One", ticketID: "t1" },
        { id: "ticket-draft:p1", view: "ticket-draft", label: "New ticket" },
      ] satisfies WorkspaceTab[],
      "ticket" as DesktopSpaceKind,
      { id: "ticket:t1", view: "ticket", label: "One", ticketID: "t1" } as WorkspaceTab,
      ["ticket:t1", "ticket-draft:p1"],
      "ticket:t1",
    ],
  ])(
    "selectOpenTicketPills: %s",
    (_label, tabs, desktopSpace, activeTab, expectedIDs, expectedActiveID) => {
      const pills = selectOpenTicketPills({
        tabs,
        desktopSpace,
        activeTab,
        selectedTicketID: activeTab.ticketID,
      });
      expect(pills.map((pill) => pill.id)).toEqual(expectedIDs);
      expect(pills.find((pill) => pill.active)?.id).toBe(expectedActiveID);
      const draftPill = pills.find((pill) => pill.kind === "draft");
      expect(draftPill).toBeDefined();
    },
  );

  test.each([
    [
      "dirty primary draft is preserved under its tab key when proposal opens",
      { id: "draft-user", title: "User draft", description: "Work in progress" },
      { id: "draft-ai", title: "AI proposal", description: "Generated spec" },
      "ticket-draft:p1:draft-ai",
      "ticket-draft:user-1:p1:draft-ai",
      true,
    ],
    [
      "empty primary draft is reused cleanly when proposal opens",
      { id: "draft-empty", title: "", description: "" },
      { id: "draft-ai", title: "AI proposal", description: "Generated spec" },
      "ticket-draft:p1",
      "ticket-draft:user-1:p1",
      false,
    ],
  ] as const)(
    "resolvePersonalDraftOpen: %s",
    (_label, retained, proposed, expectedTabID, expectedStorageKey, expectedKeepPrimary) => {
      const resolved = resolvePersonalDraftOpen({
        projectID: "p1",
        userID: "user-1",
        primaryStorageKey: "ticket-draft:user-1:p1",
        retained,
        proposed,
      });
      expect(resolved.tabID).toBe(expectedTabID);
      expect(resolved.storageKey).toBe(expectedStorageKey);
      expect(resolved.keepPrimaryIntact).toBe(expectedKeepPrimary);
      expect(resolved.draft.title).toBe(proposed.title);
    },
  );

  test.each([
    [
      "closing active tab returns directly to Board instead of cascading into previous tabs",
      [
        { id: "agents:p1", view: "agents", label: "Agents" },
        { id: "ticket:t1", view: "ticket", label: "T1", ticketID: "t1" },
        { id: "ticket:t2", view: "ticket", label: "T2", ticketID: "t2" },
      ] satisfies WorkspaceTab[],
      "ticket:t2",
      undefined,
      false,
      ["agents:p1", "ticket:t1"],
    ],
    [
      "closing inactive tab keeps active window open",
      [
        { id: "agents:p1", view: "agents", label: "Agents" },
        { id: "ticket:t1", view: "ticket", label: "T1", ticketID: "t1" },
        { id: "ticket:t2", view: "ticket", label: "T2", ticketID: "t2" },
      ] satisfies WorkspaceTab[],
      "ticket:t1",
      "ticket:t2",
      true,
      ["agents:p1", "ticket:t2"],
    ],
    [
      "closing last remaining tab falls back to Board",
      [{ id: "ticket:t1", view: "ticket", label: "T1", ticketID: "t1" }] satisfies WorkspaceTab[],
      "ticket:t1",
      undefined,
      false,
      [],
    ],
  ])(
    "closeWorkspaceTab behavior: %s",
    (_label, openOrder, closeID, expectedNextTabID, expectedVisible, expectedRemainingTabIDs) => {
      createRoot((dispose) => {
        try {
          const [projectID, setProjectID] = createSignal<string | undefined>("p1");
          const [selectedTicketID, setSelectedTicketID] = createSignal<string | undefined>();
          const [workspaceVisible, setWorkspaceVisible] = createSignal(false);
          const workspaces = createWorkspaceState(projectID);
          const activeTab = () => {
            if (!workspaceVisible()) return undefined;
            const current = workspaces.current();
            return current?.tabs.find((t) => t.id === current.activeTabID) ?? current?.tabs[0];
          };
          const [chatDock, setChatDock] = createSignal<ChatDock>("expanded");
          const actions = createKabiroWorkspaceActions({
            workspaces,
            workspaceTabs: workspaces.tabs,
            activeWorkspaceTab: activeTab,
            workspaceVisible,
            setWorkspaceVisible,
            setWorkspaceFocusTarget: (() => {}) as never,
            setRuntimeSplit: (() => {}) as never,
            setTicketArtifactMode: (() => {}) as never,
            dockChatIfExpanded: () => {
              if (untrack(chatDock) === "expanded") setChatDock("docked");
            },
            setNarrowSplitPane: (() => {}) as never,
            captureWorkspaceOpener: () => {},
            captureReopenOpener: () => {},
            closeMenus: () => {},
            projectSetup: undefined,
            setupVisible: () => false,
            selectedProject: () => undefined,
            selectedProjectID: projectID,
            setSelectedProjectID: setProjectID,
            selectedTicketID,
            setSelectedTicketID,
            assistantTicketID: () => undefined,
            setChatTarget: (() => {}) as never,
            setChatHistory: (() => {}) as never,
            setDetail: (() => {}) as never,
            setDelivery: (() => {}) as never,
            setConversation: () => {},
            resetAgentView: () => {},
            resetKnowledge: () => {},
            epicProposals: (() => ({})) as never,
            ticketList: () => [],
            setSyncError: (() => {}) as never,
            bumpTicketReadGeneration: () => {},
            clearInboxNavigation: () => {},
            setInboxFeedbackID: () => {},
            refreshTicketDetail: async () => undefined,
            refreshConversation: async () => undefined,
            publishWorkspaceLocation: () => {},
            publishLocation: () => {},
          });

          for (const tab of openOrder) actions.openWorkspaceTab(tab, false);
          flush();
          // Central rule: opening a stage tab docks an expanded chat instead of closing it.
          expect(untrack(chatDock)).toBe("docked");
          actions.closeWorkspaceTab(closeID);
          flush();

          expect(untrack(workspaceVisible)).toBe(expectedVisible);
          expect(untrack(activeTab)?.id).toBe(expectedNextTabID);
          expect(untrack(workspaces.tabs).map((tab) => tab.id)).toEqual(expectedRemainingTabIDs);
          expect(untrack(chatDock)).toBe("docked");
        } finally {
          dispose();
        }
      });
    },
  );

  test.each([["ide" as const], ["system" as const], ["agents" as const]])(
    "chatHistory stack pushes/pops %s coding space and tickets without cycles",
    (codingSpace) => {
      const codingTarget: ChatTarget = { kind: "coding", space: codingSpace };
      const h1 = pushChatHistory([], { kind: "orchestrator" }, { kind: "ticket", ticketID: "t1" });
      expect(h1).toEqual([{ kind: "orchestrator" }]);
      const h2 = pushChatHistory(h1, { kind: "ticket", ticketID: "t1" }, codingTarget);
      expect(h2).toEqual([{ kind: "orchestrator" }, { kind: "ticket", ticketID: "t1" }]);
      // Jumping back to ticket t1 removes cycle
      const h3 = pushChatHistory(h2, codingTarget, { kind: "ticket", ticketID: "t1" });
      expect(h3).toEqual([{ kind: "orchestrator" }, codingTarget]);
      const popped1 = popChatHistory(h3);
      expect(popped1.target).toEqual(codingTarget);
      const popped2 = popChatHistory(popped1.rest);
      expect(popped2.target).toEqual({ kind: "orchestrator" });
      const poppedEmpty = popChatHistory(popped2.rest);
      expect(poppedEmpty.target).toEqual({ kind: "orchestrator" });
    },
  );

  test.each([
    [
      "needs-reply stays waiting only while an open question exists and no later chat messages follow",
      { ticketId: "t1", gate: "needs-reply" as const },
      "ready",
      [{ id: "question:q1", ticketId: "t1", target: "conversation" }],
      false,
      { resolved: false, showCta: true, tagKey: "desktop.statusNeedsYourReply" },
    ],
    [
      "needs-reply marks answered once question is answered even if a requirement proposal remains",
      { ticketId: "t1", gate: "needs-reply" as const },
      "ready",
      [{ id: "requirement:r1", ticketId: "t1", target: "conversation" }],
      false,
      { resolved: true, showCta: false, tagKey: "desktop.statusAnswered" },
    ],
    [
      "needs-reply hides CTA when newer chat messages already follow",
      { ticketId: "t1", gate: "needs-reply" as const },
      "ready",
      [{ id: "question:q1", ticketId: "t1", target: "conversation" }],
      true,
      { resolved: false, showCta: false, tagKey: "desktop.statusNeedsYourReply" },
    ],
    [
      "ready-for-review resolves cleanly with no CTA once reviewed",
      { ticketId: "t1", gate: "ready-for-review" as const },
      "in-progress",
      [],
      false,
      { resolved: true, showCta: false, tagKey: "desktop.statusReviewed" },
    ],
    [
      "delivered is always resolved with no CTA",
      { ticketId: "t1", gate: "delivered" as const },
      "done",
      [],
      false,
      { resolved: true, showCta: false, tagKey: "desktop.statusDelivered" },
    ],
  ])(
    "resolveWorkerBroadcastState: %s",
    (_name, payload, ticketState, needsYou, hasLaterMessages, expected) => {
      expect(
        resolveWorkerBroadcastState(payload, ticketState, needsYou, hasLaterMessages),
      ).toMatchObject(expected);
    },
  );

  const twoLevelOptions: RuntimeContextOption[] = [
    {
      id: "env:staging",
      label: "Live App",
      triggerLabel: "Live App (main)",
      badge: "main",
      group: "project",
      children: [
        { id: "staging:p1:web", label: "web", badge: ":3000", statusTone: "success" },
        { id: "staging:p1:forms", label: "forms", badge: ":4321", statusTone: "warning" },
      ],
    },
    {
      id: "env:attempt:a1",
      label: "Accessibility Audit",
      badge: "TCK-582488",
      group: "ticket",
      children: [{ id: "app:a1:app", label: "App", badge: ":3000", statusTone: "success" }],
    },
  ];

  test.each([
    [
      "matches nested child app inside multi-app environment",
      twoLevelOptions,
      "staging:p1:forms",
      false,
      { optionID: "env:staging", childID: "staging:p1:forms", total: 3 },
    ],
    [
      "matches single-app environment by parent id and exposes its sole child",
      twoLevelOptions,
      "env:attempt:a1",
      false,
      { optionID: "env:attempt:a1", childID: "app:a1:app", total: 3 },
    ],
    [
      "falls back to first option + first child when unknown and no fallback label",
      twoLevelOptions,
      "unknown-id",
      false,
      { optionID: "env:staging", childID: "staging:p1:web", total: 3 },
    ],
    [
      "returns undefined when unknown and fallback label is provided",
      twoLevelOptions,
      "unknown-id",
      true,
      { optionID: undefined, childID: undefined, total: 3 },
    ],
  ] as const)(
    "resolveSelectedRuntimeContext & countRuntimeContextChoices: %s",
    (_label, options, selectedID, hasFallback, expected) => {
      const resolved = resolveSelectedRuntimeContext(options, selectedID, hasFallback);
      expect(resolved?.option.id).toBe(expected.optionID);
      expect(resolved?.child?.id).toBe(expected.childID);
      expect(countRuntimeContextChoices(options)).toBe(expected.total);
    },
  );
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

describe("flat thread-switcher coding sessions and coding composer mode", () => {
  const mkSession = (
    id: string,
    space: PersonalCodingSessionSummary["space"],
    title: string,
    state: PersonalCodingSessionSummary["state"] = "idle",
    updatedAt = "2026-12-09T10:00:00.000Z",
  ): PersonalCodingSessionSummary => ({
    id,
    space,
    title,
    state,
    updatedAt,
  });
  const sysOlder = mkSession(
    "s1",
    "system",
    "Wire OpenTelemetry",
    "idle",
    "2026-12-09T09:00:00.000Z",
  );
  const sysWorking = mkSession(
    "s2",
    "system",
    "Add Redis cache",
    "working",
    "2026-12-09T08:00:00.000Z",
  );
  const agentRecent = mkSession("a1", "agents", "Support Bot", "idle", "2026-12-09T11:00:00.000Z");

  const flatCases = [
    [
      "hides empty studio spaces when idle and not active",
      {
        spaces: [
          { space: "system", label: "System", keywords: "system topologie", sessions: [] },
          { space: "agents", label: "Agents", keywords: "agents workflows", sessions: [] },
          { space: "ide", label: "IDE", keywords: "ide code", sessions: [] },
        ],
        activeSpace: undefined,
        activeSessionId: undefined,
        query: "",
      },
      [],
    ],
    [
      "shows currently open empty studio space so active target stays visible",
      {
        spaces: [
          { space: "system", label: "System", keywords: "system topologie", sessions: [] },
          { space: "agents", label: "Agents", keywords: "agents workflows", sessions: [] },
        ],
        activeSpace: "agents",
        activeSessionId: undefined,
        query: "",
      },
      [{ id: "agents:default", space: "agents", title: "Agents", state: "idle", active: true }],
    ],
    [
      "lists only used sessions flat, sorted by working first then updatedAt desc",
      {
        spaces: [
          {
            space: "system",
            label: "System",
            keywords: "system topologie",
            sessions: [sysOlder, sysWorking],
          },
          {
            space: "agents",
            label: "Agents",
            keywords: "agents workflows",
            sessions: [agentRecent],
          },
          { space: "ide", label: "IDE", keywords: "ide code", sessions: [] },
        ],
        activeSpace: "system",
        activeSessionId: "s1",
        query: "",
      },
      [
        {
          id: "system:s2",
          space: "system",
          title: "Add Redis cache",
          state: "working",
          active: false,
        },
        { id: "agents:a1", space: "agents", title: "Support Bot", state: "idle", active: false },
        {
          id: "system:s1",
          space: "system",
          title: "Wire OpenTelemetry",
          state: "idle",
          active: true,
        },
      ],
    ],
    [
      "search matches session titles across spaces",
      {
        spaces: [
          {
            space: "system",
            label: "System",
            keywords: "system topologie",
            sessions: [sysOlder, sysWorking],
          },
          {
            space: "agents",
            label: "Agents",
            keywords: "agents workflows",
            sessions: [agentRecent],
          },
        ],
        activeSpace: undefined,
        activeSessionId: undefined,
        query: "redis",
      },
      [
        {
          id: "system:s2",
          space: "system",
          title: "Add Redis cache",
          state: "working",
          active: false,
        },
      ],
    ],
    [
      "search reveals empty space by localized keyword so users can jump straight in",
      {
        spaces: [
          { space: "system", label: "System", keywords: "system topologie", sessions: [] },
          { space: "agents", label: "Agents", keywords: "agents workflows", sessions: [] },
        ],
        activeSpace: undefined,
        activeSessionId: undefined,
        query: "topologie",
      },
      [{ id: "system:default", space: "system", title: "System", state: "idle", active: false }],
    ],
  ] as const;

  const switcherTextCases = [
    ["", ["Orchestrator", "Projektassistent"], true],
    ["assistent", ["Orchestrator", "Projektassistent"], true],
    ["agenten", ["Agents", "agents agenten workflows"], true],
    ["unmatched", ["System", "System-Topologie"], false],
  ] as const;

  const modeCases = [
    ["build", "plan"],
    ["plan", "build"],
  ] as const;

  const shortcutCases = [
    [{ key: "Tab", shiftKey: true, altKey: false, ctrlKey: false, metaKey: false }, true],
    [{ key: "Tab", shiftKey: false, altKey: false, ctrlKey: false, metaKey: false }, false],
    [{ key: "Tab", shiftKey: true, altKey: false, ctrlKey: true, metaKey: false }, false],
    [{ key: "Tab", shiftKey: true, altKey: false, ctrlKey: false, metaKey: true }, false],
    [{ key: "Tab", shiftKey: true, altKey: true, ctrlKey: false, metaKey: false }, false],
    [{ key: "Enter", shiftKey: true, altKey: false, ctrlKey: false, metaKey: false }, false],
  ] as const;

  type EvaluatedBundle = {
    flat: Array<
      Array<{
        readonly id: string;
        readonly space: string;
        readonly title: string;
        readonly state: string;
        readonly active: boolean;
      }>
    >;
    text: boolean[];
    modes: string[];
    shortcuts: boolean[];
  };

  let evaluated: Promise<EvaluatedBundle> | undefined;
  function loadEvaluated(): Promise<EvaluatedBundle> {
    if (!evaluated) {
      const payload = JSON.stringify({
        flatInputs: flatCases.map(([, input]) => input),
        textInputs: switcherTextCases.map(([query, fields]) => ({ query, fields })),
        modeInputs: modeCases.map(([current]) => current),
        shortcutInputs: shortcutCases.map(([event]) => event),
      });
      const moduleURL = new URL("./window-header.tsx", import.meta.url).pathname;
      evaluated = (async () => {
        const child = Bun.spawn(
          [
            process.execPath,
            "--conditions=browser",
            "--no-env-file",
            "-e",
            `
            import { mock } from "bun:test";
            const solidWeb = await import("@solidjs/web");
            mock.module("@solidjs/web/jsx-dev-runtime", () => ({ ...solidWeb, jsxDEV: () => null, Fragment: () => null }));
            const mod = await import(${JSON.stringify(moduleURL)});
            const input = JSON.parse(process.env.TREE_TEST_INPUT);
            const out = {
              flat: input.flatInputs.map((item) =>
                mod.resolveFlatCodingThreads(item).map((entry) => ({
                  id: entry.id,
                  space: entry.space,
                  title: entry.title,
                  state: entry.state,
                  active: entry.active,
                })),
              ),
              text: input.textInputs.map((item) => mod.matchesSwitcherText(item.query, ...item.fields)),
              modes: input.modeInputs.map((mode) => mod.toggleCodingMode(mode)),
              shortcuts: input.shortcutInputs.map((event) => mod.isCodingModeShortcut(event)),
            };
            process.stdout.write(JSON.stringify(out));
            `,
          ],
          { stdout: "pipe", stderr: "pipe", env: { ...process.env, TREE_TEST_INPUT: payload } },
        );
        const [stdout, stderr, code] = await Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
          child.exited,
        ]);
        expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
        return JSON.parse(stdout) as EvaluatedBundle;
      })();
    }
    return evaluated;
  }

  test.each(flatCases.map(([label, _input, expected], index) => [label, index, expected] as const))(
    "resolveFlatCodingThreads: %s",
    async (_label, index, expected) => {
      const results = await loadEvaluated();
      expect(results.flat[index]).toEqual([...expected]);
    },
  );

  test.each(
    switcherTextCases.map(([query, _fields, expected], index) => [query, index, expected] as const),
  )("matchesSwitcherText(%j)", async (_query, index, expected) => {
    const results = await loadEvaluated();
    expect(results.text[index]).toBe(expected);
  });

  test.each(modeCases.map(([current, expected], index) => [current, expected, index] as const))(
    "toggleCodingMode(%s) -> %s",
    async (_current, expected, index) => {
      const results = await loadEvaluated();
      expect(results.modes[index]).toBe(expected);
    },
  );

  test.each(shortcutCases.map(([event, expected], index) => [event, expected, index] as const))(
    "isCodingModeShortcut(%o) -> %s",
    async (_event, expected, index) => {
      const results = await loadEvaluated();
      expect(results.shortcuts[index]).toBe(expected);
    },
  );
});

describe("desktop localStorage persistence", () => {
  const userID = "00000000-0000-4000-8000-000000000001";
  const projectID = "00000000-0000-4000-8000-000000000002";
  const ticketID = "00000000-0000-4000-8000-000000000003";

  const readCases = [
    [
      "missing key falls back to default state",
      undefined,
      { chatOpen: false, activeThreadTicketId: null, completedReceipts: [] },
    ],
    [
      "corrupt JSON falls back to default state",
      "{not-json",
      { chatOpen: false, activeThreadTicketId: null, completedReceipts: [] },
    ],
    [
      "invalid schema payload falls back to default state",
      JSON.stringify({
        chatOpen: "yes",
        activeThreadTicketId: "not-a-uuid",
        completedReceipts: [],
      }),
      { chatOpen: false, activeThreadTicketId: null, completedReceipts: [] },
    ],
    [
      "valid persisted state hydrates cleanly",
      JSON.stringify({
        chatOpen: true,
        activeThreadTicketId: ticketID,
        completedReceipts: [
          {
            id: "r1",
            ticketId: ticketID,
            ref: "TCK-1",
            label: "Done",
            completedAt: "2026-12-12T00:00:00.000Z",
          },
        ],
      }),
      {
        chatOpen: true,
        activeThreadTicketId: ticketID,
        completedReceipts: [
          {
            id: "r1",
            ticketId: ticketID,
            ref: "TCK-1",
            label: "Done",
            completedAt: "2026-12-12T00:00:00.000Z",
          },
        ],
      },
    ],
  ] as const;

  let evaluated:
    | Promise<{
        key: string;
        reads: unknown[];
        writtenCount: number;
        writtenChatOpen: boolean;
        writtenTicketId: string | null;
        errorFallback: unknown;
      }>
    | undefined;

  function loadPersistenceResults() {
    if (!evaluated) {
      const moduleURL = new URL("./kabiro-desktop-persistence.ts", import.meta.url).pathname;
      const payload = JSON.stringify({
        userID,
        projectID,
        ticketID,
        rawInputs: readCases.map(([, raw]) => raw ?? null),
      });
      evaluated = (async () => {
        const child = Bun.spawn(
          [
            process.execPath,
            "--conditions=browser",
            "--no-env-file",
            "-e",
            `
            const mod = await import(${JSON.stringify(moduleURL)});
            const input = JSON.parse(process.env.PERSIST_TEST_INPUT);
            const store = new Map();
            let throwMode = false;
            Object.defineProperty(globalThis, "localStorage", {
              configurable: true,
              value: {
                getItem(k) {
                  if (throwMode) throw new Error("blocked");
                  return store.has(k) ? store.get(k) : null;
                },
                setItem(k, v) {
                  if (throwMode) throw new Error("quota");
                  store.set(k, v);
                },
              },
            });
            const key = mod.desktopStateStorageKey(input.userID, input.projectID);
            const reads = input.rawInputs.map((raw) => {
              store.clear();
              if (raw !== null) store.set(key, raw);
              return mod.readStoredDesktopState(input.userID, input.projectID);
            });
            store.clear();
            const receipts = Array.from({ length: 15 }, (_, index) => ({
              id: "receipt-" + index,
              ticketId: input.ticketID,
              ref: "TCK-" + index,
              label: "Receipt " + index,
              completedAt: "2026-12-12T00:00:00.000Z",
            }));
            mod.writeStoredDesktopState(input.userID, input.projectID, {
              chatOpen: true,
              activeThreadTicketId: input.ticketID,
              completedReceipts: receipts,
            });
            const roundTrip = mod.readStoredDesktopState(input.userID, input.projectID);
            throwMode = true;
            mod.writeStoredDesktopState(input.userID, input.projectID, {
              chatOpen: false,
              activeThreadTicketId: null,
              completedReceipts: [],
            });
            const errorFallback = mod.readStoredDesktopState(input.userID, input.projectID);
            process.stdout.write(JSON.stringify({
              key,
              reads,
              writtenCount: roundTrip.completedReceipts.length,
              writtenChatOpen: roundTrip.chatOpen,
              writtenTicketId: roundTrip.activeThreadTicketId,
              errorFallback,
            }));
            `,
          ],
          { stdout: "pipe", stderr: "pipe", env: { ...process.env, PERSIST_TEST_INPUT: payload } },
        );
        const [stdout, stderr, code] = await Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
          child.exited,
        ]);
        expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
        return JSON.parse(stdout);
      })();
    }
    return evaluated;
  }

  test.each(readCases.map(([label, _raw, expected], index) => [label, index, expected] as const))(
    "readStoredDesktopState: %s",
    async (_label, index, expected) => {
      const results = await loadPersistenceResults();
      expect(results.key).toBe(`kabiro:desktop-state:${userID}:${projectID}`);
      expect(results.reads[index]).toEqual(expected);
    },
  );

  test("writeStoredDesktopState caps receipts at 12 and tolerates storage errors", async () => {
    const results = await loadPersistenceResults();
    expect(results.writtenChatOpen).toBe(true);
    expect(results.writtenTicketId).toBe(ticketID);
    expect(results.writtenCount).toBe(12);
    expect(results.errorFallback).toEqual({
      chatOpen: false,
      activeThreadTicketId: null,
      completedReceipts: [],
    });
  });

  test("proposal draft markdown, createdTicketId resolution, and calm preview cold-boot helpers", async () => {
    const assistantURL = new URL("./assistant-thread.tsx", import.meta.url).pathname;
    const previewURL = new URL(
      "../../coding/runtime/runtime-workspace-preview.tsx",
      import.meta.url,
    ).pathname;
    const authoringURL = new URL(
      "../../../../../packages/db/src/ticket-authoring.ts",
      import.meta.url,
    ).pathname;
    const child = Bun.spawn(
      [
        process.execPath,
        "--conditions=browser",
        "--no-env-file",
        "-e",
        `
        import { mock } from "bun:test";
        const solidWeb = await import("@solidjs/web");
        mock.module("@solidjs/web/jsx-dev-runtime", () => ({ ...solidWeb, jsxDEV: () => null, Fragment: () => null }));
        const assistant = await import(${JSON.stringify(assistantURL)});
        const preview = await import(${JSON.stringify(previewURL)});
        const authoring = await import(${JSON.stringify(authoringURL)});
        const markdown = assistant.buildProposalDraftMarkdown("Add CSV export", {
          summary: "Add CSV export",
          acceptanceCriteria: ["Downloads UTF-8 CSV", "Includes header row"],
          nonGoals: ["PDF export"],
        });
        const parsed = authoring.parseInitialRequirementMarkdown(markdown);
        const createdFromPayload = assistant.resolveProposalCreatedTicketID(
          { id: "entry-1", payload: { ticketId: "ticket-99" } },
          [],
        );
        const createdFromBoard = assistant.resolveProposalCreatedTicketID(
          { id: "entry-2", payload: {} },
          [{ id: "entry-2" }],
        );
        const notCreated = assistant.resolveProposalCreatedTicketID(
          { id: "entry-3", payload: {} },
          [{ id: "other" }],
        );
        const coldBootResults = [
          preview.shouldKeepCalmColdBootLoading({ hasLoadedOnce: false, retryable: true, autoFrameRetries: 0 }),
          preview.shouldKeepCalmColdBootLoading({ hasLoadedOnce: false, retryable: true, autoFrameRetries: 2 }),
          preview.shouldKeepCalmColdBootLoading({ hasLoadedOnce: false, retryable: true, autoFrameRetries: 3 }),
          preview.shouldKeepCalmColdBootLoading({ hasLoadedOnce: true, retryable: true, autoFrameRetries: 0 }),
          preview.shouldKeepCalmColdBootLoading({ hasLoadedOnce: false, retryable: false, autoFrameRetries: 0 }),
          preview.shouldKeepCalmColdBootLoading({
            hasLoadedOnce: false,
            retryable: true,
            autoFrameRetries: 0,
            process: { state: "failed", exitCode: 1 },
          }),
        ];
        process.stdout.write(JSON.stringify({
          markdown,
          parsedRequirement: parsed?.requirement,
          createdFromPayload,
          createdFromBoard,
          notCreated,
          coldBootResults,
        }));
        `,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
    const result = JSON.parse(stdout) as {
      markdown: string;
      parsedRequirement: { summary: string; acceptanceCriteria: string[]; nonGoals: string[] };
      createdFromPayload: string;
      createdFromBoard: string;
      notCreated: string | undefined;
      coldBootResults: boolean[];
    };
    expect(result.markdown).not.toContain("Add CSV export\n\nAdd CSV export");
    expect(result.parsedRequirement).toEqual({
      summary: "Add CSV export",
      acceptanceCriteria: ["Downloads UTF-8 CSV", "Includes header row"],
      nonGoals: ["PDF export"],
    });
    expect(result.createdFromPayload).toBe("ticket-99");
    expect(result.createdFromBoard).toBe("entry-2");
    expect(result.notCreated).toBeUndefined();
    expect(result.coldBootResults).toEqual([true, true, false, false, false, false]);
  });
});
