import { describe, expect, test } from "bun:test";
import { turnObservationInput } from "#domain/conversation";
import { fixtureValue } from "../../../../../test/fixtures/value";
import type { ActivityEvent, AgentView } from "../../agents/agent/contracts";
import { observeAgentStream } from "../../agents/agent/observe-stream";
import { generateProjectResponse } from "../../agents/orchestrator/adapter";
import { diagnoseMonitoringIncident } from "../../integrations/monitoring/diagnosis";
import { generateWiki } from "../../planning/knowledge/generation-agent";
import { inspectConfiguration } from "../../platform/setup/inspection-agent";
import { composerKeyDown, followConversation } from "./assistant-interaction";
import {
  buildAgentActivityStopped,
  buildAgentEmptyMessage,
  buildAgentHint,
  buildAgentNeedsStart,
  buildAgentStatus,
  createAgentCommandIds,
  createAgentReadFence,
  retainAgentActivity,
} from "./kabiro-agent-state";

const loaded: AgentView = {
  state: "working",
  messagesAvailable: true,
  sessionAvailable: true,
  runtimeConnected: true,
  stopPending: false,
  stopId: null,
  messages: [{ id: "output", role: "assistant", text: "Build output", at: 1 }],
};
const unavailable: AgentView = {
  state: "committed",
  messagesAvailable: false,
  sessionAvailable: true,
  runtimeConnected: false,
  stopPending: false,
  stopId: null,
  messages: [],
};

function makeTurn(overrides: Record<string, unknown> = {}) {
  return turnObservationInput.parse({
    id: crypto.randomUUID(),
    commandId: crypto.randomUUID(),
    state: "running",
    engine: "opencode",
    mode: "build",
    modelId: "owned-model",
    skills: [],
    ...overrides,
  });
}

