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
  type ChatTarget,
  clampSplitRatio,
  closePane,
  countRuntimeContextChoices,
  createInitialDesktopLayout,
  type DesktopSpaceKind,
  defaultStageSlot,
  desktopSpaceLabel,
  dockChat,
  isSplitSwappable,
  openBeside,
  openSolo,
  openStageSpace,
  planSplitDrop,
  popChatHistory,
  pushChatHistory,
  type RuntimeContextOption,
  resolveDesktopSpace,
  resolvePaneLayout,
  resolvePersonalDraftOpen,
  resolveSelectedRuntimeContext,
  resolveTimelineItemChapter,
  swapPanes,
} from "./desktop-space-state";
import {
  type DesktopContext,
  DesktopWorkspaceProvider,
  selectOpenTicketPills,
  useDesktopWorkspace,
} from "./kabiro-view-models";
import {
  createDesktopCommandState,
  createDesktopLifecycleGuard,
  createKabiroWindowState,
  deferEffect,
  resolveBesideCompanion,
} from "./kabiro-window-state";
import { createKabiroWorkspaceActions } from "./kabiro-workspace-actions";

const noop = () => {};

function withRoot<T>(fn: () => T): T {
  return createRoot((dispose) => {
    try {
      return fn();
    } finally {
      dispose();
    }
  });
}

function makeConversationView(overrides: Record<string, unknown> = {}): ConversationView {
  return {
    projectId: "project-one",
    ticketId: null,
    contextId: "original",
    entries: [],
    ...overrides,
  } as unknown as ConversationView;
}

function makeWindowState(
  projectID: Parameters<typeof createKabiroWindowState>[0]["selectedProjectID"],
  overrides: Partial<Parameters<typeof createKabiroWindowState>[0]> = {},
) {
  return createKabiroWindowState({
    currentWorkspaceState: () => undefined,
    selectedProjectID: projectID,
    selectedProject: () => undefined,
    setProjectMenuOpen: noop as never,
    canManageProject: () => true,
    planningStore: {} as never,
    setError: noop as never,
    ...overrides,
  });
}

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
      onEntry: noop,
    });
    return { dispose, state, selection, setProject };
  });
  try {
    return fn(owned);
  } finally {
    owned.dispose();
  }
}

const SOLID_JSX_MOCK = `
import { mock } from "bun:test";
const solidWeb = await import("@solidjs/web");
mock.module("@solidjs/web/jsx-dev-runtime", () => ({ ...solidWeb, jsxDEV: () => null, Fragment: () => null }));
`;

async function runBrowserEval(
  code: string,
  opts: { env?: Record<string, string>; mockJsx?: boolean } = {},
): Promise<string> {
  const script = opts.mockJsx ? `${SOLID_JSX_MOCK}\n${code}` : code;
  const child = Bun.spawn(
    [process.execPath, "--conditions=browser", "--no-env-file", "-e", script],
    {
      stdout: "pipe",
      stderr: "pipe",
      ...(opts.env ? { env: { ...process.env, ...opts.env } } : {}),
    },
  );
  const [stdout, stderr, codeExit] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  expect({ code: codeExit, stderr }).toEqual({ code: 0, stderr: "" });
  return stdout;
}

