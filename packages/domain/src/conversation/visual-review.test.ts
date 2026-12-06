import { expect, test } from "bun:test";
import {
  encodeTerminalCast,
  parseTerminalCast,
  terminalExcerptAt,
  terminalLinesAt,
  validateTerminalCastBytes,
} from "./terminal-replay";
import {
  annotationInput,
  feedbackCreateInput,
  pendingReviewThreads,
  type ReviewFeedback,
  visualReviewSchema,
} from "./visual-review";

test("Preview feedback retains its anchor without requiring an image", () => {
  const anchor = {
    source: "preview" as const,
    attemptId: crypto.randomUUID(),
    documentId: crypto.randomUUID(),
    page: "/projects/new",
    selector: "#project-name",
    element: "input Project name",
    region: { x: 0.2, y: 0.3, width: 0.3, height: 0.04 },
  };
  expect(annotationInput.parse(anchor)).toEqual(anchor);
  expect(annotationInput.safeParse({ source: "preview", page: "/projects/new" }).success).toBe(
    false,
  );
  expect(
    annotationInput.safeParse({ ...anchor, region: { x: 0.9, y: 0, width: 0.5, height: 0.1 } })
      .success,
  ).toBe(false);
  expect(annotationInput.safeParse({ ...anchor, selector: "x".repeat(1001) }).success).toBe(false);
});

test("recording feedback still needs an actual frame and timestamp", () => {
  expect(
    annotationInput.safeParse({ source: "recording", page: "/form", timestampMs: 1000 }).success,
  ).toBe(false);
  expect(
    annotationInput.safeParse({ source: "recording", page: "/form", mediaId: crypto.randomUUID() })
      .success,
  ).toBe(false);
  expect(
    annotationInput.parse({
      source: "recording",
      page: "/form",
      mediaId: crypto.randomUUID(),
      timestampMs: 1000,
    }).source,
  ).toBe("recording");
});

test("general feedback has no fabricated image or page context", () => {
  const value = feedbackCreateInput.parse({
    commandId: crypto.randomUUID(),
    kind: "comment",
    body: "The flow is too long.",
  });
  expect(value.annotation).toBeUndefined();
});

test("a revision batch contains only actionable Threads, never notes or repeated rechecks", () => {
  const thread: ReviewFeedback = {
    id: crypto.randomUUID(),
    kind: "thread",
    state: "open",
    version: 1,
    authorId: "author",
    author: "Mara",
    commitSha: "d".repeat(40),
    annotation: null,
    createdAt: new Date().toISOString(),
    messages: [],
  };
  const pending = { ...thread, id: crypto.randomUUID(), correctionState: "pending" as const };
  const retry = { ...thread, id: crypto.randomUUID(), correctionState: "retry" as const };
  expect(
    pendingReviewThreads([
      thread,
      pending,
      retry,
      { ...thread, kind: "comment" },
      { ...thread, state: "resolved" },
      { ...thread, state: "implemented" },
      { ...thread, correctionState: "running" },
      { ...thread, correctionState: "sent" },
    ]),
  ).toEqual([thread, pending, retry]);
});

test.each([
  [
    "valid terminal annotation with excerpt",
    {
      source: "terminal" as const,
      page: "Terminal · POST /api/items",
      recordingId: crypto.randomUUID(),
      timestampMs: 2400,
      excerpt: "HTTP/1.1 400 Bad Request",
      scenarioId: "invalid-payload",
    },
    true,
  ],
  [
    "missing recordingId rejected",
    {
      source: "terminal" as const,
      page: "Terminal",
      timestampMs: 1000,
    },
    false,
  ],
  [
    "negative timestamp rejected",
    {
      source: "terminal" as const,
      page: "Terminal",
      recordingId: crypto.randomUUID(),
      timestampMs: -5,
    },
    false,
  ],
])("terminal feedback annotation validation: %s", (_label, candidate, expected) => {
  expect(annotationInput.safeParse(candidate).success).toBe(expected);
});

test.each([
  ["video format with live VNC", "video" as const, crypto.randomUUID()],
  ["terminal format without VNC", "terminal" as const, null],
  ["omitted legacy format", undefined, undefined],
])("visual review schema accepts recording format: %s", (_label, format, liveVncSessionId) => {
  const parsed = visualReviewSchema.parse({
    feedback: [],
    recording: {
      id: crypto.randomUUID(),
      state: "complete",
      ...(format !== undefined ? { format } : {}),
      ...(liveVncSessionId !== undefined ? { liveVncSessionId } : {}),
      commitSha: "a".repeat(40),
      durationMs: 4200,
      reason: null,
    },
    scenarios: [],
  });
  expect(parsed.recording?.format).toBe(format);
  expect(parsed.recording?.liveVncSessionId).toBe(liveVncSessionId);
});

test("asciicast v2 terminal replay parses, renders ANSI spans, and extracts excerpts", () => {
  const raw = encodeTerminalCast({ version: 2, width: 100, height: 30, title: "API QA" }, [
    { timeMs: 0, kind: "o", data: "$ curl -i /api/health\r\n" },
    { timeMs: 650, kind: "o", data: "\x1b[1;32mHTTP/1.1 200 OK\x1b[0m\r\n" },
    { timeMs: 1200, kind: "o", data: '{"ok":true}\r\n' },
  ]);
  const parsed = validateTerminalCastBytes(new TextEncoder().encode(raw));
  expect(parsed.durationMs).toBe(1200);
  expect(parsed.events).toHaveLength(3);

  const midLines = terminalLinesAt(parsed, 700);
  expect(midLines.map((line) => line.plain)).toEqual([
    "$ curl -i /api/health",
    "HTTP/1.1 200 OK",
    "",
  ]);
  expect(midLines[1]?.spans[0]).toEqual({ text: "HTTP/1.1 200 OK", fg: "green", bold: true });
  expect(terminalExcerptAt(parsed, 1200, 2)).toBe('HTTP/1.1 200 OK\n{"ok":true}');
});

test.each([
  ["empty input", ""],
  ["invalid json header", "{not-json"],
  ["wrong version", '{"version":1,"width":80,"height":24}\n'],
  ["invalid event type", '{"version":2,"width":80,"height":24}\n[0.1,"z","bad"]\n'],
  ["negative timestamp", '{"version":2,"width":80,"height":24}\n[-1,"o","bad"]\n'],
])("parseTerminalCast rejects malformed cast: %s", (_label, raw) => {
  expect(() => parseTerminalCast(raw)).toThrow();
});
