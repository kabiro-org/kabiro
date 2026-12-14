import { describe, expect, test } from "bun:test";
import { createRoot, createSignal, flush, untrack } from "solid-js";
import type { NonTicketConversationSpace } from "#domain/conversation";
import type { ConversationView } from "../../agents/orchestrator/contracts";
import { createConversationSelection } from "../../agents/orchestrator/selection";
import type { PersonalCodingSessionSummary } from "../../coding/workspace/contracts";
import { createWorkspaceState } from "../../coding/workspace/state";
import type { WorkspaceTab } from "../../shared/workspace-tabs";
import { buildPersonalThreadItems, resolveWorkerBroadcastState } from "./assistant-presentation";
import { createBoardProjection } from "./board-projection";
import { createConversationState } from "./conversation-state";
import {
  type ChatTarget,
  clampSplitRatio,
  closePane,
  countRuntimeContextChoices,
  createInitialDesktopLayout,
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
  DesktopWorkspaceContext,
  isRunningProjectChange,
  selectOpenTicketPills,
  useDesktopWorkspace,
} from "./kabiro-view-models";
import {
  createDesktopCommandState,
  createDesktopLifecycleGuard,
  createKabiroWindowState,
  createKabiroWorkspaceActions,
  deferEffect,
  desktopStateStorageKey,
  readStoredDesktopState,
  resolveBesideCompanion,
  writeStoredDesktopState,
} from "./kabiro-window-state";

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
    setTicket: (v: string | undefined) => void;
    setSpace: (v: NonTicketConversationSpace) => void;
    dispose: () => void;
  }) => T,
  opts: { userID?: string; space?: NonTicketConversationSpace } = {},
): T {
  const owned = createRoot((dispose) => {
    const [project, setProject] = createSignal<string | undefined>("project-one");
    const [ticket, setTicket] = createSignal<string | undefined>(undefined);
    const [space, setSpace] = createSignal<NonTicketConversationSpace>(opts.space ?? "project");
    const spaceAccessor = opts.space ? space : undefined;
    const selection = createConversationSelection(
      opts.userID ?? "owned-user",
      project,
      ticket,
      spaceAccessor,
    );
    const state = createConversationState({
      projectID: project,
      ticketID: ticket,
      ...(spaceAccessor ? { space: spaceAccessor } : {}),
      selection,
      onEntry: noop,
    });
    return { dispose, state, selection, setProject, setTicket, setSpace };
  });
  try {
    return fn(owned);
  } finally {
    owned.dispose();
  }
}