describe("conversation-state and selection", () => {
  test("owns read fences, provisional turns/messages, streaming flags, liveProgress, and RAF coalescing", () => {
    withConversationState(({ state, selection, setProject, dispose }) => {
      const view = makeConversationView();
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
      const detach = state.trackStream(new AbortController(), () => "turn-live");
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

      const optimistic = {
        commandId: "cmd-optimistic",
        text: "Plan the onboarding flow",
        createdAt: "2026-12-03T10:00:00.000Z",
        state: "sending" as const,
      };
      publishProvisionalUserMessage(scope, optimistic);
      flush();
      expect(untrack(state.provisionalUserMessages)).toEqual([optimistic]);
      markProvisionalUserMessageFailed(scope, "cmd-optimistic");
      flush();
      expect(untrack(state.provisionalUserMessages)[0]?.state).toBe("failed");
      state.publish(
        makeConversationView({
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
        }),
      );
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
        state.publish(
          makeConversationView({
            turn: {
              id: turnId,
              commandId: "cmd-1",
              state: terminalState,
              engine: "mastra",
              mode: "plan",
              modelId: "test-model",
              skills: [],
            },
          }),
        );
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
    const drainFrames = (ts: number) => {
      for (const [id, cb] of [...frames.entries()]) {
        frames.delete(id);
        cb(ts);
      }
      flush();
    };
    try {
      withConversationState(({ state, selection }) => {
        const scope = untrack(selection.key);
        state.publishProvisional(scope, "turn-1", "Chunk 1");
        state.publishProvisional(scope, "turn-1", "Chunk 1 + 2");
        state.publishProvisional(scope, "turn-1", "Chunk 1 + 2 + 3");
        flush();
        expect(frames.size).toBe(1);
        expect(untrack(state.provisional)).toBeUndefined();
        drainFrames(16);
        expect(untrack(state.provisional)).toEqual({ turnId: "turn-1", text: "Chunk 1 + 2 + 3" });
        state.publishProvisional(scope, "turn-1", "Stale chunk");
        state.clearProvisional(scope, "turn-1");
        drainFrames(32);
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
    expect(splitInlineCode("Pass `() => db.sql\\`SELECT 1\\`` to `status`.")).toEqual([
      { code: false, text: "Pass " },
      { code: true, text: "() => db.sql`SELECT 1`" },
      { code: false, text: " to " },
      { code: true, text: "status" },
      { code: false, text: "." },
    ]);
    for (const plain of [
      "Plain question without code",
      "Keep `unclosed literal",
      "Keep `` empty literal",
    ])
      expect(splitInlineCode(plain)).toEqual([{ code: false, text: plain }]);

    withRoot(() => {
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
      withRoot(() => {
        const [project] = createSignal<string | undefined>("project-one");
        const [ticket] = createSignal<string | undefined>(undefined);
        const [space, setSpace] = createSignal<NonTicketConversationSpace>(storedSpace);
        const selection = createConversationSelection("user-1", project, ticket, space);
        const state = createConversationState({
          projectID: project,
          ticketID: ticket,
          space,
          selection,
          onEntry: noop,
        });
        const view = makeConversationView({ space: storedSpace });
        state.publish(view);
        flush();
        expect(untrack(state.current)).toBe(view);

        setSpace(activeSpace);
        flush();
        expect(untrack(state.current)).toBe(visible ? view : undefined);
      });
    },
  );

  test("preserves cached threads and ready state across Orchestrator <-> Ticket switches", () => {
    withRoot(() => {
      const [project] = createSignal<string | undefined>("project-one");
      const [ticket, setTicket] = createSignal<string | undefined>(undefined);
      const selection = createConversationSelection("user-cache", project, ticket);
      const state = createConversationState({
        projectID: project,
        ticketID: ticket,
        selection,
        onEntry: noop,
      });
      const orchestratorView = makeConversationView({ id: "conv-orch", space: "project" });
      const ticketView = makeConversationView({
        id: "conv-t1",
        ticketId: "ticket-1",
        space: "project",
      });

      expect(untrack(() => selection.isReady())).toBe(false);
      state.publish(orchestratorView);
      flush();
      expect(untrack(() => selection.isReady())).toBe(true);
      expect(untrack(state.current)).toBe(orchestratorView);

      setTicket("ticket-1");
      flush();
      expect(untrack(() => selection.isReady())).toBe(false);
      expect(untrack(state.current)).toBeUndefined();

      state.publish(ticketView);
      flush();
      expect(untrack(() => selection.isReady())).toBe(true);
      expect(untrack(state.current)).toBe(ticketView);

      setTicket(undefined);
      flush();
      expect(untrack(() => selection.isReady())).toBe(true);
      expect(untrack(state.current)).toBe(orchestratorView);

      setTicket("ticket-1");
      flush();
      expect(untrack(() => selection.isReady())).toBe(true);
      expect(untrack(state.current)).toBe(ticketView);
    });
  });
});

describe("desktop-space-state and workspace provider", () => {
  const ticketTab = (n: number, label = `T${n}`): WorkspaceTab => ({
    id: `ticket:t${n}`,
    view: "ticket",
    label,
    ticketID: `t${n}`,
  });

  test("maps tabs to spaces, resolves canonical 1-or-2-pane layouts/transitions/drops, clamps ratios, resolves chapters, and wires provider", () => {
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
      [true, ticketTab(1), "ticket"],
      [true, { id: "settings:p1", view: "settings" as const, label: "Settings" }, "settings"],
    ] as const) {
      expect(resolveDesktopSpace(visible, tab)).toBe(expected);
    }

    const init = createInitialDesktopLayout();
    expect(resolvePaneLayout(init, "board")).toMatchObject({
      split: false,
      primary: "board",
      secondary: null,
    });

    const idePreview = openBeside(init, "ide", "preview", { workspaceVisible: true });
    expect(resolvePaneLayout(idePreview, "my-ide")).toMatchObject({
      split: true,
      primary: "ide",
      secondary: "preview",
      defaultRatio: 54,
    });
    expect(resolvePaneLayout(swapPanes(idePreview), "my-ide")).toMatchObject({
      split: true,
      primary: "preview",
      secondary: "ide",
      defaultRatio: 46,
    });

    const ticketSolo = openStageSpace(init, "document", true);
    expect(resolvePaneLayout(ticketSolo, "ticket")).toMatchObject({
      split: false,
      primary: "document",
      secondary: null,
    });

    const chatDockedTicket = dockChat(ticketSolo, "document");
    expect(resolvePaneLayout(chatDockedTicket, "ticket")).toMatchObject({
      split: true,
      primary: "chat",
      secondary: "document",
      defaultRatio: 36,
    });
    expect(swapPanes(chatDockedTicket)).toEqual(chatDockedTicket);
    expect(openBeside(ticketSolo, "document", "chat")).toMatchObject({
      primary: "chat",
      secondary: "document",
    });

    const chatExpanded = openSolo(openSolo(ticketSolo, "preview"), "chat");
    expect(resolvePaneLayout(chatExpanded, "ticket")).toMatchObject({
      split: false,
      primary: "chat",
      secondary: null,
    });
    expect(resolvePaneLayout(dockChat(chatExpanded, "document"), "ticket")).toMatchObject({
      split: true,
      primary: "chat",
      secondary: "preview",
    });
    expect(resolvePaneLayout(closePane(chatExpanded, "chat", "document"), "ticket")).toMatchObject({
      split: false,
      primary: "preview",
      secondary: null,
    });
    expect(closePane(chatDockedTicket, "document", "document")).toMatchObject({
      workspaceVisible: false,
      primary: "chat",
      secondary: "board",
    });

    expect(openBeside(init, "board", "board")).toMatchObject({ primary: "board", secondary: null });
    for (const space of ["board", "my-ide", "live-app"] as const) {
      expect(
        resolvePaneLayout(openBeside(init, defaultStageSlot(space), "document"), space),
      ).toMatchObject({ split: false, secondary: null });
    }

    const ticketIdeSwapped = swapPanes(openBeside(ticketSolo, "document", "ide"));
    expect(resolvePaneLayout(ticketIdeSwapped, "ticket", "TCK-123456")).toMatchObject({
      split: true,
      primary: "ide",
      secondary: "document",
      primaryLabel: "Branch IDE",
      secondaryLabel: "TCK-123456",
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

    const soloBoard = resolvePaneLayout(init, "board");
    const chatBoard = resolvePaneLayout(dockChat(init, "board"), "board");
    expect(chatBoard).toMatchObject({
      split: true,
      primary: "chat",
      secondary: "board",
      primaryLabel: "Assistant",
      secondaryLabel: "Home",
    });
    for (const [layout, slot, side, expected] of [
      [
        soloBoard,
        "document",
        "left",
        { companion: "board", desiredLeft: "document", desiredRight: "board" },
      ],
      [
        soloBoard,
        "document",
        "right",
        { companion: "board", desiredLeft: "board", desiredRight: "document" },
      ],
      [
        chatBoard,
        "document",
        "left",
        { companion: "board", desiredLeft: "document", desiredRight: "board" },
      ],
      [
        chatBoard,
        "document",
        "right",
        { companion: "chat", desiredLeft: "chat", desiredRight: "document" },
      ],
      [
        chatBoard,
        "chat",
        "right",
        { companion: "board", desiredLeft: "chat", desiredRight: "board" },
      ],
      [
        chatBoard,
        "board",
        "left",
        { companion: "chat", desiredLeft: "chat", desiredRight: "board" },
      ],
    ] as const) {
      expect(planSplitDrop(layout, slot, side)).toEqual(expected);
    }

    expect(isSplitSwappable(soloBoard)).toBe(false);
    expect(isSplitSwappable(chatBoard)).toBe(false);
    const wikiBoard = resolvePaneLayout(
      openBeside(init, "document", "board", { workspaceVisible: true }),
      "wiki",
    );
    expect(isSplitSwappable(wikiBoard)).toBe(true);
    expect(resolveBesideCompanion(openBeside(init, "chat", "board"))).toBe("chat");
    expect(resolveBesideCompanion(openBeside(init, "ide", "board"))).toBe("ide");
    expect(resolveBesideCompanion(openBeside(init, "board", "preview"))).toBe("preview");
    expect(resolveBesideCompanion(init)).toBe("board");

    expect(() => withRoot(() => useDesktopWorkspace())).toThrow(
      "useDesktopWorkspace must be used within a DesktopWorkspaceProvider",
    );
    const desktopCtx = { tag: "desktop-context" } as unknown as DesktopContext;
    let observed: DesktopContext | undefined;
    withRoot(() => {
      const provided = DesktopWorkspaceProvider({
        value: desktopCtx,
        get children() {
          observed = useDesktopWorkspace();
          return null;
        },
      });
      if (typeof provided === "function") (provided as () => unknown)();
    });
    expect(observed).toBe(desktopCtx);
  });

  test.each([
    ["agents", "document", "Agents"],
    ["system", "document", "System"],
    ["ticket-draft", "document", "My Draft"],
    ["ticket", "document", "TCK-111111"],
    ["wiki", "document", "Wiki"],
    ["board", "board", "Home"],
    ["my-ide", "ide", "IDE"],
    ["live-app", "preview", "Preview"],
  ] as const)(
    "canonical chat pane (closed | docked | expanded) and desktopSpaceLabel stay orthogonal for %s stage",
    (space, stageSlot, expectedStageLabel) => {
      const base = openStageSpace(createInitialDesktopLayout(), stageSlot, space !== "board");
      expect(resolvePaneLayout(base, space)).toMatchObject({
        split: false,
        primary: stageSlot,
        secondary: null,
      });
      const docked = dockChat(base, stageSlot);
      expect(resolvePaneLayout(docked, space)).toMatchObject({
        split: true,
        primary: "chat",
        secondary: stageSlot,
      });
      expect(resolvePaneLayout(openSolo(docked, "chat"), space)).toMatchObject({
        split: false,
        primary: "chat",
        secondary: null,
      });
      expect(desktopSpaceLabel(space, { ticketRef: "TCK-111111", draftTitle: "My Draft" })).toBe(
        expectedStageLabel,
      );
    },
  );

  test.each([
    [
      "draft tab stays visible alongside 3+ open tickets",
      [
        { id: "ticket-draft:p1", view: "ticket-draft", label: "Auth redesign" },
        ticketTab(1, "One"),
        ticketTab(2, "Two"),
        ticketTab(3, "Three"),
        ticketTab(4, "Four"),
      ] satisfies WorkspaceTab[],
      "ticket-draft" as DesktopSpaceKind,
      { id: "ticket-draft:p1", view: "ticket-draft", label: "Auth redesign" } as WorkspaceTab,
      ["ticket-draft:p1", "ticket:t2", "ticket:t3", "ticket:t4"],
      "ticket-draft:p1",
    ],
    [
      "ticket pill active while draft remains accessible",
      [
        ticketTab(1, "One"),
        { id: "ticket-draft:p1", view: "ticket-draft", label: "New ticket" },
      ] satisfies WorkspaceTab[],
      "ticket" as DesktopSpaceKind,
      ticketTab(1, "One"),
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
      expect(pills.find((pill) => pill.kind === "draft")).toBeDefined();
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

  const threeTabs: WorkspaceTab[] = [
    { id: "agents:p1", view: "agents", label: "Agents" },
    ticketTab(1),
    ticketTab(2),
  ];

  test.each([
    [
      "closing active tab returns directly to Board instead of cascading into previous tabs",
      threeTabs,
      "ticket:t2",
      undefined,
      false,
      ["agents:p1", "ticket:t1"],
    ],
    [
      "closing inactive tab keeps active window open",
      threeTabs,
      "ticket:t1",
      "ticket:t2",
      true,
      ["agents:p1", "ticket:t2"],
    ],
    [
      "closing last remaining tab falls back to Board",
      [ticketTab(1)],
      "ticket:t1",
      undefined,
      false,
      [],
    ],
  ] as const)(
    "closeWorkspaceTab behavior: %s",
    (_label, openOrder, closeID, expectedNextTabID, expectedVisible, expectedRemainingTabIDs) => {
      withRoot(() => {
        const [projectID, setProjectID] = createSignal<string | undefined>("p1");
        const [selectedTicketID, setSelectedTicketID] = createSignal<string | undefined>();
        const workspaces = createWorkspaceState(projectID);
        const windowState = makeWindowState(projectID, {
          currentWorkspaceState: workspaces.current,
        });
        windowState.openSolo("chat");
        const actions = createKabiroWorkspaceActions({
          core: {
            workspaces,
            windowState,
            signals: {
              selectedProjectID: projectID,
              setSelectedProjectID: setProjectID,
              selectedTicketID,
              setSelectedTicketID,
              assistantTicketID: () => undefined,
              setChatTarget: noop as never,
              setChatHistory: noop as never,
              setDetail: noop as never,
              setDelivery: noop as never,
              epicProposals: (() => ({})) as never,
              setSyncError: noop as never,
            } as never,
            board: { selectedProject: () => undefined, ticketList: () => [] } as never,
            conversationState: { replace: noop } as never,
            projectSetup: undefined,
            setupVisible: () => false,
            lifecycle: createDesktopLifecycleGuard(),
          },
          agentState: { resetAgentView: noop },
          resetKnowledge: noop,
          clearInboxNavigation: noop,
          setInboxFeedbackID: noop,
          refreshTicketDetail: async () => undefined,
          refreshConversation: async () => undefined,
          publishWorkspaceLocation: noop,
          publishLocation: noop,
        });

        for (const tab of openOrder) actions.openWorkspaceTab(tab, false);
        flush();
        expect(untrack(windowState.layoutState)).toMatchObject({
          primary: "chat",
          secondary: "document",
        });
        actions.closeWorkspaceTab(closeID);
        flush();

        expect(untrack(windowState.workspaceVisible)).toBe(expectedVisible);
        expect(untrack(windowState.activeWorkspaceTab)?.id).toBe(expectedNextTabID);
        expect(untrack(workspaces.tabs).map((tab) => tab.id)).toEqual([...expectedRemainingTabIDs]);
        expect(untrack(windowState.agentOpen)).toBe(true);
        expect(untrack(windowState.chatExpanded)).toBe(false);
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
      const h3 = pushChatHistory(h2, codingTarget, { kind: "ticket", ticketID: "t1" });
      expect(h3).toEqual([{ kind: "orchestrator" }, codingTarget]);
      const popped1 = popChatHistory(h3);
      expect(popped1.target).toEqual(codingTarget);
      const popped2 = popChatHistory(popped1.rest);
      expect(popped2.target).toEqual({ kind: "orchestrator" });
      expect(popChatHistory(popped2.rest).target).toEqual({ kind: "orchestrator" });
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
      "needs-reply keeps CTA visible while still waiting even if other chat messages follow",
      { ticketId: "t1", gate: "needs-reply" as const },
      "ready",
      [{ id: "question:q1", ticketId: "t1", target: "conversation" }],
      true,
      { resolved: false, showCta: true, tagKey: "desktop.statusNeedsYourReply" },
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
      { resolved: true, showCta: false, tagKey: "common.published" },
    ],
  ])(
    "resolveWorkerBroadcastState: %s",
    (_name, payload, ticketState, needsYou, _later, expected) => {
      expect(resolveWorkerBroadcastState(payload, ticketState, needsYou)).toMatchObject(expected);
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
      "staging:p1:forms",
      false,
      { optionID: "env:staging", childID: "staging:p1:forms", total: 3 },
    ],
    [
      "matches single-app environment by parent id and exposes its sole child",
      "env:attempt:a1",
      false,
      { optionID: "env:attempt:a1", childID: "app:a1:app", total: 3 },
    ],
    [
      "falls back to first option + first child when unknown and no fallback label",
      "unknown-id",
      false,
      { optionID: "env:staging", childID: "staging:p1:web", total: 3 },
    ],
    [
      "returns undefined when unknown and fallback label is provided",
      "unknown-id",
      true,
      { optionID: undefined, childID: undefined, total: 3 },
    ],
  ] as const)(
    "resolveSelectedRuntimeContext & countRuntimeContextChoices: %s",
    (_label, selectedID, hasFallback, expected) => {
      const resolved = resolveSelectedRuntimeContext(twoLevelOptions, selectedID, hasFallback);
      expect(resolved?.option.id).toBe(expected.optionID);
      expect(resolved?.child?.id).toBe(expected.childID);
      expect(countRuntimeContextChoices(twoLevelOptions)).toBe(expected.total);
    },
  );
});

describe("assistant-presentation", () => {
  const ticketA = "00000000-0000-4000-8000-00000000000a";
  const ticketB = "00000000-0000-4000-8000-00000000000b";
  const changeBId = "00000000-0000-4000-8000-0000000000bb";
  const buildExpected = {
    selectedChangeID: undefined,
    threadChangeID: changeBId,
    conversationMode: "build" as const,
    agentViewLoaded: true,
    agentCanRun: true,
    canPromptBuild: true,
    visibleCount: 1,
  };

  test.each([
    ["Home -> Build ticket thread", undefined, ticketB, buildExpected],
    ["Ticket A viewed while Chat stays on Build Ticket B", ticketA, ticketB, buildExpected],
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
      const conversation = makeConversationView({
        id: "conv-b",
        projectId: "proj-1",
        ticketId: assistantTicketID ?? null,
        mode: assistantTicketID === ticketB ? "build" : "plan",
        version: 1,
        contexts: [],
        isActiveCoding: assistantTicketID === ticketB,
        activeCodingContextId: null,
        contextId: null,
        turn: null,
      });

      const observed = withRoot(() => {
        const [selTicket] = createSignal(selectedTicketID);
        const [obsChange] = createSignal<string | undefined>(changeB.id);
        const [prep] = createSignal<undefined>(undefined);
        const [proj] = createSignal<string | undefined>("proj-1");
        const [corr] = createSignal<string | undefined>(undefined);
        const [ans] = createSignal<undefined>(undefined);
        const [open] = createSignal(true);
        const [detail] = createSignal<undefined>(undefined);
        const [agentSignal] = createSignal(agent);
        const p = createAssistantPresentation({
          core: {
            userID: "user-1",
            signals: {
              selectedTicketID: selTicket,
              implementationPreparation: prep,
              selectedProjectID: proj,
              assistantTicketID: () => assistantTicketID,
              detail,
              correctionTarget: corr,
              pendingInterviewAnswer: ans,
            },
            board: { changeFor: (id) => (id === ticketB ? changeB : undefined) },
            permissions: { canDevelopProject: () => true },
            windowState: { agentOpen: open },
            conversationSelection: {
              key: () => `proj-1:${assistantTicketID ?? "none"}:original`,
            },
            conversationState: { current: () => conversation },
            assistantPending: () => false,
          },
          agentState: {
            observedAgentChangeID: obsChange,
            agent: agentSignal,
            agentCommandScope: (kind, id) => `${kind}:${id ?? "none"}`,
            messageDrafts: new Map(),
            agentCommandIds: {
              forInput: () => "cmd-1",
              latest: () => undefined,
              forget: () => false,
            },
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
      });
      expect(observed).toEqual(expected);
    },
  );
});

describe("window-state-machine, command-state, and board-projection", () => {
  test("window state menus, layout transitions, deferEffect, and lifecycle guard", () => {
    withRoot(() => {
      const [projectID] = createSignal<string | undefined>("p1");
      let projectMenuSynced = false;
      const win = makeWindowState(projectID, {
        setProjectMenuOpen: ((v: boolean) => {
          projectMenuSynced = v;
          return v;
        }) as never,
      });
      expect(untrack(win.activeMenu)).toBe("none");
      win.toggleMenu("project-menu");
      expect(untrack(win.activeMenu)).toBe("project-menu");
      expect(projectMenuSynced).toBe(true);
      win.toggleMenu("profile-menu");
      expect(untrack(win.activeMenu)).toBe("profile-menu");
      expect(projectMenuSynced).toBe(false);
      win.toggleMenu("profile-menu");
      expect(untrack(win.activeMenu)).toBe("none");
      win.setActiveMenu("wallpaper-menu");
      win.closeMenus();
      expect(untrack(win.activeMenu)).toBe("none");

      expect(untrack(win.backgroundPickerExpanded)).toBe(false);
      win.setBackgroundPickerExpanded((v) => !v);
      expect(untrack(win.backgroundPickerExpanded)).toBe(true);
    });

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
    await runBrowserEval(`
      import assert from "node:assert/strict";
      import { createRoot, createMemo, createSignal, flush } from "solid-js";
      import { createBoardProjection } from "./apps/kabiro/src/app/desktop/board-projection";
      const empty = { data: () => [], loading: () => false, error: () => undefined, retry() {} };
      createRoot((dispose) => {
        const [tickets, setTickets] = createSignal([{ id: "prerequisite", title: "First", state: "inbox" }]);
        const [edges, setEdges] = createSignal([]);
        const [changes, setChanges] = createSignal([]);
        const view = createMemo(() => createBoardProjection({
          changes, dependencies: { ...empty, data: edges }, attempts: () => [],
          projects: empty, selectedProjectID: () => undefined, projectSearchQuery: () => "",
          tickets: { ...empty, data: tickets }, ticketLimit: () => 200, history: empty,
          historyLimit: () => 50, prerequisiteTickets: empty,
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
    `);
  });
});

describe("first-conversation and promotion-retry command fixtures", () => {
  const firstConversationScenarios = [
    "first",
    "before-completion",
    "recovered",
    "recovered-failed",
    "recovered-stopped",
    "recovered-uncertain",
    "recovered-running",
    "recovered-missing",
    "recovered-other",
  ] as const;

  const promotionRetryScenarios = [
    "failed",
    "stopped",
    "cleanup-retry",
    "switch-ticket",
    "ready",
    "starting",
    "another-ticket",
  ] as const;

  type ScenarioResults = Record<string, { ok: true } | { ok: false; error: string }>;
  let firstConvResults: Promise<ScenarioResults> | undefined;
  let promotionResults: Promise<ScenarioResults> | undefined;

  function loadFirstConversationResults(): Promise<ScenarioResults> {
    if (!firstConvResults) {
      const agentsURL = new URL("../../platform/server-functions/agents.ts", import.meta.url)
        .pathname;
      const contractsURL = new URL("../../agents/orchestrator/contracts.ts", import.meta.url)
        .pathname;
      const agentStateURL = new URL("./kabiro-agent-state.ts", import.meta.url).pathname;
      const commandsURL = new URL("./conversation-commands.ts", import.meta.url).pathname;
      firstConvResults = runBrowserEval(`
        import { mock } from "bun:test";
        import assert from "node:assert/strict";
        import { conversationViewSchema } from ${JSON.stringify(contractsURL)};
        import { createAgentCommandIds } from ${JSON.stringify(agentStateURL)};

        let active = null;
        mock.module(${JSON.stringify(agentsURL)}, () => ({
          sendConversationMessage: async (args) => active.send(args),
          getConversation: async () => ({ ok: true, value: active.getSaved() }),
          answerConversationQuestion: () => { throw new Error("No answer was commissioned"); },
          stopConversationTurn: async () => ({ ok: true, value: active.getSaved() }),
        }));
        const { createConversationCommands } = await import(${JSON.stringify(commandsURL)});

        const recoveryNotices = {
          "recovered-failed": "Your message was saved, but the Project Agent could not finish its response.",
          "recovered-stopped": "Your message was saved. The Project Agent was stopped before completing its response.",
          "recovered-uncertain": "Your message was saved. The response outcome is unconfirmed; no request was replayed.",
          "recovered-running": "Your message was saved. The Project Agent is still working; no request was replayed.",
          "recovered-missing": "Your message was saved, but its response could not be confirmed. No request was replayed.",
          "recovered-other": "Your message was saved, but its response could not be confirmed. No request was replayed.",
        };
        const recoveryStates = {
          "recovered-failed": "failed",
          "recovered-stopped": "stopped",
          "recovered-uncertain": "uncertain",
        };
        const noop = () => {};
        const out = {};

        for (const scenario of ${JSON.stringify(firstConversationScenarios)}) {
          try {
            const projectID = crypto.randomUUID();
            const ticketID = crypto.randomUUID();
            const contextID = crypto.randomUUID();
            const otherContextID = crypto.randomUUID();
            const turnID = crypto.randomUUID();
            const initial = conversationViewSchema.parse({
              id: crypto.randomUUID(), projectId: projectID, ticketId: ticketID,
              mode: "plan", version: 1, contextId: contextID, entries: [],
            });
            const completed = conversationViewSchema.parse({
              ...initial,
              version: 2,
              entries: [{
                id: crypto.randomUUID(), ordinal: 1, kind: "question", actor: "project-agent",
                mode: "plan", body: "Which behavior should the help explain?",
                payload: {}, citations: [], createdAt: new Date().toISOString(),
              }],
            });
            let saved = completed, current, key = \`assistant:\${projectID}:\${ticketID}:original\`;
            const pending = new Set(), publications = [], errors = [];
            let commissions = 0, refreshes = 0, pendingAtAdmission = false, sentContext;
            const switchContext = () => {
              current = { ...initial, contextId: otherContextID };
              key = \`assistant:\${projectID}:\${ticketID}:\${otherContextID}\`;
            };
            active = {
              getSaved: () => saved,
              send: async (args) => {
                commissions++;
                sentContext = args.data[1].contextId;
                pendingAtAdmission = pending.has(key);
                saved = conversationViewSchema.parse({
                  ...completed,
                  turn: {
                    id: turnID, commandId: args.data[1].commandId, state: "completed",
                    engine: "mastra", mode: "plan", modelId: "owned-no-provider", skills: [],
                  },
                  entries: [
                    { ...completed.entries[0], id: crypto.randomUUID(), kind: "user-message", actor: "user", payload: { commandId: args.data[1].commandId }, ordinal: 1 },
                    { ...completed.entries[0], ordinal: 2 },
                  ],
                });
                if (scenario.startsWith("recovered-")) {
                  if (scenario === "recovered-missing") delete saved.turn;
                  else if (saved.turn) {
                    saved.turn = {
                      ...saved.turn,
                      state: recoveryStates[scenario] ?? "running",
                      ...(scenario === "recovered-other" ? { commandId: crypto.randomUUID(), state: "completed" } : {}),
                    };
                  }
                  saved.entries = saved.entries.filter((entry) => entry.kind === "user-message");
                }
                return {
                  ok: true,
                  value: new ReadableStream({
                    start(controller) {
                      controller.enqueue({ type: "admitted", turnId: turnID });
                      if (scenario.startsWith("recovered")) {
                        controller.error(new Error("Controlled stream disconnection after server completion"));
                        return;
                      }
                      if (scenario === "before-completion") switchContext();
                      controller.enqueue({ type: "complete", conversation: saved });
                      controller.close();
                    },
                  }),
                };
              },
            };
            const commands = createConversationCommands({
              core: {
                signals: {
                  selectedProjectID: () => projectID,
                  assistantTicketID: () => ticketID,
                  selectedTicketID: () => ticketID,
                  setSelectedTicketID: () => ticketID,
                  detail: () => ({ ticket: { id: ticketID, state: "ready" } }),
                  clarificationOrigins: new Set(),
                },
                studio: {},
                windowState: { setAgentOpen: () => true },
                conversationSelection: { key: () => key },
                conversationState: {
                  current: () => current,
                  publish(value) {
                    current = value;
                    if (value) {
                      publications.push(value);
                      key = \`assistant:\${projectID}:\${ticketID}:\${value.contextId ?? "original"}\`;
                    }
                  },
                  publishProvisional: noop,
                  clearProvisional: noop,
                  trackStream: () => noop,
                },
                lifecycle: { disposed: false },
                async mutate(operation, _current, pendingKey) {
                  pending.add(pendingKey);
                  try { return { ok: true, value: await operation() }; }
                  catch (cause) { errors.push(String(cause)); return { ok: false }; }
                  finally { pending.delete(pendingKey); }
                },
                setError: (message) => { errors.push(message); return message; },
                assistantContextLoading: () => false,
                assistantPending: () => pending.has(key),
              },
              agentState: {
                agentCommandScope: () => \`\${projectID}:\${ticketID}:message\`,
                agentCommandIds: createAgentCommandIds(),
                acknowledgeCommand: noop,
              },
              presentation: {
                canPromptBuild: () => false,
                pendingInterview: () => false,
                threadChange: () => undefined,
              },
              reads: {
                refreshConversation: async () => { refreshes++; },
                refreshTicketDetail: async () => undefined,
              },
              promptAgent: async () => {},
              moveTicket: async () => true,
            });
            await commands.beginRequirementsInterview("full-planning");
            if (!scenario.startsWith("recovered")) assert.deepEqual(errors, []);
            if (scenario === "first") {
              assert(current?.entries.some((entry) => entry.kind === "question"), "First Planning must display its completed question without reload");
              assert.equal(commissions, 1, "Exactly one model commission");
              assert.equal(sentContext, undefined, "First Planning sends directly without a mode pre-flight");
              assert.equal(pendingAtAdmission, true, "Keep first Planning busy while its context is prepared");
              assert.equal(refreshes, 1, "Observe the admitted turn");
              assert.equal(publications.length, 1, "Publish the completed conversation once");
            } else if (scenario === "recovered") {
              assert(current?.entries.some((entry) => entry.kind === "question"), "Recover the saved completed answer by observation");
              assert.equal(errors.at(-1), "", "A recovered completed turn must clear the transport error, not claim Agent failure");
              assert.equal(commissions, 1, "Recovery must not repeat inference");
            } else if (scenario in recoveryNotices) {
              assert.equal(errors.at(-1), recoveryNotices[scenario]);
              assert.equal(commissions, 1, "Recovery must not repeat inference");
              assert.equal(current?.entries.length, 1, "Keep the saved user message without inventing a response");
            } else {
              assert.equal(current?.contextId, otherContextID, "Do not overwrite a later human context selection");
              assert.equal(commissions, scenario === "before-mode" ? 0 : 1);
            }
            assert.equal(pending.size, 0);
            out[scenario] = { ok: true };
          } catch (cause) {
            out[scenario] = { ok: false, error: cause instanceof Error ? cause.stack || cause.message : String(cause) };
          }
        }
        process.stdout.write(JSON.stringify(out));
      `).then((stdout) => JSON.parse(stdout) as ScenarioResults);
    }
    return firstConvResults;
  }

  function loadPromotionRetryResults(): Promise<ScenarioResults> {
    if (!promotionResults) {
      const agentsURL = new URL("../../platform/server-functions/agents.ts", import.meta.url)
        .pathname;
      const planningURL = new URL("../../platform/server-functions/planning.ts", import.meta.url)
        .pathname;
      const codingURL = new URL("../../platform/server-functions/coding.ts", import.meta.url)
        .pathname;
      const deliveryURL = new URL("../../coding/delivery/contracts.ts", import.meta.url).pathname;
      const agentStateURL = new URL("./kabiro-agent-state.ts", import.meta.url).pathname;
      const commandsURL = new URL("./ticket-commands.ts", import.meta.url).pathname;
      promotionResults = runBrowserEval(`
        import { mock } from "bun:test";
        import assert from "node:assert/strict";
        import { deliveryViewSchema } from ${JSON.stringify(deliveryURL)};
        import { createAgentCommandIds } from ${JSON.stringify(agentStateURL)};

        const unused = () => { throw new Error("Uncommissioned command"); };
        let active = null;
        mock.module(${JSON.stringify(agentsURL)}, () => ({ confirmEpicProposal: unused }));
        mock.module(${JSON.stringify(planningURL)}, () => ({
          createTicketFollowUp: unused, getTicketDetail: unused, implementTicket: unused,
          restoreTicket: unused, saveTicketDocument: unused, saveTicketTechnicalDesign: unused, trashTicket: unused,
        }));
        mock.module(${JSON.stringify(codingURL)}, () => ({
          stopRuntimeAttempt: (args) => active.stop(args),
          approveDelivery: unused,
          resumeVerification: unused,
          retryCandidateReview: unused,
          retryStagingPromotion: (args) => active.retry(args),
        }));
        const { createTicketCommands } = await import(${JSON.stringify(commandsURL)});

        const out = {};
        for (const scenario of ${JSON.stringify(promotionRetryScenarios)}) {
          try {
            const changeID = crypto.randomUUID();
            const projectID = crypto.randomUUID();
            const implementationID = crypto.randomUUID();
            const replacementID = crypto.randomUUID();
            const promotionID = crypto.randomUUID();
            const scope = \`retry-promotion:\${changeID}\`;
            const ids = createAgentCommandIds();
            const events = [], errors = [], acknowledgements = [], publications = [];
            let selected = scenario === "another-ticket" ? crypto.randomUUID() : changeID;
            let stops = 0;
            const state = ["ready", "starting", "stopped"].includes(scenario) ? scenario : "failed";
            const delivery = deliveryViewSchema.parse({
              openReviewThreads: 0, mergeState: "succeeded", promotionState: "failed",
              promotionId: promotionID, replacementRuntimeAttemptId: replacementID, replacementRuntimeState: state,
            });
            active = {
              stop: async ({ data }) => {
                assert.deepEqual(data, [replacementID]);
                assert.notEqual(data[0], implementationID);
                assert(ids.latest(scope), "Retain the deliberate retry identity before cleanup");
                events.push("stop");
                stops++;
                if (scenario === "cleanup-retry" && stops === 1)
                  return { ok: false, status: 503, message: "Owned cleanup remains unconfirmed" };
                if (scenario === "switch-ticket") selected = crypto.randomUUID();
                return { ok: true, value: { id: replacementID, projectId: projectID, runtimeKind: "staging", state: "stopped" } };
              },
              retry: async ({ data: [id, input] }) => {
                events.push("retry");
                assert.equal(id, changeID);
                assert.equal(input.promotionId, promotionID);
                assert.equal(input.commandId, ids.latest(scope)?.commandId);
                if (state === "ready" || state === "starting")
                  return { ok: false, status: 409, message: "Replacement is not eligible for cleanup" };
                assert(stops > 0, "A fresh Preview cannot precede cleanup of its failed predecessor");
                return { ok: true, value: { ...delivery, promotionState: "starting" } };
              },
            };
            const commands = createTicketCommands({
              core: {
                signals: { delivery: () => delivery, setDelivery: (value) => void publications.push(value) },
                board: {}, planning: {}, permissions: {}, windowState: {},
                mutate: async (operation) => {
                  try { return { ok: true, value: await operation() }; }
                  catch (error) { errors.push(error instanceof Error ? error.message : String(error)); return { ok: false }; }
                },
              },
              agentState: {
                agentCommandScope: () => scope,
                agentCommandIds: ids,
                acknowledgeCommand: (key, command) => {
                  assert.equal(key, scope);
                  acknowledgements.push(command);
                  ids.forget(key, command);
                },
              },
              presentation: { selectedChange: () => ({ id: selected, runtimeAttemptId: implementationID }) },
              workspaceActions: {},
              reads: { refreshLifecycleState: async () => void events.push("refresh") },
            });
            await commands.retryPromotion(changeID);
            if (scenario === "another-ticket") {
              assert.deepEqual(events, []);
              assert.equal(acknowledgements.length, 0);
            } else if (state === "ready" || state === "starting") {
              assert.deepEqual(events, ["retry"]);
              assert.equal(acknowledgements.length, 0);
              assert.equal(publications.length, 0);
            } else {
              if (scenario === "cleanup-retry") {
                assert.deepEqual(events, ["stop"]);
                assert.equal(acknowledgements.length, 0);
                assert.equal(publications.length, 0);
                const original = ids.latest(scope)?.commandId;
                assert(original);
                await commands.retryPromotion(changeID);
                assert.deepEqual(acknowledgements, [original]);
                assert.deepEqual(events, ["stop", "stop", "retry", "refresh"]);
              } else {
                assert.deepEqual(events, ["stop", "retry", "refresh"]);
                assert.equal(acknowledgements.length, 1);
              }
              assert.equal(publications.length, scenario === "switch-ticket" ? 0 : 1);
              assert.equal(ids.latest(scope), undefined);
            }
            assert.equal(errors.length, scenario === "cleanup-retry" || state === "ready" || state === "starting" ? 1 : 0);
            out[scenario] = { ok: true };
          } catch (cause) {
            out[scenario] = { ok: false, error: cause instanceof Error ? cause.stack || cause.message : String(cause) };
          }
        }
        process.stdout.write(JSON.stringify(out));
      `).then((stdout) => JSON.parse(stdout) as ScenarioResults);
    }
    return promotionResults;
  }

  test.each(firstConversationScenarios)("first-conversation scenario: %s", async (scenario) => {
    expect((await loadFirstConversationResults())[scenario]).toEqual({ ok: true });
  });

  test.each(promotionRetryScenarios)("promotion-retry scenario: %s", async (scenario) => {
    expect((await loadPromotionRetryResults())[scenario]).toEqual({ ok: true });
  });
});

describe("flat thread-switcher coding sessions and coding composer mode", () => {
  const mkSession = (
    id: string,
    space: PersonalCodingSessionSummary["space"],
    title: string,
    state: PersonalCodingSessionSummary["state"] = "idle",
    updatedAt = "2026-12-09T10:00:00.000Z",
  ): PersonalCodingSessionSummary => ({ id, space, title, state, updatedAt });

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

  const spaceMeta = {
    system: { space: "system", label: "System", keywords: "system topologie" },
    agents: { space: "agents", label: "Agents", keywords: "agents workflows" },
    ide: { space: "ide", label: "IDE", keywords: "ide code" },
  } as const;
  const mkSpace = (
    space: keyof typeof spaceMeta,
    sessions: PersonalCodingSessionSummary[] = [],
  ) => ({
    ...spaceMeta[space],
    sessions,
  });

  const flatCases = [
    [
      "hides empty studio spaces when idle and not active",
      {
        spaces: [mkSpace("system"), mkSpace("agents"), mkSpace("ide")],
        activeSpace: undefined,
        activeSessionId: undefined,
        query: "",
      },
      [],
    ],
    [
      "shows currently open empty studio space so active target stays visible",
      {
        spaces: [mkSpace("system"), mkSpace("agents")],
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
          mkSpace("system", [sysOlder, sysWorking]),
          mkSpace("agents", [agentRecent]),
          mkSpace("ide"),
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
        spaces: [mkSpace("system", [sysOlder, sysWorking]), mkSpace("agents", [agentRecent])],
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
        spaces: [mkSpace("system"), mkSpace("agents")],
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

  const keyEvt = (
    key: string,
    mods: Partial<{ shiftKey: boolean; altKey: boolean; ctrlKey: boolean; metaKey: boolean }> = {},
  ) => ({ key, shiftKey: false, altKey: false, ctrlKey: false, metaKey: false, ...mods });

  const shortcutCases = [
    [keyEvt("Tab", { shiftKey: true }), true],
    [keyEvt("Tab"), false],
    [keyEvt("Tab", { shiftKey: true, ctrlKey: true }), false],
    [keyEvt("Tab", { shiftKey: true, metaKey: true }), false],
    [keyEvt("Tab", { shiftKey: true, altKey: true }), false],
    [keyEvt("Enter", { shiftKey: true }), false],
  ] as const;

  const chatHeaderCases = [
    [
      "orchestrator default",
      { target: { kind: "orchestrator" }, companionVisible: false },
      { icon: "agent", title: "Orchestrator" },
    ],
    [
      "IDE chat beside open IDE avoids duplicate IDE title on fresh session",
      { target: { kind: "coding", space: "ide" }, companionVisible: true, branch: "main" },
      { icon: "agent", title: "New session", subtitle: "main", subtitleMono: true },
    ],
    [
      "IDE chat beside open IDE shows active session title + branch without repeating IDE",
      {
        target: { kind: "coding", space: "ide" },
        companionVisible: true,
        sessionTitle: "Fix header layout",
        branch: "feat/headers",
      },
      { icon: "agent", title: "Fix header layout", subtitle: "feat/headers", subtitleMono: true },
    ],
    [
      "IDE chat ignores generic session title matching the space label",
      {
        target: { kind: "coding", space: "ide" },
        companionVisible: true,
        sessionTitle: "IDE",
        branch: "main",
      },
      { icon: "agent", title: "New session", subtitle: "main", subtitleMono: true },
    ],
    [
      "IDE chat without IDE pane beside it includes IDE context",
      { target: { kind: "coding", space: "ide" }, companionVisible: false, branch: "main" },
      { icon: "agent", title: "IDE chat", subtitle: "main", subtitleMono: true },
    ],
    [
      "titled Agents chat without Agents pane shows space + branch subtitle",
      {
        target: { kind: "coding", space: "agents" },
        companionVisible: false,
        sessionTitle: "Add support agent",
        branch: "main",
      },
      { icon: "agent", title: "Add support agent", subtitle: "Agents · main" },
    ],
    [
      "ticket chat beside same open ticket avoids repeating ticket ref",
      {
        target: { kind: "ticket", ticketID: "t1" },
        companionVisible: true,
        ticketRef: "TCK-111111",
        ticketTitle: "Unify window headers",
        ticketImplementationSelected: false,
      },
      { icon: "agent", title: "Ticket chat" },
    ],
    [
      "ticket coding agent beside same open ticket shows Coding Agent role",
      {
        target: { kind: "ticket", ticketID: "t1" },
        companionVisible: true,
        ticketRef: "TCK-111111",
        ticketTitle: "Unify window headers",
        ticketImplementationSelected: true,
      },
      { icon: "agent", title: "Coding Agent" },
    ],
    [
      "ticket chat without open ticket pane shows ref and title",
      {
        target: { kind: "ticket", ticketID: "t1" },
        companionVisible: false,
        ticketRef: "TCK-111111",
        ticketTitle: "Unify window headers",
        ticketImplementationSelected: true,
      },
      {
        icon: "agent",
        ref: "TCK-111111",
        title: "Unify window headers",
        subtitle: "Coding Agent",
      },
    ],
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
    chatHeaders: Array<{
      readonly icon: string;
      readonly ref?: string | undefined;
      readonly title: string;
      readonly subtitle?: string | undefined;
      readonly subtitleMono?: boolean | undefined;
    }>;
  };

  let evaluated: Promise<EvaluatedBundle> | undefined;
  function loadEvaluated(): Promise<EvaluatedBundle> {
    if (!evaluated) {
      const payload = JSON.stringify({
        flatInputs: flatCases.map(([, input]) => input),
        textInputs: switcherTextCases.map(([query, fields]) => ({ query, fields })),
        modeInputs: modeCases.map(([current]) => current),
        shortcutInputs: shortcutCases.map(([event]) => event),
        chatHeaderInputs: chatHeaderCases.map(([, input]) => input),
      });
      const moduleURL = new URL("./window-header.tsx", import.meta.url).pathname;
      evaluated = runBrowserEval(
        `
        const mod = await import(${JSON.stringify(moduleURL)});
        const input = JSON.parse(process.env.TREE_TEST_INPUT);
        const out = {
          flat: input.flatInputs.map((item) =>
            mod.resolveFlatCodingThreads(item).map((e) => ({
              id: e.id, space: e.space, title: e.title, state: e.state, active: e.active,
            })),
          ),
          text: input.textInputs.map((item) => mod.matchesSwitcherText(item.query, ...item.fields)),
          modes: input.modeInputs.map((mode) => mod.toggleCodingMode(mode)),
          shortcuts: input.shortcutInputs.map((event) => mod.isCodingModeShortcut(event)),
          chatHeaders: input.chatHeaderInputs.map((item) => mod.resolveChatHeaderIdentity(item)),
        };
        process.stdout.write(JSON.stringify(out));
        `,
        { env: { TREE_TEST_INPUT: payload }, mockJsx: true },
      ).then((stdout) => JSON.parse(stdout) as EvaluatedBundle);
    }
    return evaluated;
  }

  test.each(flatCases.map(([label, _input, expected], index) => [label, index, expected] as const))(
    "resolveFlatCodingThreads: %s",
    async (_label, index, expected) => {
      expect((await loadEvaluated()).flat[index]).toEqual([...expected]);
    },
  );

  test.each(
    switcherTextCases.map(([query, _fields, expected], index) => [query, index, expected] as const),
  )("matchesSwitcherText(%j)", async (_query, index, expected) => {
    expect((await loadEvaluated()).text[index]).toBe(expected);
  });

  test.each(modeCases.map(([current, expected], index) => [current, expected, index] as const))(
    "toggleCodingMode(%s) -> %s",
    async (_current, expected, index) => {
      expect((await loadEvaluated()).modes[index]).toBe(expected);
    },
  );

  test.each(shortcutCases.map(([event, expected], index) => [event, expected, index] as const))(
    "isCodingModeShortcut(%o) -> %s",
    async (_event, expected, index) => {
      expect((await loadEvaluated()).shortcuts[index]).toBe(expected);
    },
  );

  test.each(
    chatHeaderCases.map(([label, _input, expected], index) => [label, index, expected] as const),
  )("resolveChatHeaderIdentity: %s", async (_label, index, expected) => {
    expect((await loadEvaluated()).chatHeaders[index]).toEqual(expected);
  });
});

describe("desktop localStorage persistence", () => {
  const userID = "00000000-0000-4000-8000-000000000001";
  const projectID = "00000000-0000-4000-8000-000000000002";
  const ticketID = "00000000-0000-4000-8000-000000000003";
  const defaultState = { chatOpen: false, activeThreadTicketId: null };
  const validStored = {
    chatOpen: true,
    activeThreadTicketId: ticketID,
  };

  const readCases = [
    ["missing key falls back to default state", undefined, defaultState],
    ["corrupt JSON falls back to default state", "{not-json", defaultState],
    [
      "invalid schema payload falls back to default state",
      JSON.stringify({
        chatOpen: "yes",
        activeThreadTicketId: "not-a-uuid",
      }),
      defaultState,
    ],
    ["valid persisted state hydrates cleanly", JSON.stringify(validStored), validStored],
  ] as const;

  let evaluated:
    | Promise<{
        key: string;
        reads: unknown[];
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
      evaluated = runBrowserEval(
        `
        const mod = await import(${JSON.stringify(moduleURL)});
        const input = JSON.parse(process.env.PERSIST_TEST_INPUT);
        const store = new Map();
        let throwMode = false;
        Object.defineProperty(globalThis, "localStorage", {
          configurable: true,
          value: {
            getItem(k) { if (throwMode) throw new Error("blocked"); return store.has(k) ? store.get(k) : null; },
            setItem(k, v) { if (throwMode) throw new Error("quota"); store.set(k, v); },
          },
        });
        const key = mod.desktopStateStorageKey(input.userID, input.projectID);
        const reads = input.rawInputs.map((raw) => {
          store.clear();
          if (raw !== null) store.set(key, raw);
          return mod.readStoredDesktopState(input.userID, input.projectID);
        });
        store.clear();
        mod.writeStoredDesktopState(input.userID, input.projectID, {
          chatOpen: true, activeThreadTicketId: input.ticketID,
        });
        const roundTrip = mod.readStoredDesktopState(input.userID, input.projectID);
        throwMode = true;
        mod.writeStoredDesktopState(input.userID, input.projectID, {
          chatOpen: false, activeThreadTicketId: null,
        });
        const errorFallback = mod.readStoredDesktopState(input.userID, input.projectID);
        process.stdout.write(JSON.stringify({
          key, reads,
          writtenChatOpen: roundTrip.chatOpen,
          writtenTicketId: roundTrip.activeThreadTicketId,
          errorFallback,
        }));
        `,
        { env: { PERSIST_TEST_INPUT: payload } },
      ).then((stdout) => JSON.parse(stdout));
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

  test("writeStoredDesktopState round-trips and tolerates storage errors", async () => {
    const results = await loadPersistenceResults();
    expect(results.writtenChatOpen).toBe(true);
    expect(results.writtenTicketId).toBe(ticketID);
    expect(results.errorFallback).toEqual(defaultState);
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
    const stdout = await runBrowserEval(
      `
      const assistant = await import(${JSON.stringify(assistantURL)});
      const preview = await import(${JSON.stringify(previewURL)});
      const authoring = await import(${JSON.stringify(authoringURL)});
      const markdown = assistant.buildProposalDraftMarkdown("Add CSV export", {
        summary: "Add CSV export",
        acceptanceCriteria: ["Downloads UTF-8 CSV", "Includes header row"],
        nonGoals: ["PDF export"],
      });
      const parsed = authoring.parseInitialRequirementMarkdown(markdown);
      const createdFromPayload = assistant.resolveProposalCreatedTicketID({ id: "entry-1", payload: { ticketId: "ticket-99" } }, []);
      const createdFromBoard = assistant.resolveProposalCreatedTicketID({ id: "entry-2", payload: {} }, [{ id: "entry-2" }]);
      const notCreated = assistant.resolveProposalCreatedTicketID({ id: "entry-3", payload: {} }, [{ id: "other" }]);
      const coldBootResults = [
        preview.shouldKeepCalmColdBootLoading({ hasLoadedOnce: false, retryable: true, autoFrameRetries: 0 }),
        preview.shouldKeepCalmColdBootLoading({ hasLoadedOnce: false, retryable: true, autoFrameRetries: 2 }),
        preview.shouldKeepCalmColdBootLoading({ hasLoadedOnce: false, retryable: true, autoFrameRetries: 3 }),
        preview.shouldKeepCalmColdBootLoading({ hasLoadedOnce: true, retryable: true, autoFrameRetries: 0 }),
        preview.shouldKeepCalmColdBootLoading({ hasLoadedOnce: false, retryable: false, autoFrameRetries: 0 }),
        preview.shouldKeepCalmColdBootLoading({ hasLoadedOnce: false, retryable: true, autoFrameRetries: 0, process: { state: "failed", exitCode: 1 } }),
      ];
      process.stdout.write(JSON.stringify({
        markdown, parsedRequirement: parsed?.requirement, createdFromPayload, createdFromBoard, notCreated, coldBootResults,
      }));
      `,
      { mockJsx: true },
    );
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
