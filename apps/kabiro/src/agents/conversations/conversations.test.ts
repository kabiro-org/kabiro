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
import { insertContextIn, prepareContextArchive, readArchivedSession } from "./store";

describe("conversation stream and observation", () => {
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

  test("streamConversation publishes Unicode answers, detaches on abort, and never retries on error/invalid events", async () => {
    const release = Promise.withResolvers<void>();
    const observed = Promise.withResolvers<string>();
    let wire: AbortSignal | undefined;
    let requests = 0;
    const pending = streamConversation(
      async (signal) => {
        wire = signal;
        requests++;
        return new ReadableStream<ConversationStreamEvent>({
          async start(c) {
            c.enqueue({ type: "admitted", turnId });
            c.enqueue({ type: "answer", turnId, text: "**Grüße** 👋" });
            await release.promise;
            c.enqueue({ type: "complete", conversation });
            c.close();
          },
        });
      },
      {},
      (e) => {
        if (e.type === "answer") observed.resolve(e.text);
      },
    );
    try {
      expect(await observed.promise).toBe("**Grüße** 👋");
      expect(wire?.aborted).toBe(false);
      release.resolve();
      expect(await pending).toEqual(conversation);
      expect(requests).toBe(1);
      expect(wire?.aborted).toBe(true);
    } finally {
      release.resolve();
      await pending.catch(() => {});
    }

    for (const [events, error] of [
      [[{ type: "error", error: "Response failed" }], "Response failed"],
      [[{ type: "answer", turnId, text: "Incomplete" }], "disconnected"],
      [[{ type: "unknown" }], "invalid response stream"],
      [["provider-secret-not-an-event"], "invalid response stream"],
    ] as const) {
      let count = 0;
      await expect(
        streamConversation(
          async () => {
            count++;
            return new ReadableStream<ConversationStreamEvent>({
              start(c) {
                for (const ev of events) c.enqueue(ev as ConversationStreamEvent);
                c.close();
              },
            });
          },
          {},
          () => {},
        ),
      ).rejects.toThrow(error);
      expect(count).toBe(1);
    }

    const admitted = Promise.withResolvers<void>();
    const abort = new AbortController();
    let stallReqs = 0;
    let detached = false;
    const stalled = streamConversation(
      async () => {
        stallReqs++;
        return new ReadableStream<ConversationStreamEvent>({
          start(c) {
            c.enqueue({ type: "admitted", turnId });
          },
          cancel() {
            detached = true;
          },
        });
      },
      { signal: abort.signal },
      () => admitted.resolve(),
    );
    void stalled.catch(() => {});
    await admitted.promise;
    abort.abort();
    await expect(stalled).rejects.toThrow();
    expect({ detached, stallReqs }).toEqual({ detached: true, stallReqs: 1 });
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
              c.enqueue({ type: "answer", turnId, text: "First part" });
              c.close();
              return;
            }
            c.enqueue({ type: "answer", turnId, text: "First part and rest" });
            c.enqueue({ type: "complete", conversation });
            c.close();
          },
        });
      },
    );
    try {
      expect(await done.promise).toEqual(conversation);
      expect(attempts).toBe(2);
      expect(answers).toEqual(["First part", "First part and rest"]);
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
      await Bun.sleep(30);
      expect(errAttempts).toBe(1);
    } finally {
      closeErr();
    }
  });

  test("server heartbeats keep streamConversation alive past idleTimeoutMs without forwarding heartbeat events", async () => {
    const observed: ConversationStreamEvent[] = [];
    const result = await streamConversation(
      async (signal) =>
        projectResponseStream(
          async (obs) => {
            obs.admitted(turnId);
            await Bun.sleep(160);
            obs.answerText(turnId, "Still alive");
            return conversation;
          },
          signal,
          { heartbeatMs: 25 },
        ),
      { idleTimeoutMs: 70 },
      (event) => observed.push(event),
    );
    expect(result).toEqual(conversation);
    expect(observed.some((event) => event.type === "heartbeat")).toBe(false);
    expect(observed).toContainEqual({ type: "answer", turnId, text: "Still alive" });
  });

  test.each(["pending-open", "silent-after-admitted"] as const)(
    "streamConversation idle timeout aborts silent stream (%s)",
    async (mode) => {
      let abortedSignal = false;
      let cancelledStream = false;
      await expect(
        streamConversation(
          async (signal) => {
            signal.addEventListener("abort", () => {
              abortedSignal = true;
            });
            if (mode === "pending-open") {
              return new Promise<ReadableStream<ConversationStreamEvent>>(() => {});
            }
            return new ReadableStream<ConversationStreamEvent>({
              start(controller) {
                controller.enqueue({ type: "admitted", turnId });
              },
              cancel() {
                cancelledStream = true;
              },
            });
          },
          { idleTimeoutMs: 50 },
          () => {},
        ),
      ).rejects.toThrow("timed out");
      expect(abortedSignal).toBe(true);
      if (mode === "silent-after-admitted") expect(cancelledStream).toBe(true);
    },
  );

  test("answer-delta frames accumulate per turn in streamConversation and observeConversationStream", async () => {
    const streamAnswers: string[] = [];
    const result = await streamConversation(
      async () =>
        new ReadableStream<ConversationStreamEvent>({
          start(controller) {
            controller.enqueue({ type: "admitted", turnId });
            controller.enqueue({ type: "heartbeat" });
            controller.enqueue({ type: "answer", turnId, text: "Hello" });
            controller.enqueue({ type: "answer-delta", turnId, delta: " world" });
            controller.enqueue({ type: "answer-delta", turnId, delta: "!" });
            controller.enqueue({ type: "answer", turnId, text: "Rewritten" });
            controller.enqueue({ type: "answer-delta", turnId, delta: " answer" });
            controller.enqueue({ type: "complete", conversation });
            controller.close();
          },
        }),
      {},
      (event) => {
        if (event.type === "answer") streamAnswers.push(event.text);
      },
    );
    expect(result).toEqual(conversation);
    expect(streamAnswers).toEqual([
      "Hello",
      "Hello world",
      "Hello world!",
      "Rewritten",
      "Rewritten answer",
    ]);

    const observedDone = Promise.withResolvers<ConversationView>();
    const observedAnswers: string[] = [];
    const close = observeConversationStream(
      {
        signal: AbortSignal.timeout(5_000),
        onAnswer: (_id, text) => observedAnswers.push(text),
        onComplete: (view) => observedDone.resolve(view),
      },
      async () =>
        new ReadableStream<ConversationStreamEvent>({
          start(controller) {
            controller.enqueue({ type: "heartbeat" });
            controller.enqueue({ type: "answer", turnId, text: "Part 1" });
            controller.enqueue({ type: "answer-delta", turnId, delta: " + Part 2" });
            controller.enqueue({ type: "complete", conversation });
            controller.close();
          },
        }),
    );
    try {
      expect(await observedDone.promise).toEqual(conversation);
      expect(observedAnswers).toEqual(["Part 1", "Part 1 + Part 2"]);
    } finally {
      close();
    }
  });

  test("observeConversationStream uses exponential backoff, resets after a valid frame, and wakes on window online", async () => {
    const attemptTimes: number[] = [];
    const done = Promise.withResolvers<ConversationView>();
    const closeBackoff = observeConversationStream(
      {
        signal: AbortSignal.timeout(5_000),
        reconnectDelayMs: 40,
        onAnswer: () => {},
        onComplete: (view) => done.resolve(view),
      },
      async () => {
        attemptTimes.push(performance.now());
        const attempt = attemptTimes.length;
        if (attempt <= 3) throw new Error("transient network error");
        if (attempt === 4) {
          return new ReadableStream<ConversationStreamEvent>({
            start(controller) {
              controller.enqueue({ type: "heartbeat" });
              controller.close();
            },
          });
        }
        return new ReadableStream<ConversationStreamEvent>({
          start(controller) {
            controller.enqueue({ type: "complete", conversation });
            controller.close();
          },
        });
      },
    );
    try {
      expect(await done.promise).toEqual(conversation);
      expect(attemptTimes).toHaveLength(5);
      const [t0, t1, t2, t3, t4] = attemptTimes;
      if (
        t0 === undefined ||
        t1 === undefined ||
        t2 === undefined ||
        t3 === undefined ||
        t4 === undefined
      ) {
        throw new Error("Expected five attempt timestamps");
      }
      const gap1 = t1 - t0;
      const gap2 = t2 - t1;
      const gap3 = t3 - t2;
      const gap4 = t4 - t3;
      expect(gap2).toBeGreaterThan(gap1);
      expect(gap3).toBeGreaterThan(gap2);
      expect(gap4).toBeLessThan(gap3);
    } finally {
      closeBackoff();
    }

    const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
    const fakeWindow = new EventTarget();
    Object.defineProperty(globalThis, "window", {
      value: fakeWindow,
      configurable: true,
      writable: true,
    });
    const onlineDone = Promise.withResolvers<ConversationView>();
    const firstFailed = Promise.withResolvers<void>();
    let onlineAttempts = 0;
    const startedAt = performance.now();
    const closeOnline = observeConversationStream(
      {
        signal: AbortSignal.timeout(5_000),
        reconnectDelayMs: 5_000,
        onAnswer: () => {},
        onComplete: (view) => onlineDone.resolve(view),
      },
      async () => {
        onlineAttempts++;
        if (onlineAttempts === 1) {
          firstFailed.resolve();
          throw new Error("offline");
        }
        return new ReadableStream<ConversationStreamEvent>({
          start(controller) {
            controller.enqueue({ type: "complete", conversation });
            controller.close();
          },
        });
      },
    );
    try {
      await firstFailed.promise;
      await Bun.sleep(20);
      fakeWindow.dispatchEvent(new Event("online"));
      expect(await onlineDone.promise).toEqual(conversation);
      expect(onlineAttempts).toBe(2);
      expect(performance.now() - startedAt).toBeLessThan(500);
    } finally {
      closeOnline();
      if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow);
      else delete (globalThis as { window?: unknown }).window;
    }
  });
});