describe("conversation-state and selection", () => {
  test("scopes published views, caches per context, and fences stale reads", () => {
    withConversationState(({ state, selection, setProject, setTicket }) => {
      const r1 = state.beginRead();
      const r2 = state.beginRead();
      expect(state.currentRead(r1)).toBe(false);
      expect(state.currentRead(r2)).toBe(true);

      const projView = makeConversationView({ contextId: "original" });
      state.publish(projView);
      expect(state.current()).toEqual(projView);
      expect(selection.isReady()).toBe(true);

      setTicket("ticket-1");
      flush();
      expect(state.current()).toBeUndefined();
      const ticketView = makeConversationView({ ticketId: "ticket-1", contextId: "original" });
      state.publish(ticketView);
      expect(state.current()).toEqual(ticketView);

      setTicket(undefined);
      flush();
      expect(state.current()).toEqual(projView);

      setProject("project-two");
      flush();
      expect(state.current()).toBeUndefined();
    });
  });

  test("manages provisional user messages, failure state, and persistence pruning", () => {
    withConversationState(({ state, selection }) => {
      const scope = selection.key();
      const optimistic = {
        commandId: "cmd-1",
        text: "Build the dashboard",
        createdAt: "2026-01-01T00:00:00.000Z",
        state: "sending" as const,
      };
      state.publishProvisionalUserMessage(scope, optimistic);
      expect(state.provisionalUserMessages()).toEqual([optimistic]);

      state.markProvisionalUserMessageFailed(scope, "cmd-1");
      expect(state.provisionalUserMessages()[0]?.state).toBe("failed");

      state.publishProvisionalUserMessage(scope, { ...optimistic, commandId: "cmd-2" });
      expect(state.provisionalUserMessages().map((m) => m.commandId)).toEqual(["cmd-2"]);

      state.publish(
        makeConversationView({
          entries: [
            {
              id: "e-1",
              kind: "user-message",
              actor: "user",
              mode: "plan",
              body: "Build the dashboard",
              citations: [],
              payload: { commandId: "cmd-2" },
              createdAt: "2026-01-01T00:00:01.000Z",
            },
          ],
        }),
      );
      expect(state.provisionalUserMessages()).toEqual([]);

      state.publishProvisionalUserMessage(scope, { ...optimistic, commandId: "cmd-3" });
      state.clearProvisionalUserMessage(scope, "cmd-3");
      expect(state.provisionalUserMessages()).toEqual([]);
    });
  });

  test("tracks active streams, provisional answers, and clears settled turn state", () => {
    withConversationState(({ state, selection }) => {
      const scope = selection.key();
      const controller = new AbortController();
      const detach = state.trackStream(controller, () => "turn-1");
      expect(state.isStreamingTurn("turn-1")).toBe(true);
      expect(state.activeStreamTurnId()).toBe("turn-1");

      state.publishProvisional(scope, "turn-1", "Draft answer");
      state.publishProgress(scope, "turn-1", { phase: "searching", completedLookups: 2 });
      expect(state.provisional()?.text).toBe("Draft answer");
      expect(state.liveProgress()?.phase).toBe("searching");

      state.publish(
        makeConversationView({
          turn: { id: "turn-1", state: "completed", commandId: "c1" },
        }),
      );
      expect(controller.signal.aborted).toBe(true);
      expect(state.provisional()).toBeUndefined();
      expect(state.liveProgress()).toBeUndefined();
      detach();
      expect(state.isStreamingTurn("turn-1")).toBe(false);
    });
  });

  test("isolates non-ticket studio conversation spaces", () => {
    withConversationState(
      ({ state, setSpace }) => {
        const systemView = makeConversationView({ space: "system" });
        state.publish(systemView);
        expect(state.current()?.space).toBe("system");
        setSpace("agents");
        flush();
        expect(state.current()).toBeUndefined();
      },
      { space: "system" },
    );
  });
});