describe("agent-view-state", () => {
  test("read fence invalidates stale reads after newer read or command", () => {
    const fence = createAgentReadFence();
    const old = fence.beginRead();
    fence.commandPublished();
    expect(fence.current(old)).toBe(false);
    const first = fence.beginRead();
    const newer = fence.beginRead();
    expect(fence.current(first)).toBe(false);
    expect(fence.current(newer)).toBe(true);
  });

  test("stopped activity, review presentation, reconnect, pending stop, and unresolved commit states", () => {
    const stopped = { ...loaded, state: "stopped" as const, runtimeState: "stopped" };
    expect(buildAgentActivityStopped(stopped)).toBe(true);
    for (const v of [
      { ...stopped, stopPending: true },
      { ...stopped, runtimeState: "cleanup-failed" },
      { ...stopped, state: "working" as const },
      { ...loaded, runtimeConnected: false },
    ])
      expect(buildAgentActivityStopped(v)).toBe(false);

    const reviewTurn = makeTurn({ purpose: "review", modelId: "owned" });
    const reviewing = { ...loaded, turn: reviewTurn };
    expect(buildAgentStatus(reviewing)).toBe("Reviewing");
    expect(buildAgentHint(reviewing)).toContain("Product code is read-only");
    expect(buildAgentEmptyMessage(reviewing)).toContain("Auto-review");
    expect(buildAgentStatus({ ...reviewing, state: "committed" })).toBe("Review finished");
    expect(
      buildAgentHint({ ...reviewing, state: "failed", turn: { ...reviewTurn, state: "failed" } }),
    ).toContain("Retry review");

    const disconnected: AgentView = { ...loaded, runtimeConnected: false };
    expect(buildAgentStatus(disconnected)).toBe("Reconnecting");
    expect(buildAgentHint(disconnected)).toBe(
      "Connection interrupted — reconnecting to the same build.",
    );
    expect(buildAgentStatus(loaded)).toBe("Building");

    for (const state of [
      "idle",
      "starting",
      "working",
      "waiting",
      "stopped",
      "failed",
      "committed",
    ] as const) {
      const pending: AgentView = { ...loaded, state, stopPending: true };
      expect(buildAgentStatus(pending)).toBe("Stop pending");
      expect(buildAgentHint(pending)).toBe("Stop requested — waiting for confirmation.");
    }

    const confirmedStopped: AgentView = { ...loaded, state: "stopped" };
    expect(buildAgentStatus(confirmedStopped)).toBe("Stopped");
    expect(buildAgentHint(confirmedStopped)).toBe(
      "Stopped. Send a message whenever you're ready to continue.",
    );
    expect(buildAgentStatus(unavailable)).toBe("Submitted for checks");
    expect(buildAgentHint(unavailable)).toBe(
      "Changes submitted. Checks and review will confirm it's ready to publish.",
    );
    expect(buildAgentEmptyMessage(unavailable)).toBe(
      "Review the submitted changes, or describe a tweak.",
    );
    expect(buildAgentEmptyMessage(unavailable)).not.toBe(buildAgentHint(unavailable));
    expect(buildAgentEmptyMessage({ ...unavailable, stopPending: true })).not.toContain("Resume");
  });

  test("buildAgentNeedsStart distinguishes startup stop, failed ready/stopped sessions, and blocked states", () => {
    const startupStop: AgentView = { ...loaded, state: "stopped", sessionAvailable: false };
    expect(buildAgentNeedsStart(startupStop)).toBe(true);
    expect(buildAgentHint(startupStop)).toBe(
      "Stopped before building started. Start building when you're ready.",
    );
    expect(buildAgentNeedsStart({ ...startupStop, sessionAvailable: true })).toBe(false);

    const failedReady: AgentView = {
      ...loaded,
      state: "failed",
      runtimeState: "ready",
      turn: makeTurn({ state: "failed" }),
    };
    expect(buildAgentNeedsStart(failedReady)).toBe(false);
    expect(buildAgentHint(failedReady)).toContain("Send a message");
    for (const v of [
      { ...failedReady, runtimeState: "stopped" },
      { ...failedReady, runtimeConnected: false },
      { ...failedReady, runtimeState: "failed", runtimeConnected: false },
    ])
      expect(buildAgentNeedsStart(v)).toBe(false);
    for (const blocked of [
      { ...failedReady, sessionAvailable: false },
      {
        ...failedReady,
        turn: { ...fixtureValue(failedReady.turn, "turn"), state: "uncertain" as const },
      },
      { ...failedReady, stopPending: true },
    ])
      expect(buildAgentNeedsStart(blocked)).toBe(true);

    const failedStopped: AgentView = {
      ...failedReady,
      runtimeState: "stopped",
      runtimeConnected: false,
    };
    expect(buildAgentNeedsStart(failedStopped)).toBe(false);
    expect(buildAgentHint(failedStopped)).toContain("current code");
  });

  test("retainAgentActivity keeps same-Change messages/admitted input and clears cross-Change or live empty", () => {
    const admittedMessages = [
      { id: "saved-input", role: "user" as const, text: "Retain the original correction.", at: 1 },
    ];
    const withAdmitted = { changeID: "owned", view: { ...loaded, admittedMessages } };
    expect(
      retainAgentActivity(withAdmitted, "owned", unavailable, false).view.admittedMessages,
    ).toEqual(admittedMessages);
    expect(
      retainAgentActivity(withAdmitted, "other", unavailable, false).view.admittedMessages,
    ).toBeUndefined();

    expect(retainAgentActivity({ changeID: "a", view: loaded }, "a", unavailable).view).toEqual({
      ...unavailable,
      messages: loaded.messages,
    });
    expect(retainAgentActivity({ changeID: "a", view: loaded }, "b", unavailable).view).toEqual(
      unavailable,
    );
    expect(retainAgentActivity(undefined, "a", unavailable).view).toEqual(unavailable);
    const empty: AgentView = { ...unavailable, messagesAvailable: true };
    expect(retainAgentActivity({ changeID: "a", view: loaded }, "a", empty).view).toEqual(empty);
    expect(
      retainAgentActivity({ changeID: "a", view: loaded }, "a", unavailable, false).view,
    ).toEqual({
      ...unavailable,
      messagesAvailable: true,
      messages: loaded.messages,
    });
    expect(
      retainAgentActivity({ changeID: "a", view: loaded }, "b", unavailable, false).view
        .messagesAvailable,
    ).toBe(false);
  });
});

