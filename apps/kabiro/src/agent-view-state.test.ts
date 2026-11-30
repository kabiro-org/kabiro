import { expect, test } from "bun:test";
import { turnObservationInput } from "#conversation-domain/turn-observation";
import { fixtureValue } from "../../../test/fixtures/value";
import type { AgentView } from "./agent/contracts";
import {
  buildAgentActivityStopped,
  buildAgentEmptyMessage,
  buildAgentHint,
  buildAgentNeedsStart,
  buildAgentStatus,
  createAgentReadFence,
  retainAgentActivity,
} from "./agent-view-state";

test("an older activity read cannot undo Stop or another settled command", () => {
  const fence = createAgentReadFence();
  const old = fence.beginRead();
  fence.commandPublished();
  expect(fence.current(old)).toBe(false);
  const first = fence.beginRead();
  const newer = fence.beginRead();
  expect(fence.current(first)).toBe(false);
  expect(fence.current(newer)).toBe(true);
});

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

test("only confirmed Agent and Workspace Stop can interrupt retained tool indicators", () => {
  const stopped = { ...loaded, state: "stopped" as const, runtimeState: "stopped" };
  expect(buildAgentActivityStopped(stopped)).toBe(true);
  expect(buildAgentActivityStopped({ ...stopped, stopPending: true })).toBe(false);
  expect(buildAgentActivityStopped({ ...stopped, runtimeState: "cleanup-failed" })).toBe(false);
  expect(buildAgentActivityStopped({ ...stopped, state: "working" })).toBe(false);
  expect(buildAgentActivityStopped({ ...loaded, runtimeConnected: false })).toBe(false);
});
test("the panel identifies independent review without claiming source changes or Delivery approval", () => {
  const turn = turnObservationInput.parse({
    id: crypto.randomUUID(),
    commandId: crypto.randomUUID(),
    state: "running",
    engine: "opencode",
    mode: "build",
    purpose: "review",
    modelId: "owned",
    skills: [],
  });
  const reviewing = { ...loaded, turn };
  expect(buildAgentStatus(reviewing)).toBe("Reviewing");
  expect(buildAgentHint(reviewing)).toContain("Product code is read-only");
  expect(buildAgentEmptyMessage(reviewing)).toContain("Independent review");
  expect(buildAgentStatus({ ...reviewing, state: "committed" })).toBe("Review finished");
  expect(
    buildAgentHint({ ...reviewing, state: "failed", turn: { ...turn, state: "failed" } }),
  ).toContain("Retry independent review");
});

test("a status-only refresh keeps admitted input while a stopped Workspace is not described as a live outage", () => {
  const admittedMessages = [
    {
      id: "saved-input",
      role: "user" as const,
      text: "Retain the original correction.",
      at: 1,
    },
  ];
  const previous = { changeID: "owned", view: { ...loaded, admittedMessages } };
  const retained = retainAgentActivity(previous, "owned", unavailable, false);
  expect(retained.view.admittedMessages).toEqual(admittedMessages);
  expect(
    retainAgentActivity(previous, "other", unavailable, false).view.admittedMessages,
  ).toBeUndefined();
});

test("startup Stop offers Start rather than a nonexistent Session resume", () => {
  const view: AgentView = { ...loaded, state: "stopped", sessionAvailable: false };
  expect(buildAgentNeedsStart(view)).toBe(true);
  expect(buildAgentHint(view)).toBe(
    "Stopped before Build started. Start implementation when ready.",
  );
  expect(buildAgentNeedsStart({ ...view, sessionAvailable: true })).toBe(false);
});

test("a known failed turn in a ready retained Session accepts new Build instructions", () => {
  const view: AgentView = {
    ...loaded,
    state: "failed",
    runtimeState: "ready",
    turn: turnObservationInput.parse({
      id: crypto.randomUUID(),
      commandId: crypto.randomUUID(),
      state: "failed",
      engine: "opencode",
      mode: "build",
      modelId: "owned-model",
      skills: [],
    }),
  };
  expect(buildAgentNeedsStart(view)).toBe(false);
  expect(buildAgentHint(view)).toContain("Send a message");
  for (const unavailable of [
    { ...view, runtimeState: "stopped" },
    { ...view, runtimeConnected: false },
    { ...view, runtimeState: "failed", runtimeConnected: false },
  ])
    expect(buildAgentNeedsStart(unavailable)).toBe(false);
  for (const blocked of [
    { ...view, sessionAvailable: false },
    { ...view, turn: { ...fixtureValue(view.turn, "view.turn"), state: "uncertain" as const } },
    { ...view, stopPending: true },
    {
      ...view,
      commitOperation: { id: crypto.randomUUID(), state: "commit-intended" as const },
    },
  ])
    expect(buildAgentNeedsStart(blocked)).toBe(true);
});

