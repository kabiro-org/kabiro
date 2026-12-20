import { describe, expect, test } from "bun:test";
import {
  type ConversationStreamEvent,
  type ConversationView,
  epicProposalInput,
} from "#domain/conversation";
import { technicalDesignContentInput } from "#domain/requirement";
import { loadLocaleDictionary, setLocalePreference } from "../../app/i18n/client";
import { CommandError } from "../../shared/command-error";
import type { AgentMessage } from "../agent/contracts";
import { projectResponseStream } from "../orchestrator/response-stream";
import {
  activeActivity,
  activityGroupState,
  activityGroupSummary,
  activityStatus,
  conversationTimeline,
  epicProposalProblem,
  groupConversationActivities,
  interviewOptions,
  observeConversationStream,
  streamConversation,
  technicalDesignProblem,
} from "./client";

const conversation: ConversationView = {
  id: "owned",
  projectId: "owned",
  mode: "plan",
  version: 1,
  contextId: null,
  entries: [],
};
const turnId = crypto.randomUUID();
const mkStream = (events: ConversationStreamEvent[], close = true) =>
  new ReadableStream<ConversationStreamEvent>({
    start(c) {
      for (const e of events) c.enqueue(e);
      if (close) c.close();
    },
  });

describe("conversation stream, timeline, activity grouping & diagnostics", () => {
  test("streamConversation accumulates deltas, handles heartbeats/errors/timeouts, and observeConversationStream reconnects", async () => {
    const answers: string[] = [];
    const res = await streamConversation(
      async () =>
        mkStream([
          { type: "admitted", turnId },
          { type: "heartbeat" },
          { type: "answer", turnId, text: "Hello" },
          { type: "answer-delta", turnId, delta: " 👋" },
          { type: "answer", turnId, text: "Rewritten" },
          { type: "complete", conversation },
        ]),
      {},
      (e) => {
        if (e.type === "answer") answers.push(e.text);
      },
    );
    expect([res, answers]).toEqual([conversation, ["Hello", "Hello 👋", "Rewritten"]]);

    expect(
      await streamConversation(
        async (signal) =>
          projectResponseStream(
            async (obs) => {
              obs.admitted(turnId);
              await Bun.sleep(100);
              obs.answerText(turnId, "Alive");
              return conversation;
            },
            signal,
            { heartbeatMs: 25 },
          ),
        { idleTimeoutMs: 65 },
        () => {},
      ),
    ).toEqual(conversation);

    await expect(
      streamConversation(
        async () => mkStream([{ type: "error", error: "Response failed" }]),
        {},
        () => {},
      ),
    ).rejects.toThrow("Response failed");
    await expect(
      streamConversation(
        async () => mkStream([{ type: "admitted", turnId }], false),
        { idleTimeoutMs: 40 },
        () => {},
      ),
    ).rejects.toThrow("timed out");

    const done = Promise.withResolvers<ConversationView>();
    const obsAnswers: string[] = [];
    let attempts = 0;
    const close = observeConversationStream(
      {
        signal: AbortSignal.timeout(5_000),
        reconnectDelayMs: 10,
        onAnswer: (_id, text) => obsAnswers.push(text),
        onComplete: (v) => done.resolve(v),
      },
      async () =>
        ++attempts === 1
          ? mkStream([{ type: "answer", turnId, text: "Part 1" }])
          : mkStream([
              { type: "answer", turnId, text: "Part 1" },
              { type: "answer-delta", turnId, delta: " + 2" },
              { type: "complete", conversation },
            ]),
    );
    try {
      expect([await done.promise, attempts, obsAnswers]).toEqual([
        conversation,
        2,
        ["Part 1", "Part 1", "Part 1 + 2"],
      ]);
    } finally {
      close();
    }

    const errored = Promise.withResolvers<string>();
    let errAttempts = 0;
    const closeErr = observeConversationStream(
      {
        signal: AbortSignal.timeout(5_000),
        reconnectDelayMs: 10,
        onAnswer: () => {},
        onComplete: () => {},
        onError: (m) => errored.resolve(m),
      },
      async () => {
        errAttempts++;
        throw new CommandError("not-found", "Conversation turn not found");
      },
    );
    try {
      expect(await errored.promise).toBe("Conversation turn not found");
      await Bun.sleep(25);
      expect(errAttempts).toBe(1);
    } finally {
      closeErr();
    }
  });

  test("timeline deduplication, activity grouping/localization, and proposal/design diagnostics", async () => {
    const msg = (id: string, at: number, name?: string): AgentMessage => ({
      id,
      at,
      text: id,
      role: name ? "tool" : "assistant",
      ...(name ? { activity: { name, status: "completed" } } : {}),
    });
    expect(
      conversationTimeline(
        [
          {
            id: "journal",
            ordinal: 1,
            kind: "user-message",
            createdAt: "2026-10-19T12:00:00Z",
            payload: { commandId: "c1" },
          },
          { id: "q", ordinal: 2, kind: "question", createdAt: "2026-10-19T12:00:01Z" },
          {
            id: "a",
            ordinal: 3,
            kind: "answer",
            inReplyToEntryId: "q",
            createdAt: "2026-10-19T12:00:02Z",
          },
        ],
        [
          { id: "n1", at: 1, commandId: "c1" },
          { id: "n2", at: 3, commandId: "c2" },
        ],
      ).map((i) => i.id),
    ).toEqual(["change-agent:n2", "journal", "q"]);

    const grouped = groupConversationActivities(
      conversationTimeline(
        [{ id: "h", ordinal: 1, createdAt: new Date(4000).toISOString() }],
        [msg("r1", 1, "read"), msg("r2", 2, "read"), msg("n", 3), msg("sh", 5, "shell")],
      ),
    );
    expect(grouped.map((i) => i.kind)).toEqual([
      "activity-group",
      "change-agent",
      "conversation",
      "activity-group",
    ]);
    expect(activityGroupSummary([msg("1", 1, "read"), msg("2", 2, "shell")])).toBe(
      "1 file read · 1 command",
    );

    const statuses = (["pending", "running", "completed", "error"] as const).map((status, at) => ({
      ...msg(status, at, "shell"),
      activity: { name: "shell", status },
    }));
    expect([
      activeActivity(statuses[1] as AgentMessage),
      activeActivity(statuses[1] as AgentMessage, true),
      statuses.map((m) => activityStatus(m, true)),
      activityGroupState(statuses, true),
    ]).toEqual([
      true,
      false,
      ["interrupted", "interrupted", "completed", "error"],
      "2 interrupted · 1 failed",
    ]);

    await loadLocaleDictionary("de");
    await setLocalePreference("de");
    try {
      expect([
        activityGroupSummary([msg("1", 1, "read"), msg("2", 2, "shell")]),
        activityGroupState([msg("c", 1, "read")], true),
      ]).toEqual(["1 Datei gelesen · 1 Befehl", "Abgeschlossen"]);
    } finally {
      await setLocalePreference("en");
    }

    const m = (key: string, patch: Record<string, unknown> = {}) => ({
      key,
      existingTicketId: null,
      expectedVersion: null,
      title: `Ticket ${key}`,
      description: "",
      requirement: { summary: "Outcome", acceptanceCriteria: ["V"], nonGoals: [] },
      dependsOn: [],
      ...patch,
    });
    const prop = (epicTitle: string, ...members: ReturnType<typeof m>[]) =>
      ({ epic: { title: epicTitle, description: "" }, members }) as never;
    expect([
      epicProposalProblem(prop(" ", m("a"), m("b")), "x"),
      epicProposalProblem(prop("Epic", m("a"), m("b", { title: "" })), "x"),
      epicProposalInput.safeParse(prop("", m("a"), m("b"))).success,
    ]).toEqual(["Give the Epic a title.", "Proposed Ticket 2 needs a title.", false]);

    const parsed = technicalDesignContentInput.safeParse({
      context: "",
      proposedChanges: "C",
      decisions: [],
      assumptions: [],
      risks: [],
      validation: [{ criterion: 1, check: "C" }],
    });
    if (parsed.success || !parsed.error.issues[0]) throw new Error("Expected issue");
    expect(technicalDesignProblem(parsed.error.issues[0])).toBe("Current system cannot be empty.");

    const merged = interviewOptions({
      type: "single-select",
      prompt: "Lifecycle?",
      options: [
        { id: "open", label: "Open", description: "" },
        { id: "other", label: "Something else", description: "Custom" },
      ],
      allowCustom: true,
    });
    expect([merged.options.map((o) => o.id), merged.customOptionIds]).toEqual([
      ["open"],
      ["other"],
    ]);
  });
});
