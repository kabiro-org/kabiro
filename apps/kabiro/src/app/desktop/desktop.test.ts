import { describe, expect, test } from "bun:test";
import { createRoot, createSignal, createStore, flush, untrack } from "solid-js";
import type { TurnObservation } from "#domain/conversation";
import type { ActivityEvent, AgentView } from "../../agents/agent/contracts";
import { observeAgentStream } from "../../agents/agent/observe-stream";
import { generateProjectResponse } from "../../agents/orchestrator/adapter";
import type { ConversationView } from "../../agents/orchestrator/contracts";
import { createConversationSelection } from "../../agents/orchestrator/selection";
import { createWorkspaceState } from "../../coding/workspace/state";
import type { WorkspaceTab } from "../../shared/workspace-tabs";
import { buildPersonalThreadItems, resolveChatHeaderIdentity } from "./assistant-presentation";
import { createBoardProjection } from "./board-projection";
import { createConversationState } from "./conversation-state";
import {
  type ChatTarget,
  closePane,
  createInitialDesktopLayout,
  defaultStageSlot,
  desktopSpaceLabel,
  dockChat,
  isRunningProjectChange,
  isSplitSwappable,
  openLayout,
  planSplitDrop,
  popChatHistory,
  pushChatHistory,
  resolveDesktopSpace,
  resolvePaneLayout,
  resolvePersonalDraftOpen,
  resolveSmartFollowTarget,
  selectOpenTicketPills,
  swapPanes,
} from "./desktop-space-state";
import {
  buildAgentActivityStopped,
  buildAgentEmptyMessage,
  buildAgentHint,
  buildAgentNeedsStart,
  composerKeyDown,
  createAgentReadFence,
  retainAgentActivity,
} from "./kabiro-agent-state";
import {
  createDesktopCommandState,
  createKabiroWindowState,
  createKabiroWorkspaceActions,
  desktopStateStorageKey,
  readStoredDesktopState,
  resolveBesideCompanion,
  writeStoredDesktopState,
} from "./kabiro-window-state";

const noop = () => {};
const withRoot = <T>(fn: () => T): T =>
  createRoot((dispose) => {
    try {
      return fn();
    } finally {
      dispose();
    }
  });
const makeConv = (overrides: Record<string, unknown> = {}) =>
  ({
    projectId: "p1",
    ticketId: null,
    contextId: "original",
    entries: [],
    ...overrides,
  }) as unknown as ConversationView;

