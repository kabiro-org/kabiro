import { expect, test } from "bun:test";
import { CommandError } from "../../shared/command-error";
import type { ConversationView } from "./contracts";
import { projectResponseStream } from "./response-stream";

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

async function drain<T>(reader: ReadableStreamDefaultReader<T>) {
  const out: T[] = [];
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) return out;
    out.push(chunk.value);
  }
}

test("native text precedes completion and slow consumers do not queue snapshots", async () => {
  const release = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<void>();
  const reader = projectResponseStream(async (obs) => {
    obs.admitted(turnId);
    await ready.promise;
    obs.answerText(turnId, "Hello");
    for (let i = 0; i < 1000; i++) obs.answerText(turnId, `Hello ${i}`);
    await release.promise;
    return conversation;
  }, new AbortController().signal).getReader();
  expect((await reader.read()).value).toEqual({ type: "admitted", turnId });
  ready.resolve();
  expect((await reader.read()).value).toEqual({ type: "answer", turnId, text: "Hello" });
  release.resolve();
  expect(await drain(reader)).toEqual([
    { type: "answer-delta", turnId, delta: " 0" },
    { type: "answer", turnId, text: "Hello 999" },
    { type: "complete", conversation },
  ]);
});

test.each(["cancel", "abort"] as const)(
  "observer %s detaches without stopping admitted work",
  async (mode) => {
    const abort = new AbortController();
    const release = Promise.withResolvers<void>();
    const finished = Promise.withResolvers<void>();
    let starts = 0;
    const stream = projectResponseStream(async (obs) => {
      starts++;
      obs.admitted(turnId);
      await release.promise;
      obs.answerText(turnId, "After disconnect");
      finished.resolve();
      return conversation;
    }, abort.signal);
    if (mode === "cancel") {
      await stream.cancel();
    } else {
      const reader = stream.getReader();
      expect((await reader.read()).value).toEqual({ type: "admitted", turnId });
      abort.abort();
      expect((await reader.read()).done).toBe(true);
    }
    release.resolve();
    await finished.promise;
    expect(starts).toBe(1);
  },
);

test.each([
  new Error("provider-key-secret"),
  new CommandError("forbidden", "Project access changed"),
])("stream failure exposes only trusted command messages: %#", async (cause) => {
  const stream = projectResponseStream(async () => {
    throw cause;
  }, new AbortController().signal);
  const text = JSON.stringify(await drain(stream.getReader()));
  expect(text).toContain('"type":"error"');
  expect(text).not.toContain("provider-key-secret");
  if (cause instanceof CommandError) expect(text).toContain("Project access changed");
});

test("progress events stream live and coalesce when consumers are slow", async () => {
  const release = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<void>();
  const reader = projectResponseStream(async (obs) => {
    obs.admitted(turnId);
    await ready.promise;
    obs.progress?.(turnId, { phase: "searching", completedLookups: 0 });
    obs.progress?.(turnId, { phase: "reading", completedLookups: 1 });
    obs.progress?.(turnId, { phase: "reading", completedLookups: 2 });
    await release.promise;
    return conversation;
  }, new AbortController().signal).getReader();
  expect((await reader.read()).value).toEqual({ type: "admitted", turnId });
  ready.resolve();
  release.resolve();
  const seen = await drain(reader);
  const progress = seen.filter((e) => e.type === "progress");
  expect(progress.length).toBeGreaterThanOrEqual(1);
  expect(progress[0]).toMatchObject({ type: "progress", turnId });
  expect(seen.at(-1)).toEqual({ type: "complete", conversation });
});

test.each([
  {
    name: "monotonic appends emit incremental deltas",
    steps: ["Hello", "Hello, world", "Hello, world!"],
    expected: [
      { type: "answer", turnId, text: "Hello" },
      { type: "answer-delta", turnId, delta: ", world" },
      { type: "answer-delta", turnId, delta: "!" },
    ],
  },
  {
    name: "non-extending rewrites emit full snapshots and skip duplicates",
    steps: ["Hello world", "Hello world", "Rewritten", "Rewritten!"],
    expected: [
      { type: "answer", turnId, text: "Hello world" },
      { type: "answer", turnId, text: "Rewritten" },
      { type: "answer-delta", turnId, delta: "!" },
    ],
  },
  {
    name: "empty initial snapshot emits full answer on next non-empty text",
    steps: ["", "First"],
    expected: [
      { type: "answer", turnId, text: "" },
      { type: "answer", turnId, text: "First" },
    ],
  },
] as const)("answer-delta framing: $name", async ({ steps, expected }) => {
  const stream = projectResponseStream(
    async (obs) => {
      for (const text of steps) {
        obs.answerText(turnId, text);
        await Bun.sleep(5);
      }
      return conversation;
    },
    new AbortController().signal,
    { heartbeatMs: 60_000 },
  );
  const emitted = await drain(stream.getReader());
  expect(emitted).toEqual([...expected, { type: "complete", conversation }]);
});

test("coalesced answer updates under backpressure compute delta at flush time without losing characters", async () => {
  const ready = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const reader = projectResponseStream(
    async (obs) => {
      obs.admitted(turnId);
      await ready.promise;
      obs.answerText(turnId, "Alpha");
      obs.answerText(turnId, "Alpha Beta");
      obs.answerText(turnId, "Alpha Beta Gamma");
      obs.answerText(turnId, "Alpha Beta Gamma Delta");
      await release.promise;
      return conversation;
    },
    new AbortController().signal,
    { heartbeatMs: 60_000 },
  ).getReader();

  expect((await reader.read()).value).toEqual({ type: "admitted", turnId });
  ready.resolve();
  expect((await reader.read()).value).toEqual({ type: "answer", turnId, text: "Alpha" });
  release.resolve();
  const rest = await drain(reader);
  expect(rest.at(-1)).toEqual({ type: "complete", conversation });

  let reconstructed = "Alpha";
  for (const event of rest) {
    if (event.type === "answer") reconstructed = event.text;
    if (event.type === "answer-delta") reconstructed += event.delta;
  }
  expect(reconstructed).toBe("Alpha Beta Gamma Delta");
  expect(rest.some((event) => event.type === "answer-delta")).toBe(true);
});

test("periodic server heartbeats fire while idle and stop cleanly on completion", async () => {
  const release = Promise.withResolvers<void>();
  const reader = projectResponseStream(
    async (obs) => {
      obs.admitted(turnId);
      await release.promise;
      return conversation;
    },
    new AbortController().signal,
    { heartbeatMs: 25 },
  ).getReader();

  expect((await reader.read()).value).toEqual({ type: "admitted", turnId });
  expect((await reader.read()).value).toEqual({ type: "heartbeat" });
  expect((await reader.read()).value).toEqual({ type: "heartbeat" });
  release.resolve();
  const rest = await drain(reader);
  expect(rest.at(-1)).toEqual({ type: "complete", conversation });
});
