import { describe, expect, test } from "bun:test";
import type { ConversationStreamEvent, ConversationView } from "#domain/conversation";
import { loadLocaleDictionary, setLocalePreference } from "../../app/i18n/client";
import type { AgentMessage } from "../agent/contracts";
import { projectResponseStream } from "../orchestrator/response-stream";
import {
  activeActivity,
  activityGroupState,
  activityGroupSummary,
  activityStatus,
  conversationTimeline,
  groupConversationActivities,
  interviewOptions,
  streamConversation,
} from "./client";

const conversation: ConversationView = {
  id: "owned",
  projectId: "owned",
  mode: "plan",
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

test("action chips retain non-cited actions and preserve cited deduplication", async () => {
  const path = new URL("./conversation-components.tsx", import.meta.url).pathname;
  const child = Bun.spawn(
    [
      process.execPath,
      "--jsx-runtime=classic",
      "--conditions=browser",
      "--no-env-file",
      "-e",
      `
    import assert from "node:assert/strict";
    import { summarizeActionChips } from ${JSON.stringify(path)};
    const entry = (id, body, citations = []) => ({ id, kind: "kabiroAction", body, citations, payload: {} });
    for (const body of ["Opened System Studio", "**Updated settings**[^1]", ""]) {
      const chips = summarizeActionChips([entry("action", body)]);
      assert.equal(chips.length, 1); assert.equal(chips[0].citation, undefined);
      assert.ok(chips[0].label.length > 0);
      if (body) assert.equal(chips[0].label, body.replace(/\\*\\*/g, "").replace(/\\[\\^1\\]/g, ""));
    }
    const citation = { source: "ticket", id: "t1", label: "Ticket 1" };
    const chips = summarizeActionChips([entry("one", "Created ticket", [citation]), entry("two", "Updated ticket", [citation]), entry("three", "Opened view"), entry("four", "Opened view")]);
    assert.equal(chips.length, 3); assert.equal(chips[0].citation, citation); assert.equal(chips[0].icon, "ticket");
    assert.equal(new Set(chips.map(c => c.key)).size, 3);
  `,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const [status, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  expect({ status, stderr }).toEqual({ status: 0, stderr: "" });
});

test("Map with Kabiro seeds only after workspace selection on first and repeat opens", async () => {
  const path = new URL("../../coding/system-topology/system-studio-workspace.tsx", import.meta.url)
    .pathname;
  const child = Bun.spawn(
    [
      process.execPath,
      "--jsx-runtime=classic",
      "--conditions=browser",
      "--no-env-file",
      "-e",
      `
    import assert from "node:assert/strict";
    import { createRoot, createSignal, flush } from "solid-js";
    import { openWorkspaceWithDraft } from ${JSON.stringify(path)};
    const dispose = createRoot(end => {
      const [workspace, select] = createSignal("none");
      const [draft, setDraft] = createSignal(() => { workspace(); return ""; });
      globalThis.fixture = { workspace, select, draft, setDraft }; return end;
    });
    const { workspace, select, draft, setDraft } = globalThis.fixture;
    for (const first of [true, false]) {
      const opened = Promise.withResolvers();
      const mapping = openWorkspaceWithDraft(async () => { select("personal"); await opened.promise; }, () => setDraft("Map the system"), () => workspace() === "personal" && !draft().trim());
      flush(); if (first) assert.equal(draft(), "");
      opened.resolve(); await mapping; flush(); assert.equal(draft(), "Map the system");
    }
    await assert.rejects(openWorkspaceWithDraft(async () => { throw new Error("open failed"); }, () => setDraft("wrong"), () => true));
    flush(); assert.equal(draft(), "Map the system"); dispose();
  `,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const [status, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  expect({ status, stderr }).toEqual({ status: 0, stderr: "" });
});

test.each(["edit", "workspace"])(
  "delayed Map with Kabiro preserves intervening %s",
  async (change) => {
    const path = new URL(
      "../../coding/system-topology/system-studio-workspace.tsx",
      import.meta.url,
    ).pathname;
    const child = Bun.spawn(
      [
        process.execPath,
        "--jsx-runtime=classic",
        "--conditions=browser",
        "--no-env-file",
        "-e",
        `
    import assert from "node:assert/strict";
    import { openWorkspaceWithDraft } from ${JSON.stringify(path)};
    const opened = Promise.withResolvers(); let workspace = "personal", draft = "";
    const mapping = openWorkspaceWithDraft(() => opened.promise, () => draft = "Map the system", () => workspace === "personal" && !draft.trim());
    if (${JSON.stringify(change)} === "edit") draft = "User typed while IDE opened"; else workspace = "ticket";
    opened.resolve(); await mapping;
    assert.equal(draft, ${JSON.stringify(change === "edit" ? "User typed while IDE opened" : "")});
  `,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    const [status, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    expect({ status, stderr }).toEqual({ status: 0, stderr: "" });
  },
);

describe("conversation stream, timeline, activity grouping & diagnostics", () => {
  test("streamConversation delivers answer/progress, handles heartbeats/errors/timeouts, and observeConversationStream reconnects", async () => {
    const answers: string[] = [];
    const res = await streamConversation(
      async () =>
        mkStream([
          { type: "admitted", turnId },
          { type: "heartbeat" },
          { type: "answer", turnId, delta: "Final " },
          { type: "answer", turnId, delta: "answer 👋" },
          { type: "complete", conversation },
        ]),
      {},
      (e) => {
        if (e.type === "answer") answers.push(e.delta);
      },
    );
    expect([res, answers]).toEqual([conversation, ["Final ", "answer 👋"]]);

    expect(
      await streamConversation(
        async (signal) =>
          projectResponseStream(
            async (obs) => {
              obs.admitted(turnId);
              await Bun.sleep(100);
              obs.answerText?.(turnId, "Alive");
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

    // Access revocation immediately terminates an open response stream without waiting for completion.
    const revoked = new AbortController();
    const eventsAfterRevoke: string[] = [];
    await expect(
      streamConversation(
        async (signal) =>
          projectResponseStream(
            async (obs) => {
              obs.admitted(turnId);
              revoked.abort();
              obs.answerText?.(turnId, "must not reach revoked client");
              return conversation;
            },
            signal,
            { heartbeatMs: 25, revokedSignal: revoked.signal },
          ),
        {},
        (e) => {
          if (e.type === "answer") eventsAfterRevoke.push(e.delta);
        },
      ),
    ).rejects.toThrow("revoked");
    expect(eventsAfterRevoke).toEqual([]);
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