describe("desktop-space-state and layout transitions", () => {
  test.each([
    [false, undefined, "board", "board"],
    [true, { id: "t1", view: "ticket", label: "T1", ticketID: "t1" }, "ticket", "document"],
    [true, { id: "ide:1", view: "ide", label: "IDE" }, "my-ide", "ide"],
    [true, { id: "p:1", view: "preview", label: "Preview" }, "live-app", "preview"],
    [true, { id: "k:1", view: "knowledge", label: "Wiki" }, "wiki", "document"],
    [true, { id: "s:1", view: "system", label: "System" }, "system", "document"],
    [true, { id: "a:1", view: "agents", label: "Agents" }, "agents", "document"],
  ] as const)("resolves space and default stage slot for %s / %o", (visible, tab, space, slot) => {
    expect(resolveDesktopSpace(visible, tab as WorkspaceTab | undefined)).toBe(space);
    expect(defaultStageSlot(space)).toBe(slot);
  });

  test("solo, split, swap, dockChat, and closePane maintain layout invariants", () => {
    const initial = createInitialDesktopLayout();
    expect(initial).toEqual({
      workspaceVisible: false,
      primary: "board",
      secondary: null,
      narrowPane: "primary",
    });

    const docked = dockChat(initial, "board");
    expect(docked.primary).toBe("chat");
    expect(docked.secondary).toBe("board");
    expect(isSplitSwappable(docked)).toBe(false);

    const soloChat = openSolo(docked, "chat");
    expect(soloChat.secondary).toBeNull();
    expect(soloChat.returnSlot).toBe("board");

    const undocked = closePane(soloChat, "chat", "board");
    expect(undocked.primary).toBe("board");

    const idePreview = openBeside(initial, "ide", "preview", { workspaceVisible: true });
    expect(isSplitSwappable(idePreview)).toBe(true);
    expect(swapPanes(idePreview)).toMatchObject({ primary: "preview", secondary: "ide" });

    const chatRightNormalized = openBeside(initial, "document", "chat", { workspaceVisible: true });
    expect(chatRightNormalized).toMatchObject({ primary: "chat", secondary: "document" });

    const closedDocWithChat = closePane(chatRightNormalized, "document", "document");
    expect(closedDocWithChat).toMatchObject({
      workspaceVisible: false,
      primary: "chat",
      secondary: "board",
    });

    const stageWithChat = openStageSpace(docked, "document", true);
    expect(stageWithChat).toMatchObject({
      workspaceVisible: true,
      primary: "chat",
      secondary: "document",
    });

    const resolved = resolvePaneLayout(
      { workspaceVisible: false, primary: "document", secondary: "board", narrowPane: "primary" },
      "board",
    );
    expect(resolved.primary).toBe("board");
    expect(resolved.secondary).toBeNull();
    expect(resolved.split).toBe(false);
  });

  test("planSplitDrop, clampSplitRatio, and resolveBesideCompanion", () => {
    const soloBoard = resolvePaneLayout(createInitialDesktopLayout(), "board");
    expect(planSplitDrop(soloBoard, "ide", "right")).toEqual({
      companion: "board",
      desiredLeft: "board",
      desiredRight: "ide",
    });
    expect(planSplitDrop(soloBoard, "chat", "right")).toEqual({
      companion: "board",
      desiredLeft: "chat",
      desiredRight: "board",
    });
    expect(clampSplitRatio(10, 1000)).toBeGreaterThanOrEqual(32);
    expect(clampSplitRatio(95, 1000)).toBeLessThanOrEqual(68);
    expect(clampSplitRatio(40, 500)).toBe(50);

    expect(
      resolveBesideCompanion({
        workspaceVisible: true,
        primary: "chat",
        secondary: "document",
        narrowPane: "primary",
      }),
    ).toBe("chat");
    expect(
      resolveBesideCompanion({
        workspaceVisible: true,
        primary: "ide",
        secondary: null,
        narrowPane: "primary",
      }),
    ).toBe("ide");
  });

  test("chat history push/pop deduplicates and bounds length", () => {
    const t1: ChatTarget = { kind: "ticket", ticketID: "t1" };
    const t2: ChatTarget = { kind: "ticket", ticketID: "t2" };
    const orch: ChatTarget = { kind: "orchestrator" };
    const h1 = pushChatHistory([], orch, t1);
    const h2 = pushChatHistory(h1, t1, t2);
    expect(h2).toEqual([orch, t1]);
    expect(popChatHistory(h2)).toEqual({ target: t1, rest: [orch] });
    expect(popChatHistory([])).toEqual({ target: orch, rest: [] });
  });

  test("resolvePersonalDraftOpen preserves dirty retained drafts when opening a proposal", () => {
    const base = {
      projectID: "p1",
      userID: "u1",
      primaryStorageKey: "ticket-draft:u1:p1",
      retained: { id: "d1", title: "My draft", description: "Work in progress" },
      proposed: { id: "d2", title: "Proposed", description: "Spec" },
    };
    const res = resolvePersonalDraftOpen(base);
    expect(res.keepPrimaryIntact).toBe(true);
    expect(res.tabID).toBe("ticket-draft:p1:d2");
    expect(res.storageKey).toBe("ticket-draft:u1:p1:d2");

    const clean = resolvePersonalDraftOpen({
      ...base,
      retained: { id: "d1", title: "", description: "" },
    });
    expect(clean.keepPrimaryIntact).toBe(false);
    expect(clean.tabID).toBe("ticket-draft:p1");
  });

  test("desktopSpaceLabel, timeline chapters, and runtime context selection", () => {
    expect(desktopSpaceLabel("ticket", { ticketRef: "TCK-1234" })).toBe("TCK-1234");
    expect(desktopSpaceLabel("ticket-draft", { draftTitle: "New flow" })).toBe("New flow");
    expect(
      resolveTimelineItemChapter(
        { kind: "conversation", entry: { mode: "plan", kind: "assistant-message" } },
        false,
      ),
    ).toBe("Planning");
    expect(resolveTimelineItemChapter({ kind: "change-agent" }, false)).toBe("Implementation");
    expect(
      resolveTimelineItemChapter(
        { kind: "conversation", entry: { mode: "plan", kind: "assistant-message" } },
        true,
      ),
    ).toBe("Review & revisions");

    const options: RuntimeContextOption[] = [
      {
        id: "env:staging",
        label: "Live App",
        group: "project",
        children: [
          { id: "staging:p1:app", label: "App" },
          { id: "staging:p1:admin", label: "Admin" },
        ],
      },
    ];
    expect(countRuntimeContextChoices(options)).toBe(2);
    expect(resolveSelectedRuntimeContext(options, "staging:p1:admin", false)?.child?.label).toBe(
      "Admin",
    );
    expect(resolveSelectedRuntimeContext(options, "missing", true)).toBeUndefined();
  });
});