describe("timeline, activity grouping, and localization", () => {
  const msg = (id: string, at: number, name?: string): AgentMessage => ({
    id,
    at,
    text: id,
    role: name ? "tool" : "assistant",
    ...(name ? { activity: { name, status: "completed" } } : {}),
  });

  test("conversationTimeline deduplicates commands/snapshots, orders history, hides synthetic/paired entries, and scans linearly", () => {
    expect(
      conversationTimeline(
        [
          {
            id: "journal",
            ordinal: 1,
            kind: "user-message",
            createdAt: "2026-10-19T12:00:00Z",
            payload: { commandId: "command-one" },
          },
        ],
        [
          { id: "native-one", at: 1 },
          { id: "native-one", at: 2, commandId: "command-one" },
          { id: "native-two", at: 3, commandId: "command-two" },
        ],
      ).map((i) => i.id),
    ).toEqual(["change-agent:native-two", "journal"]);

    const entry = {
      id: "human",
      ordinal: 1,
      kind: "user-message",
      body: "Try again",
      createdAt: "2026-10-16T08:00:00Z",
    };
    const partial = {
      id: "native",
      at: Date.parse(entry.createdAt) + 1000,
      text: "Partial answer",
    };
    const final = { ...partial, text: "Completed answer" };
    const deduped = conversationTimeline(
      [entry, entry, { ...entry, id: "another-command", ordinal: 2 }],
      [partial, final],
    );
    expect(deduped.map((i) => i.id)).toEqual(["human", "another-command", "change-agent:native"]);
    expect(deduped.at(-1)).toMatchObject({ kind: "change-agent", message: final });

    const chronoEntries = [
      { id: "human", ordinal: 2, kind: "user-message", createdAt: "2026-10-08T12:00:01Z" },
      { id: "question", ordinal: 3, kind: "question", createdAt: "2026-10-08T12:00:04Z" },
    ];
    expect(
      conversationTimeline(chronoEntries, [
        { id: "seconds", at: Date.parse("2026-10-08T12:00:02Z") / 1_000 },
        { id: "build", at: Date.parse("2026-10-08T12:00:03Z") },
      ]).map((i) => i.id),
    ).toEqual(["human", "change-agent:seconds", "change-agent:build", "question"]);
    expect(chronoEntries).toHaveLength(2);

    expect(
      conversationTimeline(
        [
          {
            id: "start",
            ordinal: 1,
            kind: "user-message",
            body: "Start a requirements interview for this Ticket.",
            payload: { intent: "requirements-interview" },
            createdAt: "2026-10-09T08:00:00Z",
          },
          {
            id: "human",
            ordinal: 2,
            kind: "user-message",
            body: "Start a requirements interview for this Ticket.",
            payload: {},
            createdAt: "2026-10-09T08:00:01Z",
          },
        ],
        [],
      ).map((i) => i.id),
    ).toEqual(["human"]);

    expect(
      conversationTimeline(
        [
          { id: "q", kind: "question", ordinal: 1, createdAt: "2026-10-09T08:00:00Z" },
          {
            id: "a",
            kind: "answer",
            inReplyToEntryId: "q",
            ordinal: 2,
            createdAt: "2026-10-09T08:00:01Z",
          },
          {
            id: "unpaired",
            kind: "answer",
            inReplyToEntryId: "missing",
            ordinal: 3,
            createdAt: "2026-10-09T08:00:02Z",
          },
        ],
        [],
      ).map((i) => i.id),
    ).toEqual(["q", "unpaired"]);

    expect(
      conversationTimeline(
        [
          { id: "proposal", kind: "requirement", ordinal: 4, createdAt: "2026-10-09T08:00:00Z" },
          { id: "old", kind: "question", ordinal: 1, createdAt: "2026-10-09T08:00:00Z" },
          { id: "current", kind: "question", ordinal: 5, createdAt: "2026-10-09T08:00:00Z" },
        ],
        [],
      ).map((i) => i.id),
    ).toEqual(["proposal", "current"]);

    let kindReads = 0;
    const longHistory = Array.from({ length: 1000 }, (_, i) => {
      const kind = i % 2 ? "answer" : "question";
      return {
        id: `entry-${i}`,
        ordinal: i + 1,
        createdAt: "2026-10-09T08:00:00Z",
        get kind() {
          kindReads++;
          return kind;
        },
        inReplyToEntryId: i % 2 ? `entry-${i - 1}` : null,
      };
    });
    expect(conversationTimeline(longHistory, [])).toHaveLength(500);
    expect(kindReads).toBeLessThan(longHistory.length * 12);
  });

  test("activity grouping, stop states, summaries, and locale switching", async () => {
    const grouped = groupConversationActivities(
      conversationTimeline(
        [{ id: "human", ordinal: 1, createdAt: new Date(4000).toISOString() }],
        [
          msg("read-one", 1, "read"),
          msg("read-two", 2, "read"),
          msg("explanation", 3),
          msg("command", 5, "shell"),
        ],
      ),
    );
    expect(grouped.map((i) => i.kind)).toEqual([
      "activity-group",
      "change-agent",
      "conversation",
      "activity-group",
    ]);
    expect(grouped[0]).toMatchObject({
      id: "activity-group:change-agent:read-one",
      messages: [{ id: "read-one" }, { id: "read-two" }],
    });

    const first = msg("stable", 1, "read");
    const group = (ms: AgentMessage[]) => groupConversationActivities(conversationTimeline([], ms));
    expect(group([first])[0]?.id).toBe(group([first, msg("later", 2, "shell")])[0]?.id);

    expect(
      activityGroupSummary([
        msg("1", 1, "read"),
        msg("2", 2, "read"),
        msg("3", 3, "shell"),
        msg("4", 4, "custom"),
        msg("5", 5, "custom"),
      ]),
    ).toBe("2 file reads · 1 command · 2 activities");
    expect(activityGroupSummary([msg("1", 1, "search"), msg("2", 2, "grep")])).toBe("2 searches");

    const running: AgentMessage = {
      ...msg("build", 1, "shell"),
      activity: { name: "shell", status: "running" },
    };
    expect(activeActivity(running)).toBe(true);
    expect(activeActivity(running, true)).toBe(false);
    expect(running.activity?.status).toBe("running");

    const statuses = (["pending", "streaming", "running", "completed", "error"] as const).map(
      (status, at) => ({
        ...msg(status, at, "shell"),
        activity: { name: "shell", status },
      }),
    );
    expect(statuses.map((m) => activityStatus(m, true))).toEqual([
      "interrupted",
      "interrupted",
      "interrupted",
      "completed",
      "error",
    ]);
    expect(activityGroupState(statuses, false)).toBe("3 active · 1 failed");
    expect(activityGroupState(statuses, true)).toBe("3 interrupted · 1 failed");
    expect(activityGroupState([msg("complete", 1, "read")], true)).toBe("Completed");

    await loadLocaleDictionary("de");
    await setLocalePreference("de");
    try {
      expect(activityGroupSummary([msg("one", 1, "read"), msg("two", 2, "shell")])).toBe(
        "1 Datei gelesen · 1 Befehl",
      );
      expect(activityGroupState([msg("complete", 1, "read")], true)).toBe("Abgeschlossen");
    } finally {
      await setLocalePreference("en");
    }
  });
});