describe("agent-command-ids", () => {
  test("tracks in-memory command IDs by scope/input, supports forget, and evicts oldest without blocking", () => {
    const commands = createAgentCommandIds();
    const id = commands.forInput("project:ticket:message", "prompt", "My submitted text");
    expect(commands.forInput("project:ticket:message", "prompt")).toBe(id);
    expect(commands.latest("project:ticket:message")?.draft).toBe("My submitted text");

    expect(commands.forInput("another-project:ticket:message", "prompt")).not.toBe(id);
    expect(commands.forInput("project:another-ticket:message", "prompt")).not.toBe(id);
    expect(commands.forInput("project:ticket:answer", "prompt")).not.toBe(id);

    const c2 = createAgentCommandIds();
    const first = c2.forInput("message", "first");
    const second = c2.forInput("message", "second");
    expect(c2.forInput("message", "first")).toBe(first);
    expect(c2.forget("another-message", first)).toBe(false);
    expect(c2.forInput("message", "first")).toBe(first);
    expect(c2.forget("message", first)).toBe(true);
    expect(c2.forInput("message", "second")).toBe(second);
    expect(c2.forget("message", second)).toBe(true);
    expect(c2.latest("message")).toBeUndefined();
    expect(c2.forInput("message", "first")).not.toBe(first);

    const c3 = createAgentCommandIds();
    const p0 = c3.forInput("message", "prompt-0");
    for (let i = 1; i < 50; i++) c3.forInput("message", `prompt-${i}`);
    // Exceeding the cap evicts oldest in-memory entry instead of blocking new requests.
    const p50 = c3.forInput("message", "prompt-50");
    expect(p50).toBeString();
    expect(c3.forInput("message", "prompt-0")).not.toBe(p0);
  });
});

describe("agent-activity-stream", () => {
  test("observeAgentStream validates snapshots and fences a canceled connection after Stop", async () => {
    const views: AgentView[] = [];
    const abort = new AbortController();
    const first = Promise.withResolvers<void>();
    const failed = Promise.withResolvers<void>();
    let requests = 0;
    let disconnected = 0;
    let wire: AbortSignal | undefined;
    let source: ReadableStreamDefaultController<ActivityEvent<AgentView>> | undefined;
    const close = observeAgentStream(
      {
        signal: abort.signal,
        snapshot(view) {
          views.push(view);
          first.resolve();
        },
        disconnected() {
          disconnected++;
          failed.resolve();
        },
      },
      async (signal) => {
        requests++;
        wire = signal;
        return new ReadableStream<ActivityEvent<AgentView>>({
          start(controller) {
            source = controller;
            controller.enqueue({ type: "snapshot", view: { ...loaded, messages: [] } });
          },
        });
      },
    );
    try {
      await first.promise;
      expect(views).toHaveLength(1);
      source?.error(new Error("Read connection ended"));
      await failed.promise;
      expect(disconnected).toBe(1);
      abort.abort();
      await Bun.sleep(10);
      expect(wire?.aborted).toBe(true);
      expect(views).toHaveLength(1);
      expect(requests).toBe(1);
    } finally {
      close();
    }
  });
});