describe("assistant-presentation and view models", () => {
  test("resolveWorkerBroadcastState resolves pending vs completed gates", () => {
    const activeNeedsYou = [{ id: "inbox-1", ticketId: "t1", target: "review" as const }];
    const ready = resolveWorkerBroadcastState(
      { ticketId: "t1", gate: "ready-for-review" },
      "in-progress",
      activeNeedsYou,
    );
    expect(ready.resolved).toBe(false);
    expect(ready.showCta).toBe(true);

    const delivered = resolveWorkerBroadcastState(
      { ticketId: "t1", gate: "ready-for-review" },
      "done",
      [],
    );
    expect(delivered.resolved).toBe(true);
    expect(delivered.showCta).toBe(false);
  });

  test("buildPersonalThreadItems groups tool calls and preserves prose turns", () => {
    const items = buildPersonalThreadItems([
      { id: "u1", role: "user", text: "Fix bug", createdAt: 1, tools: [] },
      {
        id: "a1",
        role: "assistant",
        text: "Done.",
        createdAt: 2,
        tools: [{ name: "edit", title: "Edit file", status: "completed" }],
      },
    ]);
    expect(items.map((i) => i.kind)).toEqual(["message", "activity-group", "message"]);
  });

  test("selectOpenTicketPills limits ticket pills to last 3 while keeping all drafts", () => {
    const tabs: WorkspaceTab[] = [
      { id: "ticket-draft:p1", view: "ticket-draft", label: "Draft" },
      { id: "ticket:1", view: "ticket", label: "One", ticketID: "1" },
      { id: "ticket:2", view: "ticket", label: "Two", ticketID: "2" },
      { id: "ticket:3", view: "ticket", label: "Three", ticketID: "3" },
      { id: "ticket:4", view: "ticket", label: "Four", ticketID: "4" },
    ];
    const pills = selectOpenTicketPills({
      tabs,
      desktopSpace: "ticket",
      activeTab: tabs[4],
      selectedTicketID: "4",
    });
    expect(pills.map((p) => p.id)).toEqual(["ticket-draft:p1", "ticket:2", "ticket:3", "ticket:4"]);
    expect(pills.find((p) => p.id === "ticket:4")?.active).toBe(true);
  });

  test("isRunningProjectChange and DesktopWorkspaceContext", () => {
    expect(isRunningProjectChange({ projectId: "p1", state: "working" } as never, "p1")).toBe(true);
    expect(isRunningProjectChange({ projectId: "p1", state: "delivered" } as never, "p1")).toBe(
      false,
    );

    withRoot(() => {
      const marker = { ok: true } as never;
      let read: unknown;
      const provided: unknown = DesktopWorkspaceContext({
        value: marker,
        get children() {
          read = useDesktopWorkspace();
          return null;
        },
      });
      if (typeof provided === "function") (provided as () => void)();
      expect(read).toBe(marker);
    });
  });
});