describe("proposal problems, proposal diff, and interview options", () => {
  test("epicProposalProblem and technicalDesignProblem surface human-readable field diagnostics", () => {
    const member = (key: string, patch: Record<string, unknown> = {}) => ({
      key,
      existingTicketId: null,
      expectedVersion: null,
      title: `Ticket ${key}`,
      description: "",
      requirement: { summary: "Outcome", acceptanceCriteria: ["Verifiable"], nonGoals: [] },
      dependsOn: [],
      ...patch,
    });
    const proposal = (epicTitle: string, ...members: ReturnType<typeof member>[]) =>
      ({ epic: { title: epicTitle, description: "" }, members }) as never;

    expect(epicProposalProblem(proposal(" ", member("a"), member("b")), "x")).toBe(
      "Give the Epic a title.",
    );
    expect(
      epicProposalProblem(proposal("Epic", member("a"), member("b", { title: "" })), "x"),
    ).toBe("Proposed Ticket 2 needs a title.");
    expect(
      epicProposalProblem(
        proposal(
          "Epic",
          member("a", { requirement: { summary: "", acceptanceCriteria: ["x"], nonGoals: [] } }),
          member("b"),
        ),
        "x",
      ),
    ).toBe("Proposed Ticket 1 needs an outcome.");
    expect(
      epicProposalProblem(
        proposal(
          "Epic",
          member("a"),
          member("b", { requirement: { summary: "S", acceptanceCriteria: [" "], nonGoals: [] } }),
        ),
        "x",
      ),
    ).toBe("Proposed Ticket 2 needs at least one acceptance criterion.");
    expect(
      epicProposalProblem(proposal("Epic", member("a"), member("b")), "Reuse each Ticket once"),
    ).toBe("Reuse each Ticket once");
    expect(epicProposalProblem(proposal("Epic", member("a"), member("b")), undefined)).toBe(
      "Review the proposed work.",
    );
    expect(epicProposalInput.safeParse(proposal("", member("a"), member("b"))).success).toBe(false);

    const validTD = {
      context: "Context",
      proposedChanges: "Changes",
      decisions: [],
      assumptions: [],
      risks: [],
      validation: [{ criterion: 1, check: "Check" }],
      diagrams: [],
    };
    const firstIssue = (content: unknown) => {
      const parsed = technicalDesignContentInput.safeParse(content);
      if (parsed.success || !parsed.error.issues[0]) throw new Error("Expected issue");
      return parsed.error.issues[0];
    };
    expect(technicalDesignProblem(firstIssue({ ...validTD, context: "" }))).toBe(
      "Current system cannot be empty.",
    );
    expect(technicalDesignProblem(firstIssue({ ...validTD, proposedChanges: " " }))).toBe(
      "Proposed changes cannot be empty.",
    );
    expect(technicalDesignProblem(firstIssue({ ...validTD, validation: [] }))).toBe(
      "Validation cannot be empty.",
    );
    expect(technicalDesignProblem(firstIssue({ ...validTD, context: "x".repeat(12_001) }))).toBe(
      "Current system is too long. Shorten it to save the design.",
    );
    expect(
      technicalDesignProblem(
        firstIssue({
          ...validTD,
          diagrams: [{ title: "T", description: "D", source: "@startuml\n!include x\n@enduml" }],
        }),
      ),
    ).toContain("self-contained PlantUML");
  });

  test("diffSpecProposals and interviewOptions", () => {
    expect(
      diffSpecProposals(undefined, {
        title: "First spec",
        summary: "Add feature",
        acceptanceCriteria: ["Works end to end"],
      }),
    ).toBeUndefined();
    const diff = diffSpecProposals(
      {
        title: "Avatar support",
        summary: "Allow uploading avatars.",
        acceptanceCriteria: ["Supports PNG", "Max 5MB"],
      },
      {
        title: "Profile & Avatar support",
        summary: "Allow editing display name and uploading cropped avatars.",
        acceptanceCriteria: ["Supports PNG", "Crops to 128x128 square"],
      },
    );
    expect(diff).toMatchObject({
      hasDiff: true,
      titleChange: { before: "Avatar support", after: "Profile & Avatar support" },
      summaryChange: { before: "Allow uploading avatars." },
      addedCount: 1,
      removedCount: 1,
      criteria: [
        { kind: "removed", text: "Max 5MB" },
        { kind: "unchanged", text: "Supports PNG" },
        { kind: "added", text: "Crops to 128x128 square" },
      ],
    });
    expect(
      diffSpecProposals(
        { title: "Same title", summary: "Clean   summary", acceptanceCriteria: ["Criterion one"] },
        {
          title: " Same title ",
          summary: "Clean summary",
          acceptanceCriteria: ["  Criterion   one "],
        },
      ),
    ).toMatchObject({ hasDiff: false, addedCount: 0, removedCount: 0 });

    const opts = [
      { id: "open-resolved", label: "Open and resolved", description: "Two statuses" },
      { id: "open-progress-resolved", label: "Open, in progress, and resolved", description: "" },
      { id: "custom-lifecycle", label: "Something else", description: "Describe your statuses" },
    ];
    const merged = interviewOptions({
      type: "single-select",
      prompt: "What lifecycle?",
      options: opts,
      allowCustom: true,
    });
    expect(merged.options.map((o) => o.id)).toEqual(["open-resolved", "open-progress-resolved"]);
    expect(merged.customOptionIds).toEqual(["custom-lifecycle"]);
    expect(merged.customDescription).toBe("Describe your statuses");

    const locked = interviewOptions({
      type: "single-select",
      prompt: "What lifecycle?",
      options: opts,
      allowCustom: false,
    });
    expect(locked.options).toEqual(opts);
    expect(locked.customOptionIds).toEqual([]);

    const substantive = interviewOptions({
      type: "multi-select",
      prompt: "Who uses it?",
      options: [
        { id: "other-staff", label: "Other staff", description: "" },
        { id: "custom-reports", label: "Custom reports team", description: "" },
        { id: "other", label: "Other", description: "" },
      ],
      allowCustom: true,
    });
    expect(substantive.options.map((o) => o.id)).toEqual(["other-staff", "custom-reports"]);
    expect(substantive.customOptionIds).toEqual(["other"]);
  });
});

