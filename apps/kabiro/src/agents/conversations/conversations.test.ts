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
  groupConversationActivities,
} from "./conversation-activity";
import {
  diffSpecProposals,
  epicProposalProblem,
  interviewOptions,
  technicalDesignProblem,
} from "./conversation-proposal-diff";
import { observeConversationStream, streamConversation } from "./conversation-stream";
import { insertContextIn } from "./store";

const conversation: ConversationView = {
  id: "owned",
  projectId: "owned",
  mode: "plan",
  version: 1,
  contextId: null,
  activeCodingContextId: null,
  isActiveCoding: false,
  contexts: [],
  codingHistory: null,
  entries: [],
};
const turnId = crypto.randomUUID();

describe("conversation stream & observation", () => {
  test("streamConversation accumulates answer-deltas, respects heartbeats, and rejects invalid/error/timeout streams", async () => {
    const answers: string[] = [];
    const result = await streamConversation(
      async () =>
        new ReadableStream<ConversationStreamEvent>({
          start(c) {
            c.enqueue({ type: "admitted", turnId });
            c.enqueue({ type: "heartbeat" });
            c.enqueue({ type: "answer", turnId, text: "Hello" });
            c.enqueue({ type: "answer-delta", turnId, delta: " 👋" });
            c.enqueue({ type: "answer", turnId, text: "Rewritten" });
            c.enqueue({ type: "complete", conversation });
            c.close();
          },
        }),
      {},
      (e) => {
        if (e.type === "answer") answers.push(e.text);
      },
    );
    expect(result).toEqual(conversation);
    expect(answers).toEqual(["Hello", "Hello 👋", "Rewritten"]);

    const alive = await streamConversation(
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
    );
    expect(alive).toEqual(conversation);

    await expect(
      streamConversation(
        async () =>
          new ReadableStream<ConversationStreamEvent>({
            start(c) {
              c.enqueue({ type: "error", error: "Response failed" });
              c.close();
            },
          }),
        {},
        () => {},
      ),
    ).rejects.toThrow("Response failed");

    await expect(
      streamConversation(
        async () =>
          new ReadableStream<ConversationStreamEvent>({
            start(c) {
              c.enqueue({ type: "admitted", turnId });
            },
          }),
        { idleTimeoutMs: 40 },
        () => {},
      ),
    ).rejects.toThrow("timed out");
  });

  test("observeConversationStream reconnects after stream drop and stops immediately on CommandError", async () => {
    const done = Promise.withResolvers<ConversationView>();
    const answers: string[] = [];
    let attempts = 0;
    const close = observeConversationStream(
      {
        signal: AbortSignal.timeout(5_000),
        reconnectDelayMs: 10,
        onAnswer: (_id, text) => answers.push(text),
        onComplete: (view) => done.resolve(view),
      },
      async () => {
        attempts++;
        return new ReadableStream<ConversationStreamEvent>({
          start(c) {
            if (attempts === 1) {
              c.enqueue({ type: "answer", turnId, text: "Part 1" });
              c.close();
              return;
            }
            c.enqueue({ type: "answer", turnId, text: "Part 1" });
            c.enqueue({ type: "answer-delta", turnId, delta: " + 2" });
            c.enqueue({ type: "complete", conversation });
            c.close();
          },
        });
      },
    );
    try {
      expect(await done.promise).toEqual(conversation);
      expect(attempts).toBe(2);
      expect(answers).toEqual(["Part 1", "Part 1", "Part 1 + 2"]);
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
        onError: (msg) => errored.resolve(msg),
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
});

describe("timeline, activity grouping & localization", () => {
  const msg = (id: string, at: number, name?: string): AgentMessage => ({
    id,
    at,
    text: id,
    role: name ? "tool" : "assistant",
    ...(name ? { activity: { name, status: "completed" } } : {}),
  });

  test("conversationTimeline deduplicates commands, orders mixed timestamps, and hides paired answers", () => {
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
  });

  test("groups activities, formats summaries/states, and respects locale", async () => {
    const grouped = groupConversationActivities(
      conversationTimeline(
        [{ id: "human", ordinal: 1, createdAt: new Date(4000).toISOString() }],
        [msg("r1", 1, "read"), msg("r2", 2, "read"), msg("note", 3), msg("sh", 5, "shell")],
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
    expect(activeActivity(statuses[1] as AgentMessage)).toBe(true);
    expect(activeActivity(statuses[1] as AgentMessage, true)).toBe(false);
    expect(statuses.map((m) => activityStatus(m, true))).toEqual([
      "interrupted",
      "interrupted",
      "completed",
      "error",
    ]);
    expect(activityGroupState(statuses, true)).toBe("2 interrupted · 1 failed");

    await loadLocaleDictionary("de");
    await setLocalePreference("de");
    try {
      expect(activityGroupSummary([msg("1", 1, "read"), msg("2", 2, "shell")])).toBe(
        "1 Datei gelesen · 1 Befehl",
      );
      expect(activityGroupState([msg("c", 1, "read")], true)).toBe("Abgeschlossen");
    } finally {
      await setLocalePreference("en");
    }
  });
});

describe("proposal diagnostics, diffs, options & context archiving", () => {
  test("epicProposalProblem, technicalDesignProblem, diffSpecProposals, and interviewOptions", () => {
    const m = (key: string, patch: Record<string, unknown> = {}) => ({
      key,
      existingTicketId: null,
      expectedVersion: null,
      title: `Ticket ${key}`,
      description: "",
      requirement: { summary: "Outcome", acceptanceCriteria: ["Verifiable"], nonGoals: [] },
      dependsOn: [],
      ...patch,
    });
    const prop = (epicTitle: string, ...members: ReturnType<typeof m>[]) =>
      ({ epic: { title: epicTitle, description: "" }, members }) as never;

    expect(epicProposalProblem(prop(" ", m("a"), m("b")), "x")).toBe("Give the Epic a title.");
    expect(epicProposalProblem(prop("Epic", m("a"), m("b", { title: "" })), "x")).toBe(
      "Proposed Ticket 2 needs a title.",
    );
    expect(epicProposalInput.safeParse(prop("", m("a"), m("b"))).success).toBe(false);

    const parsed = technicalDesignContentInput.safeParse({
      context: "",
      proposedChanges: "Changes",
      decisions: [],
      assumptions: [],
      risks: [],
      validation: [{ criterion: 1, check: "Check" }],
      diagrams: [],
    });
    if (parsed.success || !parsed.error.issues[0]) throw new Error("Expected issue");
    expect(technicalDesignProblem(parsed.error.issues[0])).toBe("Current system cannot be empty.");

    const diff = diffSpecProposals(
      { title: "Avatar", summary: "Upload avatars.", acceptanceCriteria: ["PNG", "Max 5MB"] },
      {
        title: "Profile & Avatar",
        summary: "Upload cropped avatars.",
        acceptanceCriteria: ["PNG", "Crop 128px"],
      },
    );
    expect(diff).toMatchObject({ hasDiff: true, addedCount: 1, removedCount: 1 });

    const merged = interviewOptions({
      type: "single-select",
      prompt: "Lifecycle?",
      options: [
        { id: "open-resolved", label: "Open and resolved", description: "" },
        { id: "custom-lifecycle", label: "Something else", description: "Describe yours" },
      ],
      allowCustom: true,
    });
    expect(merged.options.map((o) => o.id)).toEqual(["open-resolved"]);
    expect(merged.customOptionIds).toEqual(["custom-lifecycle"]);
  });

  test("insertContextIn caps archived contexts at 10 while keeping active and research contexts", async () => {
    const mkCtx = (ordinal: number, overrides: Record<string, unknown> = {}) => ({
      id: `ctx-${ordinal}`,
      commandId: `cmd-${ordinal}`,
      kind: "coding" as const,
      mode: "build" as const,
      ordinal,
      title: `Context ${ordinal}`,
      createdBy: "user-1",
      createdAt: "2026-12-12T00:00:00.000Z",
      changeId: "change-1",
      nativeSessionId: `ses-${ordinal}`,
      previousContextId: null,
      original: ordinal === 1,
      archivedSession: { opencode_session_id: `ses-${ordinal}` } as unknown,
      transcript: { messages: [] },
      ...overrides,
    });
    const existing = [
      mkCtx(1, { kind: "research", mode: "plan", archivedSession: undefined }),
      ...Array.from({ length: 12 }, (_, i) => mkCtx(i + 2)),
    ];
    let written: Array<{ id: string }> = [];
    const tx = Object.assign(() => Promise.resolve([]), {
      json: (v: unknown) => v,
      unsafe(query: string, params: unknown[] = []) {
        const lower = query.toLowerCase();
        const rows = lower.startsWith("select ")
          ? [["proj-1", "tkt-1", "user-1", existing, "ctx-new"]]
          : lower.startsWith("update ") && lower.includes(" returning ")
            ? [["conv-1"]]
            : [];
        if (lower.startsWith("update ")) {
          const raw = params[0];
          written = (typeof raw === "string" ? JSON.parse(raw) : raw) as Array<{ id: string }>;
        }
        const enc = new TextEncoder();
        const raw = Object.assign(
          rows.map((row) =>
            row.map((v) =>
              v == null ? null : enc.encode(typeof v === "string" ? v : JSON.stringify(v)),
            ),
          ),
          {
            columns: (rows[0] ?? []).map((v, i) => ({
              name: `c${i}`,
              type: typeof v === "string" || v == null ? 25 : 3802,
              parser: typeof v === "string" || v == null ? undefined : (s: string) => JSON.parse(s),
            })),
          },
        );
        return Object.assign(Promise.resolve(rows), {
          values: () => Promise.resolve(rows),
          raw: () => Promise.resolve(raw),
        });
      },
    });
    await insertContextIn(tx as never, {
      id: "ctx-new",
      conversationID: "conv-1",
      commandID: "cmd-new",
      kind: "coding",
      mode: "build",
      title: "New",
      createdBy: "user-1",
      changeID: "change-1",
      nativeSessionID: "ses-new",
      previousContextID: null,
      original: false,
    });
    expect(written.map((c) => c.id)).toEqual([
      "ctx-1",
      ...Array.from({ length: 10 }, (_, i) => `ctx-${i + 4}`),
      "ctx-new",
    ]);
  });
});