describe("window-state, command-state, board-projection, and localStorage persistence", () => {
  test("window state menus, deferEffect, and lifecycle guard", () => {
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
      win.closeMenus();
      expect(untrack(win.activeMenu)).toBe("none");
    });

    const queue: Array<() => void> = [];
    let ran = false;
    deferEffect(
      (cb) => void queue.push(cb),
      () => {
        ran = true;
        return undefined;
      },
    )();
    for (const cb of queue.splice(0)) cb();
    expect(ran).toBe(false);

    const guard = createDesktopLifecycleGuard();
    const r1 = guard.beginModelAvailabilityRead();
    const r2 = guard.beginModelAvailabilityRead();
    expect(guard.isCurrentModelAvailabilityRead(r1)).toBe(false);
    expect(guard.isCurrentModelAvailabilityRead(r2)).toBe(true);
    guard.dispose();
    expect(guard.disposed).toBe(true);
    expect(guard.isCurrentModelAvailabilityRead(r2)).toBe(false);
  });

  test("command-state tracks pending ownership across navigation and fences errors", async () => {
    await withRoot(async () => {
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
      second.reject(new Error("old context failed"));
      expect(await b).toEqual({ ok: false });
      expect(commands.error()).toBe("");
      expect(commands.pendingContexts()["project-a:ticket-a"]).toBeUndefined();

      expect(
        await commands.mutate(async () => {
          throw new Error("Save failed");
        }),
      ).toEqual({ ok: false });
      expect(commands.error()).toBe("Save failed");
      expect(await commands.mutate(async () => 42)).toEqual({ ok: true, value: 42 });
      expect(commands.error()).toBe("");
    });
  });

  test("createBoardProjection computes blockers and resolved prerequisites", () => {
    const empty = { data: () => [], loading: () => false, error: () => undefined, retry: noop };
    const projectFor = (
      tickets: Array<Record<string, unknown>>,
      edges: Array<{ ticketId: string; prerequisiteId: string }>,
      changes: Array<Record<string, unknown>>,
    ) =>
      withRoot(() => {
        const [selectedProjectID] = createSignal<string | undefined>(undefined);
        const [projectSearchQuery] = createSignal("");
        const [ticketLimit] = createSignal(200);
        const [historyLimit] = createSignal(50);
        const [boardHistoryOpen] = createSignal(false);
        return createBoardProjection({
          changes: () => changes as never,
          dependencies: { ...empty, data: () => edges as never },
          attempts: () => [],
          projects: empty as never,
          selectedProjectID,
          projectSearchQuery,
          tickets: { ...empty, data: () => tickets as never },
          ticketLimit,
          history: empty as never,
          historyLimit,
          prerequisiteTickets: empty as never,
          trashTickets: empty as never,
          detail: () => undefined,
          epics: empty as never,
          boardHistoryOpen,
        });
      });

    const open = projectFor([{ id: "prerequisite", title: "First", state: "inbox" }], [], []);
    expect(open.blockersFor("next")).toEqual([]);

    const blocked = projectFor(
      [{ id: "prerequisite", title: "First", state: "inbox" }],
      [{ ticketId: "next", prerequisiteId: "prerequisite" }],
      [],
    );
    expect(blocked.blockersFor("next")[0]?.title).toBe("First");

    const delivered = projectFor(
      [{ id: "prerequisite", title: "Finished", state: "done" }],
      [{ ticketId: "next", prerequisiteId: "prerequisite" }],
      [
        {
          ticketId: "prerequisite",
          state: "delivered",
          verificationState: "succeeded",
          mergeState: "succeeded",
          promotionState: "succeeded",
        },
      ],
    );
    expect(delivered.blockersFor("next")).toEqual([]);
    expect(delivered.prerequisitesFor("next")[0]?.title).toBe("Finished");
  });

  test("workspace actions select/discard tickets and close tabs cleanly", () => {
    withRoot(() => {
      const [projectID, setProjectID] = createSignal<string | undefined>("p1");
      const [ticketID, setTicketID] = createSignal<string | undefined>(undefined);
      const workspaces = createWorkspaceState(projectID);
      const win = makeWindowState(projectID, { currentWorkspaceState: workspaces.current });
      const published: unknown[] = [];
      const actions = createKabiroWorkspaceActions({
        core: {
          workspaces,
          windowState: win,
          signals: {
            selectedProjectID: projectID,
            setSelectedProjectID: setProjectID,
            selectedTicketID: ticketID,
            setSelectedTicketID: setTicketID,
            assistantTicketID: () => undefined,
            epicProposals: () => ({}),
            setDetail: noop,
            setDelivery: noop,
            setSyncError: noop,
            setChatTarget: noop as never,
            setChatHistory: noop as never,
            setCrossProjectReturn: noop as never,
          } as never,
          board: {
            ticketList: () => [{ id: "t1", title: "Ship it" } as never],
            selectedProject: () => undefined,
          } as never,
          conversationState: { replace: noop } as never,
          projectSetup: undefined,
          setupVisible: () => false,
        },
        agentState: { resetAgentView: noop },
        resetKnowledge: noop,
        clearInboxNavigation: noop,
        setInboxFeedbackID: noop,
        refreshTicketDetail: async () => undefined,
        refreshConversation: async () => undefined,
        publishWorkspaceLocation: (tab) => void published.push(tab?.id),
        publishLocation: (loc) => void published.push(loc),
      });

      actions.selectTicket("t1", false, false, true);
      flush();
      expect(ticketID()).toBe("t1");
      expect(win.workspaceVisible()).toBe(true);
      expect(published.at(-1)).toBe("ticket:t1");

      actions.discardUnavailableTicket("t1");
      flush();
      expect(ticketID()).toBeUndefined();
      expect(win.workspaceVisible()).toBe(false);
    });
  });

  test.each([
    ["missing key", undefined, { chatOpen: false, activeThreadTicketId: null }],
    ["corrupt JSON", "{not-json", { chatOpen: false, activeThreadTicketId: null }],
    [
      "invalid schema",
      JSON.stringify({ chatOpen: "yes", activeThreadTicketId: "not-a-uuid" }),
      { chatOpen: false, activeThreadTicketId: null },
    ],
    [
      "valid persisted state",
      JSON.stringify({
        chatOpen: true,
        activeThreadTicketId: "00000000-0000-4000-8000-000000000003",
      }),
      { chatOpen: true, activeThreadTicketId: "00000000-0000-4000-8000-000000000003" },
    ],
  ] as const)("readStoredDesktopState / writeStoredDesktopState: %s", (_label, raw, expected) => {
    const userID = "00000000-0000-4000-8000-000000000001";
    const projectID = "00000000-0000-4000-8000-000000000002";
    const key = desktopStateStorageKey(userID, projectID);
    const store = new Map<string, string>();
    let throwMode = false;
    const prevStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem(k: string) {
          if (throwMode) throw new Error("blocked");
          return store.get(k) ?? null;
        },
        setItem(k: string, v: string) {
          if (throwMode) throw new Error("quota");
          store.set(k, v);
        },
      },
    });
    try {
      if (raw !== undefined) store.set(key, raw);
      expect(readStoredDesktopState(userID, projectID)).toEqual(expected);

      writeStoredDesktopState(userID, projectID, {
        chatOpen: true,
        activeThreadTicketId: "00000000-0000-4000-8000-000000000003",
      });
      expect(readStoredDesktopState(userID, projectID)).toEqual({
        chatOpen: true,
        activeThreadTicketId: "00000000-0000-4000-8000-000000000003",
      });

      throwMode = true;
      writeStoredDesktopState(userID, projectID, { chatOpen: false, activeThreadTicketId: null });
      expect(readStoredDesktopState(userID, projectID)).toEqual({
        chatOpen: false,
        activeThreadTicketId: null,
      });
    } finally {
      if (prevStorage) Object.defineProperty(globalThis, "localStorage", prevStorage);
      else Reflect.deleteProperty(globalThis, "localStorage");
    }
  });

  test("personal coding session summary type compatibility", () => {
    const session: PersonalCodingSessionSummary = {
      id: "s1",
      space: "ide",
      title: "Refactor",
      state: "idle",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    expect(session.space).toBe("ide");
  });
});