describe("assistant-interaction", () => {
  function key(input: {
    shiftKey?: boolean;
    isComposing?: boolean;
    keyCode?: number;
    disabled?: boolean;
    text?: string;
  }) {
    let sent = 0;
    let prevented = false;
    composerKeyDown({
      key: "Enter",
      shiftKey: false,
      isComposing: false,
      keyCode: 13,
      ...input,
      preventDefault() {
        prevented = true;
      },
      currentTarget: {
        disabled: false,
        value: input.text ?? "A question",
        form: {
          querySelector: () => ({ disabled: input.disabled ?? false }),
          requestSubmit: () => void sent++,
        },
      },
    } as unknown as KeyboardEvent);
    return { sent, prevented };
  }

  test("composerKeyDown sends on plain Enter and respects multiline/IME/disabled/blank", () => {
    expect(key({})).toEqual({ sent: 1, prevented: true });
    for (const value of [{ shiftKey: true }, { isComposing: true }, { keyCode: 229 }])
      expect(key(value)).toEqual({ sent: 0, prevented: false });
    expect(key({ disabled: true }).sent).toBe(0);
    expect(key({ text: "  " }).sent).toBe(0);
  });

  test("followConversation follows layout growth, pauses when reader scrolls up, and resumes at bottom", () => {
    const original = {
      MutationObserver: globalThis.MutationObserver,
      ResizeObserver: globalThis.ResizeObserver,
      requestAnimationFrame: globalThis.requestAnimationFrame,
      cancelAnimationFrame: globalThis.cancelAnimationFrame,
    };
    let update = () => {};
    let frame = () => {};
    class Observer {
      constructor(callback: () => void) {
        update = callback;
      }
      observe() {}
      disconnect() {}
    }
    Object.assign(globalThis, {
      MutationObserver: Observer,
      ResizeObserver: Observer,
      requestAnimationFrame: (callback: () => void) => {
        frame = callback;
        return 1;
      },
      cancelAnimationFrame: () => {},
    });
    const listeners = new Map<string, (event: object) => void>();
    const element = {
      scrollHeight: 1000,
      scrollTop: 800,
      clientHeight: 200,
      children: [] as Element[],
      style: { setProperty() {} },
      ownerDocument: { defaultView: globalThis },
      contains: () => false,
      getBoundingClientRect: () => ({
        top: 0,
        bottom: 200,
        left: 0,
        right: 400,
        width: 400,
        height: 200,
      }),
      addEventListener: (name: string, cb: (event: object) => void) => void listeners.set(name, cb),
      removeEventListener: (name: string) => void listeners.delete(name),
    };
    const emit = (name: string, event = {}) => listeners.get(name)?.({ type: name, ...event });
    let follower: ReturnType<typeof followConversation> | undefined;
    try {
      follower = followConversation(element as unknown as HTMLDivElement);
      element.scrollHeight = 1200;
      update();
      frame();
      expect(element.scrollTop).toBe(1000);
      emit("wheel", { deltaY: -100 });
      element.scrollTop = 300;
      emit("scroll");
      element.scrollHeight = 1400;
      update();
      frame();
      expect(element.scrollTop).toBe(300);
      element.scrollTop = 1200;
      emit("scroll");
      element.scrollHeight = 1600;
      update();
      frame();
      expect(element.scrollTop).toBe(1400);
      follower.dispose();
      expect(listeners.size).toBe(0);
    } finally {
      follower?.dispose();
      Object.assign(globalThis, original);
    }
  });
});

describe("inference-loading", () => {
  test.each([
    [
      "research",
      (signal: AbortSignal) =>
        generateProjectResponse({ signal } as Parameters<typeof generateProjectResponse>[0]),
    ],
    [
      "knowledge",
      (signal: AbortSignal) => generateWiki({ signal } as Parameters<typeof generateWiki>[0]),
    ],
    [
      "monitoring",
      (signal: AbortSignal) =>
        diagnoseMonitoringIncident({ signal } as Parameters<typeof diagnoseMonitoringIncident>[0]),
    ],
    [
      "setup",
      (signal: AbortSignal) =>
        inspectConfiguration({ signal } as Parameters<typeof inspectConfiguration>[0]),
    ],
  ])("%s preserves cancellation before and during lazy engine loading", async (_name, invoke) => {
    for (const beforeImport of [true, false]) {
      const controller = new AbortController();
      const reason = new Error("Owned cancellation before inference");
      if (beforeImport) controller.abort(reason);
      const pending = invoke(controller.signal);
      if (!beforeImport) controller.abort(reason);
      await expect(pending).rejects.toBe(reason);
    }
  });
});
