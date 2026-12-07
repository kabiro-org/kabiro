import { expect, test } from "bun:test";
import { createRoot, createSignal, flush, untrack } from "solid-js";
import { splitInlineCode } from "../conversations/client";
import type { ConversationView } from "../project-agent/contracts";
import { createConversationSelection } from "../project-agent/selection";
import {
  clearProvisionalUserMessage,
  createConversationState,
  markProvisionalUserMessageFailed,
  publishProvisionalUserMessage,
} from "./conversation-state";

test("Conversation state owns read fences, private context selection and provisional turn identities", () => {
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
    const view = {
      projectId: "project-one",
      ticketId: null,
      contextId: "original",
      entries: [],
    } as unknown as ConversationView;
    const read = owned.state.beginRead();
    owned.state.publish(view);
    flush();
    expect(owned.state.currentRead(read)).toBe(false);
    expect(untrack(owned.state.current)).toBe(view);
    const scope = untrack(owned.selection.key);
    owned.state.publishProvisional(scope, "second-turn", "Retained partial answer");
    flush();
    owned.state.clearProvisional(scope, "first-turn");
    flush();
    expect(untrack(owned.state.provisional)?.text).toBe("Retained partial answer");
    owned.state.clearProvisional(scope, "second-turn");
    flush();
    expect(untrack(owned.state.provisional)).toBeUndefined();
    owned.setProject("project-two");
    flush();
    expect(untrack(owned.state.current)).toBeUndefined();
    const controller = new AbortController();
    owned.state.trackStream(controller);
    owned.dispose();
    expect(controller.signal.aborted).toBe(true);
    expect(untrack(owned.state.current)).toBeUndefined();
  } finally {
    owned.dispose();
  }
});