describe("conversation context archiving and capping", () => {
  const mkContext = (ordinal: number, overrides: Record<string, unknown> = {}) => ({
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
    previousContextId: ordinal > 1 ? `ctx-${ordinal - 1}` : null,
    original: ordinal === 1,
    archivedSession: { opencode_session_id: `ses-${ordinal}` } as unknown,
    transcript: { messages: [] },
    ...overrides,
  });

  test.each([
    {
      label: "retains all contexts when archived count is at the cap (10)",
      existing: Array.from({ length: 9 }, (_, i) => mkContext(i + 1)),
      activeId: null,
      newArchive: { session: { opencode_session_id: "ses-10" }, transcript: { messages: [] } },
      expectedIds: [...Array.from({ length: 9 }, (_, i) => `ctx-${i + 1}`), "ctx-new"],
    },
    {
      label: "evicts oldest archived contexts beyond 10 while keeping active and research contexts",
      existing: [
        mkContext(1, { kind: "research", mode: "plan", archivedSession: undefined }),
        ...Array.from({ length: 12 }, (_, i) => mkContext(i + 2)),
      ],
      activeId: "ctx-new",
      newArchive: undefined,
      expectedIds: ["ctx-1", ...Array.from({ length: 10 }, (_, i) => `ctx-${i + 4}`), "ctx-new"],
    },
    {
      label: "never drops activeCodingContextId even when it has an archivedSession field",
      existing: Array.from({ length: 11 }, (_, i) => mkContext(i + 1)),
      activeId: "ctx-1",
      newArchive: { session: { opencode_session_id: "ses-new" }, transcript: { messages: [] } },
      expectedIds: ["ctx-1", ...Array.from({ length: 9 }, (_, i) => `ctx-${i + 3}`), "ctx-new"],
    },
    {
      label: "counts explicit JSON-null archivedSession entries toward the cap of 10",
      existing: Array.from({ length: 11 }, (_, i) => mkContext(i + 1, { archivedSession: null })),
      activeId: null,
      newArchive: { session: null, transcript: { messages: [] } },
      expectedIds: [...Array.from({ length: 9 }, (_, i) => `ctx-${i + 3}`), "ctx-new"],
    },
  ])("$label", async ({ existing, activeId, newArchive, expectedIds }) => {
    let written: Array<{ id: string }> = [];
    const tx = Object.assign(() => Promise.resolve([]), {
      unsafe(query: string, params: unknown[] = []) {
        const lower = query.toLowerCase();
        let rows: unknown[] = [];
        if (lower.startsWith("select ")) {
          rows = [["proj-1", "tkt-1", "user-1", existing, activeId]];
        } else if (lower.startsWith("update ")) {
          const raw = params[0];
          written = (typeof raw === "string" ? JSON.parse(raw) : raw) as Array<{ id: string }>;
        }
        return Object.assign(Promise.resolve(rows), { values: () => Promise.resolve(rows) });
      },
    });
    await insertContextIn(tx as never, {
      id: "ctx-new",
      conversationID: "conv-1",
      commandID: "cmd-new",
      kind: "coding",
      mode: "build",
      title: "New Context",
      createdBy: "user-1",
      changeID: "change-1",
      nativeSessionID: "ses-new",
      previousContextID: null,
      original: false,
      ...(newArchive ? { archive: newArchive } : {}),
    });
    expect(written.map((c) => c.id)).toEqual([...expectedIds]);
  });

  test("prepareContextArchive and readArchivedSession preserve null/undefined and inline fallback", async () => {
    expect(await prepareContextArchive({ session: null, transcript: null })).toEqual({
      session: null,
      transcript: null,
    });
    expect(await readArchivedSession(null)).toBeNull();
    expect(await readArchivedSession(undefined)).toBeNull();
    expect(await readArchivedSession({ active_turn_id: "turn-1" })).toEqual({
      active_turn_id: "turn-1",
    });
  });

  test("ChangeAgentActivityGroup collapses errored exploratory search/read tools but keeps command/edit errors visible", async () => {
    const cases = [
      ["collapsed errored glob stays hidden", "glob", "error", 3, false, false, true],
      ["collapsed errored grep stays hidden", "grep", "error", 3, false, false, true],
      ["collapsed errored read stays hidden", "read", "error", 3, false, false, true],
      ["collapsed errored list stays hidden", "list", "error", 3, false, false, true],
      ["collapsed errored search stays hidden", "search", "error", 3, false, false, true],
      ["collapsed errored shell stays visible", "shell", "error", 3, false, false, false],
      ["collapsed errored edit stays visible", "edit", "error", 3, false, false, false],
      ["expanded errored read becomes visible", "read", "error", 3, true, false, false],
      ["single-item errored read stays visible", "read", "error", 1, false, false, false],
      ["manually opened errored read stays visible", "read", "error", 3, false, true, false],
    ] as const;
    const moduleURL = new URL("./conversation-components.tsx", import.meta.url).pathname;
    const child = Bun.spawn(
      [
        process.execPath,
        "--conditions=browser",
        "--no-env-file",
        "-e",
        `
        import { mock } from "bun:test";
        import { createRoot, flush } from "solid-js";
        const solidWeb = await import("@solidjs/web");
        mock.module("@solidjs/web/jsx-dev-runtime", () => ({
          ...solidWeb,
          jsxDEV: (type, props) => ({ type, props: props ?? {} }),
          Fragment: (p) => p.children,
        }));
        const mod = await import(${JSON.stringify(moduleURL)});
        const findNode = (node, pred) => {
          if (!node || typeof node !== "object") return null;
          if (pred(node)) return node;
          const children = node.props?.children;
          if (Array.isArray(children)) {
            for (const c of children) {
              const hit = findNode(c, pred);
              if (hit) return hit;
            }
          } else if (children && typeof children === "object") {
            return findNode(children, pred);
          }
          return null;
        };
        const input = JSON.parse(process.env.CASES);
        const results = input.map(([, name, status, total, expanded, isOpened]) =>
          createRoot((dispose) => {
            try {
              const primary = { id: "m-1", role: "tool", text: name + " call", at: 1, activity: { name, status } };
              const extras = Array.from({ length: total - 1 }, (_, i) => ({
                id: "m-extra-" + i,
                role: "tool",
                text: "read call",
                at: 2 + i,
                activity: { name: "read", status: "done" },
              }));
              const messages = [primary, ...extras];
              const tree = mod.ChangeAgentActivityGroup({ messages });
              if (expanded) {
                const show = findNode(tree, (n) => n.props?.when === true);
                const btn = findNode(show?.props?.children, (n) => n.type === "button");
                btn?.props?.onClick?.();
                flush();
              }
              const forNode = findNode(tree, (n) => typeof n.props?.children === "function" && Array.isArray(n.props?.each));
              const renderItem = () => forNode.props.children(() => primary);
              if (isOpened) {
                const initialDiv = renderItem();
                initialDiv.props.children.props.onActivityToggle(true);
                flush();
              }
              return Boolean(renderItem().props.hidden);
            } finally {
              dispose();
            }
          }),
        );
        process.stdout.write(JSON.stringify(results));
        `,
      ],
      { stdout: "pipe", stderr: "pipe", env: { ...process.env, CASES: JSON.stringify(cases) } },
    );
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
    expect(JSON.parse(stdout)).toEqual(cases.map((entry) => entry[6]));
  });
});