test("a stopped Sandbox does not turn a retained failed Build into Project research", () => {
  const view: AgentView = {
    ...loaded,
    state: "failed",
    runtimeState: "stopped",
    runtimeConnected: false,
    turn: turnObservationInput.parse({
      id: crypto.randomUUID(),
      commandId: crypto.randomUUID(),
      state: "failed",
      engine: "opencode",
      mode: "build",
      modelId: "owned-model",
      skills: [],
    }),
  };
  expect(buildAgentNeedsStart(view)).toBe(false);
  expect(buildAgentHint(view)).toContain("current code");
});

test("interrupted connection does not claim work is observed running or restart it", () => {
  const view: AgentView = { ...loaded, runtimeConnected: false };
  expect(buildAgentStatus(view)).toBe("Reconnecting");
  expect(buildAgentHint(view)).toBe(
    "Connection interrupted. Waiting for the same Build. Work is not restarted.",
  );
  expect(buildAgentStatus({ ...view, runtimeConnected: true })).toBe("Working");
});

test("keeps the same Change's activity while publishing its actual terminal status", () => {
  expect(retainAgentActivity({ changeID: "a", view: loaded }, "a", unavailable).view).toEqual({
    ...unavailable,
    messages: loaded.messages,
  });
});

test("never retains another Change's activity or fabricates missing output", () => {
  expect(retainAgentActivity({ changeID: "a", view: loaded }, "b", unavailable).view).toEqual(
    unavailable,
  );
  expect(retainAgentActivity(undefined, "a", unavailable).view).toEqual(unavailable);
});

test("accepts genuinely empty history once the live read succeeds", () => {
  const empty: AgentView = { ...unavailable, messagesAvailable: true };
  expect(retainAgentActivity({ changeID: "a", view: loaded }, "a", empty).view).toEqual(empty);
});

test("a status-only poll keeps history availability rather than flashing an outage", () => {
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

test("pending Stop overrides every session state without promising resume", () => {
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
    expect(buildAgentStatus(pending)).toBe("Stop unconfirmed");
    expect(buildAgentHint(pending)).toBe("Stop saved. Build waits for confirmation.");
  }
});

test("only a confirmed stopped session shows the resume hint", () => {
  const stopped: AgentView = { ...loaded, state: "stopped" };
  expect(buildAgentStatus(stopped)).toBe("Stopped");
  expect(buildAgentHint(stopped)).toBe("Stopped. Your next message resumes the session.");
  expect(buildAgentStatus(loaded)).toBe("Working");
  expect(buildAgentStatus(unavailable)).toBe("Submitted for verification");
  expect(buildAgentHint(unavailable)).toBe(
    "Changes submitted. Checks and your review will confirm it's ready to deliver.",
  );
});

test("an unresolved commit is never ordinary input waiting or a promise to resume", () => {
  const view: AgentView = {
    ...loaded,
    state: "waiting",
    commitOperation: {
      id: crypto.randomUUID(),
      state: "push-intended",
      lastError: "Commit outcome not confirmed",
    },
  };
  expect(buildAgentStatus(view)).toBe("Commit unconfirmed");
  expect(buildAgentHint(view)).toBe("Commit outcome unconfirmed. New Build waits for recovery.");
  expect(buildAgentStatus({ ...view, state: "stopped" })).toBe("Stopped");
  expect(buildAgentHint({ ...view, state: "stopped" })).not.toContain("resumes");
  expect(buildAgentStatus({ ...view, stopPending: true })).toBe("Stop unconfirmed");
  const saving: AgentView = {
    ...view,
    commitOperation: { id: crypto.randomUUID(), state: "push-intended" },
  };
  expect(buildAgentStatus(saving)).toBe("Saving commit");
});

test("submitted source does not invite another initial implementation or duplicate its status hint", () => {
  expect(buildAgentEmptyMessage(unavailable)).toBe(
    "Review the submitted changes, or describe a correction.",
  );
  expect(buildAgentEmptyMessage(unavailable)).not.toBe(buildAgentHint(unavailable));
  expect(buildAgentEmptyMessage({ ...unavailable, stopPending: true })).not.toContain("Resume");
});