test.each(["uncertain", "failed", "stopped", "completed"] as const)(
  "publishing a settled %s turn aborts its tracked stream and clears its provisional answer",
  (terminalState) => {
    const owned = createRoot((dispose) => {
      const [project] = createSignal<string | undefined>("project-one");
      const ticket = () => undefined;
      const selection = createConversationSelection("owned-user", project, ticket);
      const state = createConversationState({
        projectID: project,
        ticketID: ticket,
        selection,
        onEntry() {},
      });
      return { dispose, state, selection };
    });
    try {
      const turnId = "turn-settled";
      const controller = new AbortController();
      owned.state.trackStream(controller, () => turnId);
      const scope = untrack(owned.selection.key);
      owned.state.publishProvisional(scope, turnId, "Partial text");
      flush();
      expect(untrack(owned.state.provisional)?.text).toBe("Partial text");
      expect(controller.signal.aborted).toBe(false);

      owned.state.publish({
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
      expect(untrack(owned.state.provisional)).toBeUndefined();
    } finally {
      owned.dispose();
    }
  },
);

test("isStreamingTurn tracks active foreground streams reactively", () => {
  const owned = createRoot((dispose) => {
    const [project] = createSignal<string | undefined>("project-one");
    const ticket = () => undefined;
    const selection = createConversationSelection("owned-user", project, ticket);
    const state = createConversationState({
      projectID: project,
      ticketID: ticket,
      selection,
      onEntry() {},
    });
    return { dispose, state };
  });
  try {
    const turnId = "turn-live";
    expect(untrack(() => owned.state.isStreamingTurn(turnId))).toBe(false);
    const controller = new AbortController();
    const detach = owned.state.trackStream(controller, () => turnId);
    flush();
    expect(untrack(() => owned.state.isStreamingTurn(turnId))).toBe(true);
    detach();
    flush();
    expect(untrack(() => owned.state.isStreamingTurn(turnId))).toBe(false);
  } finally {
    owned.dispose();
  }
});

test("splitInlineCode separates inline backtick spans without swallowing literal text", () => {
  expect(splitInlineCode("Use `apps/kabiro/src` and `bun test` here.")).toEqual([
    { code: false, text: "Use " },
    { code: true, text: "apps/kabiro/src" },
    { code: false, text: " and " },
    { code: true, text: "bun test" },
    { code: false, text: " here." },
  ]);
  expect(splitInlineCode("Plain question without code")).toEqual([
    { code: false, text: "Plain question without code" },
  ]);
  expect(splitInlineCode("Keep `unclosed literal")).toEqual([
    { code: false, text: "Keep `unclosed literal" },
  ]);
  expect(splitInlineCode("Keep `` empty literal")).toEqual([
    { code: false, text: "Keep `` empty literal" },
  ]);
});

test("provisionalUserMessages tracks sending/failed states and clears when persisted entries match commandId", () => {
  const owned = createRoot((dispose) => {
    const [project] = createSignal<string | undefined>("project-one");
    const ticket = () => undefined;
    const selection = createConversationSelection("owned-user", project, ticket);
    const state = createConversationState({
      projectID: project,
      ticketID: ticket,
      selection,
      onEntry() {},
    });
    return { dispose, state, selection };
  });
  try {
    const scope = untrack(owned.selection.key);
    publishProvisionalUserMessage(scope, {
      commandId: "cmd-optimistic",
      text: "Plan the onboarding flow",
      createdAt: "2026-12-03T10:00:00.000Z",
      state: "sending",
    });
    flush();
    expect(untrack(owned.state.provisionalUserMessages)).toEqual([
      {
        commandId: "cmd-optimistic",
        text: "Plan the onboarding flow",
        createdAt: "2026-12-03T10:00:00.000Z",
        state: "sending",
      },
    ]);

    markProvisionalUserMessageFailed(scope, "cmd-optimistic");
    flush();
    expect(untrack(owned.state.provisionalUserMessages)[0]?.state).toBe("failed");

    owned.state.publish({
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
    expect(untrack(owned.state.provisionalUserMessages)).toEqual([]);

    publishProvisionalUserMessage(scope, {
      commandId: "cmd-clearable",
      text: "Follow up",
      createdAt: "2026-12-03T10:00:02.000Z",
      state: "sending",
    });
    flush();
    expect(untrack(owned.state.provisionalUserMessages)).toHaveLength(1);
    clearProvisionalUserMessage(scope, "cmd-clearable");
    flush();
    expect(untrack(owned.state.provisionalUserMessages)).toEqual([]);
  } finally {
    owned.dispose();
  }
});

test("publishProvisional coalesces rapid streaming chunks into one RAF update and respects clearProvisional", () => {
  const frames = new Map<number, FrameRequestCallback>();
  let nextFrameId = 1;
  const originalRAF = globalThis.requestAnimationFrame;
  const originalCancelRAF = globalThis.cancelAnimationFrame;
  globalThis.requestAnimationFrame = ((callback: FrameRequestCallback) => {
    const id = nextFrameId++;
    frames.set(id, callback);
    return id;
  }) as typeof requestAnimationFrame;
  globalThis.cancelAnimationFrame = ((id: number) => {
    frames.delete(id);
  }) as typeof cancelAnimationFrame;

  const owned = createRoot((dispose) => {
    const [project] = createSignal<string | undefined>("project-one");
    const ticket = () => undefined;
    const selection = createConversationSelection("owned-user", project, ticket);
    const state = createConversationState({
      projectID: project,
      ticketID: ticket,
      selection,
      onEntry() {},
    });
    return { dispose, state, selection };
  });
  try {
    const scope = untrack(owned.selection.key);
    owned.state.publishProvisional(scope, "turn-1", "Chunk 1");
    owned.state.publishProvisional(scope, "turn-1", "Chunk 1 + 2");
    owned.state.publishProvisional(scope, "turn-1", "Chunk 1 + 2 + 3");
    flush();
    expect(frames.size).toBe(1);
    expect(untrack(owned.state.provisional)).toBeUndefined();

    const firstFrame = [...frames.entries()][0];
    expect(firstFrame).toBeDefined();
    if (firstFrame) {
      const [frameId, runFrame] = firstFrame;
      frames.delete(frameId);
      runFrame(16);
    }
    flush();
    expect(untrack(owned.state.provisional)).toEqual({
      turnId: "turn-1",
      text: "Chunk 1 + 2 + 3",
    });

    // Clearing before the next RAF fires prevents stale text from resurrecting.
    owned.state.publishProvisional(scope, "turn-1", "Stale chunk");
    owned.state.clearProvisional(scope, "turn-1");
    for (const [id, cb] of [...frames.entries()]) {
      frames.delete(id);
      cb(32);
    }
    flush();
    expect(untrack(owned.state.provisional)).toBeUndefined();
  } finally {
    owned.dispose();
    globalThis.requestAnimationFrame = originalRAF;
    globalThis.cancelAnimationFrame = originalCancelRAF;
  }
});

test("liveProgress publishes updates, tracks activeStreamTurnId and clears when the turn settles", () => {
  const owned = createRoot((dispose) => {
    const [project] = createSignal<string | undefined>("project-one");
    const ticket = () => undefined;
    const selection = createConversationSelection("owned-user", project, ticket);
    const state = createConversationState({
      projectID: project,
      ticketID: ticket,
      selection,
      onEntry() {},
    });
    return { dispose, state, selection };
  });
  try {
    const scope = untrack(owned.selection.key);
    const streamAbort = new AbortController();
    const detach = owned.state.trackStream(streamAbort, () => "turn-live");
    expect(untrack(owned.state.activeStreamTurnId)).toBe("turn-live");

    owned.state.publishProgress(scope, "turn-live", { phase: "reading", completedLookups: 2 });
    flush();
    expect(untrack(owned.state.liveProgress)).toEqual({ phase: "reading", completedLookups: 2 });

    owned.state.publish({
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
    expect(untrack(owned.state.liveProgress)).toBeUndefined();
    detach();
    expect(untrack(owned.state.activeStreamTurnId)).toBeUndefined();
  } finally {
    owned.dispose();
  }
});

test("createConversationSelection isolates project, system, and agents studio scopes", () => {
  const owned = createRoot((dispose) => {
    const [project] = createSignal<string | undefined>("project-1");
    const [ticket] = createSignal<string | undefined>(undefined);
    const [space, setSpace] = createSignal<"project" | "system" | "agents">("project");
    const selection = createConversationSelection("user-1", project, ticket, space);
    return { dispose, selection, setSpace };
  });
  try {
    expect(untrack(owned.selection.scope)).toBe("project-1:none");
    owned.selection.setSelections({ [untrack(owned.selection.scope)]: "ctx-main" });

    owned.setSpace("system");
    expect(untrack(owned.selection.scope)).toBe("project-1:space:system");
    expect(untrack(owned.selection.selected)).toBeUndefined();
    owned.selection.setSelections((prev) => ({
      ...prev,
      [untrack(owned.selection.scope)]: "ctx-sys",
    }));

    owned.setSpace("agents");
    expect(untrack(owned.selection.scope)).toBe("project-1:space:agents");
    expect(untrack(owned.selection.selected)).toBeUndefined();

    owned.setSpace("project");
    expect(untrack(owned.selection.selected)).toBe("ctx-main");
  } finally {
    owned.dispose();
  }
});
