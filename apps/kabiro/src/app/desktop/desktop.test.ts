import { describe, expect, test } from "bun:test";
import { createRoot, createSignal, flush } from "solid-js";
import type { TurnObservation } from "#domain/conversation";
import type { AgentView } from "../../agents/agent/contracts";
import type { ConversationView } from "../../agents/orchestrator/contracts";
import { createSettingsAction } from "../../shared/settings-action";
import { buildPersonalThreadItems, resolveChatHeaderIdentity } from "./assistant-presentation";
import { conversationScopeKey, createConversationState } from "./conversation-state";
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
} from "./kabiro-agent-state";
import {
  createProjectPanes,
  readStoredDesktopState,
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
  ({ projectId: "p1", ticketId: null, entries: [], ...overrides }) as unknown as ConversationView;

describe("desktop state", () => {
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
        onEntry: noop,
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
    [false, undefined, "board", "board"],
    [true, "ticket", "ticket", "document"],
    [true, "ide", "my-ide", "ide"],
    [true, "preview", "live-app", "preview"],
    [true, "knowledge", "wiki", "document"],
    [true, "system", "system", "document"],
  ] as const)("space and slot: %s / %s", (visible, view, space, slot) => {
    expect(resolveDesktopSpace(visible, view)).toBe(space);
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
      "wiki keeps ticket",
      { space: "wiki" as const, currentTarget: { kind: "ticket" as const, ticketID: "t1" } },
      undefined,
    ],
    [
      "non-ide leaves coding",
      { space: "wiki" as const, currentTarget: { kind: "coding" as const } },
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

  test("layout, split drop, drafts, pills, panes, and presentation", () => {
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
    ]).toEqual([36, 58]);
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
      panes.openEphemeral({ view: "ticket-draft", id: "draft:1", label: "Keep" });
      panes.updateDraftLabel("draft:1", "Renamed");
      expect(panes.drafts()).toEqual([{ id: "draft:1", label: "Renamed" }]);
      setPid("p2");
      flush();
      expect(panes.drafts()).toEqual([]);
      setPid("p1");
      flush();
      expect(panes.closeDraft("draft:1")).toBe(true);
      expect([panes.drafts(), panes.active()]).toEqual([[], undefined]);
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
});