describe("desktop state", () => {
  test("conversation-state scopes, provisional messages, streams, and cleanup", () => {
    withRoot(() => {
      const [project, setProject] = createSignal<string | undefined>("p1");
      const [ticket, setTicket] = createSignal<string | undefined>(undefined);
      const selection = createConversationSelection("u1", project, ticket);
      const state = createConversationState({
        projectID: project,
        ticketID: ticket,
        selection,
        onEntry: noop,
      });
      const projView = makeConv();
      state.publish(projView);
      expect([state.current(), selection.isReady()]).toEqual([projView, true]);

      setTicket("t1");
      flush();
      expect(state.current()).toBeUndefined();
      const ticketView = makeConv({ ticketId: "t1" });
      state.publish(ticketView);
      expect(state.current()).toEqual(ticketView);

      setTicket(undefined);
      flush();
      expect(state.current()).toEqual(projView);

      const scope = selection.key();
      state.publishProvisionalUserMessage(scope, {
        commandId: "c1",
        text: "Hi",
        createdAt: "2026-01-01T00:00:00Z",
        state: "sending",
      });
      state.markProvisionalUserMessageFailed(scope, "c1");
      expect(state.provisionalUserMessages()[0]?.state).toBe("failed");

      const ac = new AbortController();
      const detach = state.trackStream(ac, () => "turn-1");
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
      detach();
      setProject("p2");
      flush();
      expect(state.current()).toBeUndefined();
    });
  });

  test("agent fence, hints, retention, stream, cancellation, and composer keys", async () => {
    const fence = createAgentReadFence();
    const old = fence.beginRead();
    fence.commandPublished();
    const [a, b] = [fence.beginRead(), fence.beginRead()];
    expect([fence.current(old), fence.current(a), fence.current(b)]).toEqual([false, false, true]);

    const loaded: AgentView = {
      state: "working",
      messagesAvailable: true,
      sessionAvailable: true,
      runtimeConnected: true,
      messages: [{ id: "o", role: "assistant", text: "out", at: 1 }],
    };
    const unavailable: AgentView = {
      state: "committed",
      messagesAvailable: false,
      sessionAvailable: true,
      runtimeConnected: false,
      messages: [],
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
    expect(
      retainAgentActivity({ changeID: "a", view: loaded }, "a", unavailable).view.messages,
    ).toEqual(loaded.messages);

    const fire = (extra: Record<string, unknown> = {}) => {
      let sent = 0;
      composerKeyDown({
        key: "Enter",
        shiftKey: false,
        isComposing: false,
        keyCode: 13,
        ...extra,
        preventDefault: noop,
        currentTarget: {
          disabled: false,
          value: (extra["text"] as string | undefined) ?? "Hi",
          form: {
            querySelector: () => ({ disabled: Boolean(extra["disabled"]) }),
            requestSubmit: () => {
              sent += 1;
            },
          },
        },
      } as unknown as KeyboardEvent);
      return sent;
    };
    expect([
      fire(),
      fire({ shiftKey: true }),
      fire({ isComposing: true }),
      fire({ disabled: true }),
      fire({ text: "  " }),
    ]).toEqual([1, 0, 0, 0, 0]);

    const abort = new AbortController();
    const [first, failed] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    let source: ReadableStreamDefaultController<ActivityEvent<AgentView>> | undefined;
    let [views, disconnected] = [0, 0];
    const close = observeAgentStream(
      {
        signal: abort.signal,
        snapshot: () => {
          views += 1;
          first.resolve();
        },
        disconnected: () => {
          disconnected += 1;
          failed.resolve();
        },
      },
      async () =>
        new ReadableStream({
          start(c) {
            source = c;
            c.enqueue({
              type: "snapshot",
              view: {
                ...unavailable,
                state: "working",
                messagesAvailable: true,
                runtimeConnected: true,
              },
            });
          },
        }),
    );
    try {
      await first.promise;
      source?.error(new Error("ended"));
      await failed.promise;
      abort.abort();
      expect([views, disconnected]).toEqual([1, 1]);
    } finally {
      close();
    }
    const c = new AbortController();
    const reason = new Error("cancelled");
    c.abort(reason);
    await expect(
      generateProjectResponse({ signal: c.signal } as Parameters<
        typeof generateProjectResponse
      >[0]),
    ).rejects.toBe(reason);
  });

  test.each([
    [false, undefined, "board", "board"],
    [true, { id: "t1", view: "ticket", label: "T1", ticketID: "t1" }, "ticket", "document"],
    [true, { id: "ide:1", view: "ide", label: "IDE" }, "my-ide", "ide"],
    [true, { id: "p:1", view: "preview", label: "Preview" }, "live-app", "preview"],
    [true, { id: "k:1", view: "knowledge", label: "Wiki" }, "wiki", "document"],
    [true, { id: "s:1", view: "system", label: "System" }, "system", "document"],
  ] as const)("space and slot: %s / %o", (visible, tab, space, slot) => {
    expect(resolveDesktopSpace(visible, tab as WorkspaceTab | undefined)).toBe(space);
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
    ["personal IDE", { space: "my-ide" as const, canDevelop: true }, { kind: "coding" }],
    [
      "ticket IDE keeps",
      {
        space: "my-ide" as const,
        ideIsTicketWorkspace: true,
        currentTarget: { kind: "ticket" as const, ticketID: "t1" },
      },
      undefined,
    ],
    [
      "wiki keeps",
      { space: "wiki" as const, currentTarget: { kind: "ticket" as const, ticketID: "t1" } },
      undefined,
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
      ideIsTicketWorkspace: false,
      canDevelop: true,
      currentTarget: { kind: "orchestrator" },
      hasUnsentDraft: false,
      hasActiveReply: false,
      hasActiveStream: false,
    };
    expect(resolveSmartFollowTarget({ ...base, ...overrides })).toEqual(
      expected as ChatTarget | undefined,
    );
  });

  test("layout, split drop, history, drafts, pills, broadcasts, and presentation", () => {
    const initial = createInitialDesktopLayout();
    const docked = dockChat(initial, "board");
    expect([docked.primary, docked.secondary, isSplitSwappable(docked)]).toEqual([
      "chat",
      "board",
      false,
    ]);
    expect(closePane(openLayout(docked, "chat", "solo"), "chat", "board").primary).toBe("board");
    const idePrev = openLayout(initial, "ide", { beside: "preview" }, { workspaceVisible: true });
    expect(swapPanes(idePrev)).toMatchObject({ primary: "preview", secondary: "ide" });
    expect(
      closePane(
        openLayout(initial, "document", { beside: "chat" }, { workspaceVisible: true }),
        "document",
        "document",
      ),
    ).toMatchObject({ workspaceVisible: false, primary: "chat", secondary: "board" });
    const stageChat = openLayout(docked, "document", "stage", { workspaceVisible: true });
    expect([
      resolvePaneLayout(stageChat, "ticket", "KAB-1", false).defaultRatio,
      resolvePaneLayout(stageChat, "ticket", "KAB-1", true).defaultRatio,
      resolveBesideCompanion(stageChat),
      resolveBesideCompanion(idePrev),
    ]).toEqual([36, 58, "chat", "ide"]);
    const soloBoard = resolvePaneLayout(initial, "board");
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

    const [t1, t2, orch]: [ChatTarget, ChatTarget, ChatTarget] = [
      { kind: "ticket", ticketID: "t1" },
      { kind: "ticket", ticketID: "t2" },
      { kind: "orchestrator" },
    ];
    expect(popChatHistory(pushChatHistory(pushChatHistory([], orch, t1), t1, t2))).toEqual({
      target: t1,
      rest: [orch],
    });
    expect(
      resolvePersonalDraftOpen({
        projectID: "p1",
        userID: "u1",
        primaryStorageKey: "ticket-draft:u1:p1",
        retained: { id: "d1", title: "Draft", description: "WIP" },
        proposed: { id: "d2", title: "New", description: "Spec" },
      }),
    ).toMatchObject({ keepPrimaryIntact: true, tabID: "ticket-draft:p1:d2" });
    expect(desktopSpaceLabel("ticket", { ticketRef: "TCK-1234" })).toBe("TCK-1234");
    const tabs: WorkspaceTab[] = [
      { id: "ticket-draft:p1", view: "ticket-draft", label: "Draft" },
      { id: "ticket:1", view: "ticket", label: "1", ticketID: "1" },
      { id: "ticket:2", view: "ticket", label: "2", ticketID: "2" },
      { id: "ticket:3", view: "ticket", label: "3", ticketID: "3" },
      { id: "ticket:4", view: "ticket", label: "4", ticketID: "4" },
    ];
    expect(
      selectOpenTicketPills({
        tabs,
        desktopSpace: "ticket",
        activeTab: tabs[4],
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
        { id: "u1", role: "user", text: "Fix", createdAt: 1, tools: [] },
        {
          id: "a1",
          role: "assistant",
          text: "Done",
          createdAt: 2,
          tools: [{ name: "edit", title: "Edit", status: "completed" }],
        },
      ]).map((i) => i.kind),
    ).toEqual(["message", "activity-group", "message"]);
    expect(
      resolveChatHeaderIdentity({
        target: { kind: "orchestrator" },
        companionVisible: false,
        projectName: "Demo",
      }),
    ).toEqual({ icon: "agent", title: "Demo" });
  });

  test("window menus, workspace actions, command fencing, blockers, and storage", async () => {
    await withRoot(async () => {
      const [store, setStore] = createStore({
        selectedProjectID: "p1" as string | undefined,
        selectedTicketID: undefined as string | undefined,
        chatTarget: { kind: "orchestrator" } as ChatTarget,
        chatHistory: [] as ChatTarget[],
        crossProjectReturn: undefined,
        epicProposals: {},
        syncError: "",
      });
      const workspaces = createWorkspaceState(() => store.selectedProjectID);
      const win = createKabiroWindowState({
        currentWorkspaceState: workspaces.current,
        selectedProjectID: () => store.selectedProjectID,
        selectedProject: () => undefined,
        canManageProject: () => true,
        saveDesktopBackground: async () => undefined,
        setError: noop as never,
      });
      win.toggleMenu("project-menu");
      expect(untrack(win.projectMenuOpen)).toBe(true);
      win.closeMenus();
      expect(untrack(win.activeMenu)).toBe("none");

      const published: unknown[] = [];
      const actions = createKabiroWorkspaceActions({
        core: {
          workspaces,
          windowState: win,
          store: store as never,
          setStore: setStore as never,
          setSelectedProjectID: (id) => {
            setStore((s) => {
              s.selectedProjectID = id;
            });
          },
          assistantTicketID: () => undefined,
          setDetail: noop,
          setDelivery: noop,
          board: {
            ticketList: () => [{ id: "t1", title: "Ship" } as never],
            ticketIndex: () => ({ byID: new Map([["t1", { id: "t1", title: "Ship" }]]) }),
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
        navigateForTab: (tab) => {
          published.push(tab?.id);
        },
        navigateTo: (loc) => {
          published.push(loc);
        },
      });
      actions.selectTicket("t1", false, false, true);
      flush();
      expect([store.selectedTicketID, win.workspaceVisible(), published.at(-1)]).toEqual([
        "t1",
        true,
        "ticket:t1",
      ]);
      actions.closeWorkspaceTab("ticket:t1");
      flush();
      expect([store.selectedTicketID, win.workspaceVisible()]).toEqual([undefined, false]);

      let context = "a";
      const cmds = createDesktopCommandState(() => context);
      const d = Promise.withResolvers<string>();
      const p = cmds.mutate(() => d.promise);
      context = "b";
      d.reject(new Error("stale"));
      expect([await p, cmds.error()]).toEqual([{ ok: false }, ""]);

      const empty = { data: () => [], loading: () => false, error: () => undefined, retry: noop };
      const [ticketLimit] = createSignal(200);
      const [historyLimit] = createSignal(50);
      const proj = createBoardProjection({
        changes: () => [] as never,
        dependencies: {
          ...empty,
          data: () => [{ ticketId: "next", prerequisiteId: "pre" }] as never,
        },
        attempts: () => [],
        projects: empty as never,
        selectedProjectID: () => undefined,
        tickets: { ...empty, data: () => [{ id: "pre", title: "First", state: "inbox" }] as never },
        ticketLimit,
        history: empty as never,
        historyLimit,
        prerequisiteTickets: empty as never,
        trashTickets: empty as never,
        detail: () => undefined,
        epics: empty as never,
        boardHistoryOpen: () => false,
      });
      expect(proj.blockersFor("next")[0]?.title).toBe("First");
    });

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
      map.set(desktopStateStorageKey(uid, pid), "{bad");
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
});
